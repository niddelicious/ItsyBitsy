import crypto from 'node:crypto';
import TransmissionClient from './clients/transmission';
import QbittorrentClient from './clients/qbittorrent';
import DelugeClient from './clients/deluge';
import { errorDetails } from './errors';
import type { Action, ActionOptions, AddItem, AddOptions, AddResult, AddTarget, ClientState, HubMeta, HubState, HubTorrent, InstanceState, RuntimeConnection, Settings, Torrent, TorrentClient } from './types';

export const CLIENTS = { transmission: TransmissionClient, qbittorrent: QbittorrentClient, deluge: DelugeClient };

interface RefreshResult {
  at: number;
  ms: number;
  data: ClientState | null;
  error: string | null;
}
interface Instance {
  cfg: RuntimeConnection;
  client: TorrentClient;
  last: RefreshResult | null;
  inflight: Promise<RefreshResult> | null;
  meta: { at: number; data: HubMeta } | null;
}

export class Hub {
  cacheMs: number;
  timeoutMs: number;
  instances: Instance[];
  byId: Map<string, Instance>;
  boot: string;
  rev: number;
  known: Map<string, { t: HubTorrent; rev: number }>;
  tombs: { id: string; rev: number; at: number }[];
  prunedRev: number;
  tombTtlMs: number;
  /** settings: { cacheMs, timeoutMs, tombstoneMs }; instances: connection configs incl. decrypted passwords. */
  constructor(settings: Settings = {}, instances: RuntimeConnection[] = []) {
    this.cacheMs = settings.cacheMs ?? 1500;
    this.timeoutMs = settings.timeoutMs ?? 8000;
    this.instances = [];
    this.byId = new Map();

    // Revision tracking so browsers only receive torrents that changed since their last poll.
    this.boot = crypto.randomBytes(4).toString('hex'); // changes on restart -> browsers resync
    this.rev = 0;
    this.known = new Map(); // "inst:hash" -> { t, rev }
    this.tombs = [];        // removed torrents: { id, rev, at }
    this.prunedRev = 0;     // tombstones up to this rev were dropped; older cursors get a full list
    this.tombTtlMs = settings.tombstoneMs ?? 10 * 60 * 1000;
    this.setInstances(instances);
  }

  makeClient(cfg: RuntimeConnection): TorrentClient {
    const Client = CLIENTS[cfg.type];
    if (!Client) throw new Error(`unknown client type ${cfg.type}`);
    return new Client({ timeoutMs: this.timeoutMs, ...cfg });
  }

  /**
   * Replace the set of connections (after create/update/delete/reorder). Unchanged connections keep their
   * client (and its login session); changed ones get a fresh client. Torrents of removed connections are
   * reported to browsers as removed on the next poll.
   */
  setInstances(cfgs: RuntimeConnection[]) {
    const old = this.byId;
    this.instances = cfgs.map((cfg) => {
      const prev = old.get(cfg.id);
      if (prev && JSON.stringify(prev.cfg) === JSON.stringify(cfg)) return prev;
      return { cfg, client: this.makeClient(cfg), last: null, inflight: null, meta: null };
    });
    this.byId = new Map(this.instances.map((i) => [i.cfg.id, i]));
  }

  /** Try a connection config without adding it. */
  async test(cfg: RuntimeConnection) {
    const start = Date.now();
    const client = this.makeClient(cfg);
    const d = await client.fetchState();
    return { ok: true, version: d.version, torrents: d.torrents.length, latencyMs: Date.now() - start };
  }

  async refresh(inst: Instance, force = false): Promise<RefreshResult> {
    if (!force && inst.last && Date.now() - inst.last.at < this.cacheMs) return inst.last;
    if (inst.inflight) return inst.inflight;
    inst.inflight = (async () => {
      const start = Date.now();
      try {
        const data = await inst.client.fetchState();
        inst.last = { at: Date.now(), ms: Date.now() - start, data, error: null };
      } catch (e) {
        inst.last = { at: Date.now(), ms: Date.now() - start, data: null, error: errorDetails(e).message };
      }
      inst.inflight = null;
      return inst.last;
    })();
    return inst.inflight;
  }

  invalidate(ids: Iterable<string>) {
    for (const id of ids) {
      const inst = this.byId.get(id);
      if (!inst) continue;
      inst.client.resync(); // after an action, do one full fetch to be safe
      if (inst.last) inst.last.at = 0;
    }
  }

