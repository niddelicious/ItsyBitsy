import { request, basicAuth } from './http';
import { trackerHost } from './tracker';
import type { Action, ActionOptions, AddItem, AddOptions, ClientMeta, ClientState, RuntimeConnection, Torrent, TorrentClient, TorrentState } from '../types';
import type { TransmissionAddArgs, TransmissionResponses, TransmissionTorrent } from './types';

const FIELDS = [
  'id', 'hashString', 'name', 'status', 'percentDone', 'sizeWhenDone', 'totalSize',
  'downloadedEver', 'uploadedEver', 'rateDownload', 'rateUpload', 'eta',
  'uploadRatio', 'peersSendingToUs', 'peersGettingFromUs', 'peersConnected',
  'downloadDir', 'addedDate', 'error', 'errorString', 'labels',
  'metadataPercentComplete', 'trackers',
];

// Transmission status codes: 0 stopped, 1 check-wait, 2 check, 3 dl-wait, 4 dl, 5 seed-wait, 6 seed
const STATUS: TorrentState[] = ['paused', 'checking', 'checking', 'queued', 'downloading', 'queued', 'seeding'];

export default class TransmissionClient implements TorrentClient {
  cfg: RuntimeConnection;
  url: string;
  auth: string | undefined;
  sessionId: string | null;
  version: string | null;
  store: Map<number, TransmissionTorrent>;
  lastFull: number;
  fullSyncMs: number;
  rpcVersion?: number;

  constructor(cfg: RuntimeConnection) {
    this.cfg = cfg;
    let url = cfg.url.replace(/\/+$/, '');
    if (!/\/rpc$/.test(url)) url += cfg.rpcPath || '/transmission/rpc';
    this.url = url;
    this.auth = basicAuth(cfg.username, cfg.password);
    this.sessionId = null;
    this.version = null;
    this.store = new Map(); // transmission numeric id -> raw torrent
    this.lastFull = 0;
    this.fullSyncMs = cfg.fullSyncMs ?? 60000;
  }

  /** Force the next fetch to be a full one (after actions, errors, etc). */
  resync() { this.lastFull = 0; }

  async rpc<M extends keyof TransmissionResponses>(method: M, args: object = {}, retried = false): Promise<TransmissionResponses[M]> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.auth) headers.Authorization = this.auth;
    if (this.sessionId) headers['X-Transmission-Session-Id'] = this.sessionId;

    const res = await request(this.url, {
      method: 'POST', headers, body: JSON.stringify({ method, arguments: args }),
    }, this.cfg.timeoutMs);

    if (res.status === 409 && !retried) {
      this.sessionId = res.headers.get('x-transmission-session-id');
      await res.arrayBuffer();
      return this.rpc(method, args, true);
    }
    if (res.status === 401) throw new Error('authentication failed (check username/password)');
    if (res.status === 403) throw new Error('forbidden (check rpc-whitelist / rpc-host-whitelist)');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const body = await res.json() as { result: string; arguments?: TransmissionResponses[M] };
    if (body.result !== 'success') throw new Error(body.result || 'unknown RPC error');
    return body.arguments || {} as TransmissionResponses[M];
  }

  async fetchState() {
    try {
      return await this.fetchInner();
    } catch (e) {
      this.resync();
      throw e;
    }
  }

  async fetchInner(): Promise<ClientState> {
    if (!this.version) {
      const s = await this.rpc('session-get', { fields: ['version', 'rpc-version'] });
      this.version = s.version || `rpc ${s['rpc-version']}`;
      this.rpcVersion = s['rpc-version'] || 0;
    }
    // Changes-only: between full syncs, ask only for torrents active/changed in the last ~60 s,
    // plus the ids of torrents removed since. A periodic full sync guards against drift.
    const full = Date.now() - this.lastFull > this.fullSyncMs;
    const args: { fields: string[]; format: string; ids?: string } = { fields: FIELDS, format: 'table' };
    if (!full) args.ids = 'recently-active';
    const [tor, stats] = await Promise.all([this.rpc('torrent-get', args), this.rpc('session-stats')]);

    const rawRows = tor.torrents || [];
    let rows: TransmissionTorrent[];
    // "table" format: first row = keys, rest = values. Older daemons return objects.
    if (rawRows.length && Array.isArray(rawRows[0])) {
      const table = rawRows as unknown[][];
      const keys = table[0] as (keyof TransmissionTorrent)[];
      rows = table.slice(1).map((r) => {
        const row = Object.fromEntries(keys.map((k, i) => [k, r[i]]));
        if (!isTorrent(row)) throw new Error('invalid Transmission torrent response');
        return row;
      });
    } else rows = rawRows as TransmissionTorrent[];
    if (full) {
      this.store = new Map();
      this.lastFull = Date.now();
    }
    for (const t of rows) this.store.set(t.id, t);
    for (const id of tor.removed || []) this.store.delete(id);

    return {
      version: this.version,
      dlSpeed: stats.downloadSpeed || 0,
      ulSpeed: stats.uploadSpeed || 0,
      fetched: rows.length,
      torrents: [...this.store.values()].map(normalize),
    };
  }

  async action(action: Action, hashes: string[], opts: ActionOptions = {}) {
    const ids = hashes;
    switch (action) {
      case 'start': return this.rpc('torrent-start', { ids });
      case 'stop': return this.rpc('torrent-stop', { ids });
      case 'recheck': return this.rpc('torrent-verify', { ids });
      case 'reannounce': return this.rpc('torrent-reannounce', { ids });
      case 'remove': return this.rpc('torrent-remove', { ids, 'delete-local-data': !!opts.deleteData });
      default: throw new Error(`unsupported action ${action}`);
    }
  }

  async ensureVersion() {
    if (this.rpcVersion === undefined) {
      const s = await this.rpc('session-get', { fields: ['version', 'rpc-version'] });
      this.version = s.version || `rpc ${s['rpc-version']}`;
      this.rpcVersion = s['rpc-version'] || 0;
    }
  }

  get supportsLabels() { return (this.rpcVersion ?? 0) >= 17; }          // Transmission 4.0+
  get supportsSequential() { return versionAtLeast(this.version, 4, 1); }

  /** Defaults and choices for the add dialog. */
  async meta(): Promise<ClientMeta> {
    const s = await this.rpc('session-get', { fields: ['download-dir', 'version', 'rpc-version'] });
    this.version = s.version || this.version;
    this.rpcVersion = s['rpc-version'] || 0;
    let freeSpace: number | null = null;
    try { freeSpace = (await this.rpc('free-space', { path: s['download-dir'] }))['size-bytes']; } catch { /* old daemon */ }
    const labels = [...new Set([...this.store.values()].flatMap((t) => t.labels || []))].sort();
    return {
      defaultPath: s['download-dir'],
      freeSpace,
      categories: this.supportsLabels ? labels : [],
      tags: this.supportsLabels ? labels : [],
      supports: {
        category: this.supportsLabels ? 'Label' : null,
        tags: this.supportsLabels,
        sequential: this.supportsSequential,
        skipCheck: false,
        firstLast: false,
      },
    };
  }

  /** Options this client can't honour, reported back to the user once per target. */
  async unsupported(opts: AddOptions) {
    await this.ensureVersion();
    const out = [];
    if ((opts.category || (opts.tags && opts.tags.length)) && !this.supportsLabels) out.push('labels need Transmission 4.0+');
    if (opts.sequential && !this.supportsSequential) out.push('sequential download needs Transmission 4.1+');
    if (opts.skipCheck) out.push('skip hash check not supported');
    if (opts.firstLast) out.push('first/last piece priority not supported');
    return out;
  }

  async prepareAdd() { await this.ensureVersion(); }

  /** item: { magnet } or { file: { name, data(base64) } } */
  async add(item: AddItem, opts: AddOptions = {}) {
    const args: TransmissionAddArgs = { paused: !!opts.paused };
    if (opts.savePath) args['download-dir'] = opts.savePath;
    const labels = [...new Set([opts.category, ...(opts.tags || [])].filter((s): s is string => !!s))];
    if (labels.length && this.supportsLabels) args.labels = labels;
    if (opts.sequential && this.supportsSequential) args.sequential_download = true;
    if (item.magnet !== undefined) args.filename = item.magnet;
    else args.metainfo = item.file.data;
    const r = await this.rpc('torrent-add', args);
    if (r['torrent-duplicate']) return { ok: true, duplicate: true, name: r['torrent-duplicate'].name };
    return { ok: true, name: r['torrent-added'] && r['torrent-added'].name };
  }
}