  /**
   * since: cursor from a previous response ("boot.rev"). Returns only torrents changed after it
   * plus ids removed after it, or everything (full: true) when the cursor is missing or too old.
   */
  async state(since?: string | null): Promise<HubState> {
    const results = await Promise.all(this.instances.map((i) => this.refresh(i)));
    const instances: InstanceState[] = [];
    const seen = new Set<string>();
    let fetched = 0;
    results.forEach((r, idx) => {
      const { cfg } = this.instances[idx];
      const d = r.data;
      instances.push({
        id: cfg.id, name: cfg.name, type: cfg.type, color: cfg.color || null, group: cfg.group || null,
        online: !r.error, error: r.error, latencyMs: r.ms,
        version: d && d.version, dlSpeed: d ? d.dlSpeed : 0, ulSpeed: d ? d.ulSpeed : 0,
        count: d ? d.torrents.length : 0, fetched: d ? d.fetched : 0,
      });
      if (!d) return; // offline instance: its torrents disappear until it is back
      fetched += d.fetched || 0;
      for (const t of d.torrents) {
        if (t.state === 'paused' && t.progress >= 1) t.state = 'completed';
        const id = `${cfg.id}:${t.hash}`;
        seen.add(id);
        const prev = this.known.get(id);
        if (!prev || !sameTorrent(prev.t, t)) {
          this.known.set(id, { t: { id, instance: cfg.id, ...t }, rev: ++this.rev });
        }
      }
    });

    const now = Date.now();
    for (const id of this.known.keys()) {
      if (!seen.has(id)) {
        this.known.delete(id);
        this.tombs.push({ id, rev: ++this.rev, at: now });
      }
    }
    while (this.tombs.length && now - this.tombs[0].at > this.tombTtlMs) this.prunedRev = this.tombs.shift()!.rev;

    let sinceRev = -1;
    if (since) {
      const [boot, rev] = String(since).split('.');
      if (boot === this.boot) sinceRev = Number(rev);
    }
    const full = !(sinceRev >= this.prunedRev && sinceRev <= this.rev);
    const torrents: HubTorrent[] = [];
    for (const { t, rev } of this.known.values()) if (full || rev > sinceRev) torrents.push(t);
    const removed = full ? [] : this.tombs.filter((x) => x.rev > sinceRev).map((x) => x.id);

    return { cursor: `${this.boot}.${this.rev}`, full, instances, torrents, removed, total: this.known.size, fetched, at: now };
  }

  /** ids are "instanceId:hash"; actions are grouped per instance and run in parallel. */
  async action(action: Action, ids: string[], opts?: ActionOptions) {
    const groups = new Map<string, string[]>();
    for (const id of ids || []) {
      const i = id.indexOf(':');
      const inst = id.slice(0, i);
      const hash = id.slice(i + 1);
      if (!this.byId.has(inst) || !hash) continue;
      if (!groups.has(inst)) groups.set(inst, []);
      groups.get(inst)!.push(hash);
    }
    const results = await Promise.all([...groups].map(async ([instId, hashes]) => {
      try {
        await this.byId.get(instId)!.client.action(action, hashes, opts);
        return { instance: instId, ok: true, count: hashes.length };
      } catch (e) {
        return { instance: instId, ok: false, error: errorDetails(e).message, count: hashes.length };
      }
    }));
    this.invalidate(groups.keys());
    return results;
  }

  /** Add-dialog data for one instance: default folder, free space, categories/labels, tags, capabilities. */
  async meta(instId: string | null, fresh = false) {
    const inst = instId ? this.byId.get(instId) : undefined;
    if (!inst) throw Object.assign(new Error('unknown instance'), { status: 404 });
    if (!fresh && inst.meta && Date.now() - inst.meta.at < 60000) return inst.meta.data;
    const m = await inst.client.meta();
    // Folder suggestions: configured favourites, the client default, category folders, and where existing torrents live.
    const counts = new Map<string, number>();
    for (const { t } of this.known.values()) {
      if (t.instance === instId && t.savePath) counts.set(t.savePath, (counts.get(t.savePath) || 0) + 1);
    }
    const used = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([p]) => p);
    const paths = [...new Set([...(inst.cfg.paths || []), m.defaultPath, ...Object.values(m.categoryPaths || {}), ...used].filter(Boolean))];
    const data = { ...m, paths };
    inst.meta = { at: Date.now(), data };
    return data;
  }

  /**
   * targets: [{ id, savePath, category }]; shared: { tags[], paused, sequential, skipCheck, firstLast }.
   * Every item (magnet/URL/.torrent) goes to every target, each with its own folder and category.
   */
  async add(targets: AddTarget[], items: AddItem[], shared: AddOptions): Promise<AddResult[]> {
    const valid = (targets || []).filter((t) => t && this.byId.has(t.id));
    const results = await Promise.all(valid.map(async (target) => {
      const inst = this.byId.get(target.id)!;
      const client = inst.client;
      const opts = { ...shared, savePath: target.savePath || '', category: target.category || '' };
      const out: AddResult[] = [];
      try {
        const notes = await client.unsupported(opts);
        if (notes.length) out.push({ instance: target.id, item: 'options', ok: true, note: notes.join('; ') });
        await client.prepareAdd(opts);
      } catch (e) {
        return [{ instance: target.id, item: 'all', ok: false, error: errorDetails(e).message }];
      }
      for (const item of items) {
        const label = item.magnet !== undefined ? shortName(item.magnet) : item.file.name;
        try {
          out.push({ instance: target.id, item: label, ...(await client.add(item, opts)) });
        } catch (e) {
          out.push({ instance: target.id, item: label, ok: false, error: errorDetails(e).message });
        }
      }
      if (inst.meta) inst.meta.at = 0; // new categories/labels may exist now
      return out;
    }));
    this.invalidate(valid.map((t) => t.id));
    return results.flat();
  }
}

function sameTorrent(a: Torrent, b: Torrent) {
  for (const k of Object.keys(b) as (keyof Torrent)[]) {
    const x = a[k], y = b[k];
    if (Array.isArray(x) && Array.isArray(y)) {
      if (x.length !== y.length || x.some((v, i) => v !== y[i])) return false;
    } else if (x !== y) return false;
  }
  return true;
}

function shortName(link: string) {
  const m = /[?&]dn=([^&]+)/.exec(link);
  if (m) {
    try { return decodeURIComponent(m[1].replace(/\+/g, ' ')); } catch { return m[1]; }
  }
  return link.length > 60 ? link.slice(0, 57) + '…' : link;
}