function normalize(t: TransmissionTorrent): Torrent {
  return {
    hash: t.hashString,
    name: t.name,
    state: t.error ? 'error' : ((t.metadataPercentComplete ?? 1) < 1 && t.status === 4 ? 'metadata' : STATUS[t.status] || 'unknown'),
    progress: t.percentDone,
    size: t.sizeWhenDone || t.totalSize,
    downloaded: t.downloadedEver,
    uploaded: t.uploadedEver,
    dlSpeed: t.rateDownload,
    ulSpeed: t.rateUpload,
    eta: t.eta >= 0 ? t.eta : -1,
    ratio: t.uploadRatio >= 0 ? t.uploadRatio : 0,
    seeds: t.peersSendingToUs,
    peers: t.peersGettingFromUs,
    savePath: t.downloadDir,
    addedAt: t.addedDate,
    error: t.error ? t.errorString : null,
    labels: t.labels || [],
    tracker: trackerHost(t.trackers?.[0]?.announce),
  };
}

function versionAtLeast(v: string | null, major: number, minor: number) {
  const m = /^(\d+)\.(\d+)/.exec(v || '');
  if (!m) return false;
  return +m[1] > major || (+m[1] === major && +m[2] >= minor);
}

function isTorrent(value: unknown): value is TransmissionTorrent {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  const strings = ['hashString', 'name', 'downloadDir', 'errorString'];
  const numbers = ['id', 'status', 'percentDone', 'sizeWhenDone', 'totalSize',
    'downloadedEver', 'uploadedEver', 'rateDownload', 'rateUpload', 'eta',
    'uploadRatio', 'peersSendingToUs', 'peersGettingFromUs', 'addedDate', 'error'];
  return strings.every((k) => typeof row[k] === 'string') &&
    numbers.every((k) => typeof row[k] === 'number') &&
    (row.metadataPercentComplete === undefined || typeof row.metadataPercentComplete === 'number') &&
    (row.labels === undefined || (Array.isArray(row.labels) && row.labels.every((label: unknown) => typeof label === 'string'))) &&
    (row.trackers === undefined || (Array.isArray(row.trackers) && row.trackers.every((tr: unknown) =>
      !!tr && typeof tr === 'object' && typeof (tr as Record<string, unknown>).announce === 'string')));
}
