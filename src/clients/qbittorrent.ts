import { request, cookiesFrom } from './http';
import { errorDetails } from '../errors';
import { trackerHost } from './tracker';
import type { Action, ActionOptions, AddItem, AddOptions, ClientMeta, ClientState, OperationResult, RuntimeConnection, Torrent, TorrentClient, TorrentState } from '../types';
import type { QbittorrentCategory, QbittorrentServer, QbittorrentSync, QbittorrentTorrent } from './types';

const STATE_MAP: Record<string, TorrentState> = {
  error: 'error', missingFiles: 'error', unknown: 'unknown',
  uploading: 'seeding', forcedUP: 'seeding', stalledUP: 'seeding',
  queuedUP: 'queued', queuedDL: 'queued',
  pausedUP: 'completed', stoppedUP: 'completed',
  pausedDL: 'paused', stoppedDL: 'paused',
  checkingUP: 'checking', checkingDL: 'checking', checkingResumeData: 'checking',
  downloading: 'downloading', forcedDL: 'downloading', stalledDL: 'downloading',
  metaDL: 'metadata', forcedMetaDL: 'metadata', allocating: 'downloading', moving: 'moving',
};

export default class QbittorrentClient implements TorrentClient {
  cfg: RuntimeConnection;
  base: string;
  cookie: string | null;
  version: string | null;
  legacyPause: boolean | null;
  rid: number;
  store: Map<string, QbittorrentTorrent>;
  server: QbittorrentServer;
  triedLogin?: boolean;

  constructor(cfg: RuntimeConnection) {
    this.cfg = cfg;
    this.base = cfg.url.replace(/\/+$/, '');
    this.cookie = null;
    this.version = null;
    this.legacyPause = null; // qBittorrent < 5 uses pause/resume, >= 5 uses stop/start
    this.rid = 0;             // sync/maindata response id; 0 = ask for a full update
    this.store = new Map();   // hash -> merged raw torrent
    this.server = {};
  }

  resync() { this.rid = 0; }

  async login() {
    const res = await request(`${this.base}/api/v2/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: this.base },
      body: new URLSearchParams({ username: this.cfg.username || '', password: this.cfg.password || '' }),
    }, this.cfg.timeoutMs);
    const text = await res.text();
    if (res.status === 403) throw new Error('login banned (too many failed attempts)');
    if (!res.ok || text.trim() === 'Fails.') throw new Error('authentication failed (check username/password)');
    const cookies = cookiesFrom(res);
    this.cookie = cookies.length ? cookies.join('; ') : null; // null = auth bypass (whitelisted subnet)
  }

  async call<T = unknown>(path: string, { method = 'GET', form, multipart }: {
    method?: string; form?: Record<string, string>; multipart?: FormData;
  } = {}, retried = false): Promise<T> {
    if (this.cookie === null && !this.triedLogin) {
      this.triedLogin = true;
      await this.login();
    }
    const headers: Record<string, string> = { Referer: this.base };
    if (this.cookie) headers.Cookie = this.cookie;
    let body;
    if (form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(form);
    } else if (multipart) {
      body = multipart;
    }
    const res = await request(`${this.base}/api/v2/${path}`, { method, headers, body }, this.cfg.timeoutMs);
    if (res.status === 403 && !retried) {
      await res.arrayBuffer();
      await this.login();
      return this.call<T>(path, { method, form, multipart }, true);
    }
    if (!res.ok) {
      const err = Object.assign(new Error(`HTTP ${res.status} on ${path}`), { status: res.status });
      throw err;
    }
    const type = res.headers.get('content-type') || '';
    return (type.includes('json') ? await res.json() : await res.text()) as T;
  }

  async fetchState(): Promise<ClientState> {
    if (!this.version) {
      this.version = String(await this.call('app/version')).trim();
      const major = parseInt(this.version.replace(/^v/, ''), 10);
      this.legacyPause = Number.isFinite(major) ? major < 5 : null;
    }
    // Changes-only: sync/maindata returns only torrents/fields that changed since `rid`.
    let r;
    try {
      r = await this.call<QbittorrentSync>(`sync/maindata?rid=${this.rid}`);
    } catch (e) {
      this.resync();
      throw e;
    }
    if (r.full_update || !this.rid) {
      this.store = new Map();
      this.server = {};
    }
    const changed = Object.entries(r.torrents || {});
    for (const [hash, t] of changed) {
      const prev = this.store.get(hash);
      const next = { ...prev, ...t } as QbittorrentTorrent;
      // `tracker` goes empty while no tracker is working; keep the last known one so the torrent stays under it.
      if (!next.tracker && prev?.tracker) next.tracker = prev.tracker;
      this.store.set(hash, next);
    }
    for (const hash of r.torrents_removed || []) this.store.delete(hash);
    Object.assign(this.server, r.server_state || {});
    this.rid = r.rid || 0;

    return {
      version: this.version,
      dlSpeed: this.server.dl_info_speed || 0,
      ulSpeed: this.server.up_info_speed || 0,
      fetched: changed.length,
      torrents: [...this.store].map(([hash, t]) => normalize(hash, t)),
    };
  }

  async pauseLike(modern: string, legacy: string, hashes: string[]) {
    const form = { hashes: hashes.join('|') };
    if (this.legacyPause === true) return this.call(`torrents/${legacy}`, { method: 'POST', form });
    try {
      return await this.call(`torrents/${modern}`, { method: 'POST', form });
    } catch (e) {
      if (errorDetails(e).status !== 404) throw e;
      this.legacyPause = true;
      return this.call(`torrents/${legacy}`, { method: 'POST', form });
    }
  }

  async action(action: Action, hashes: string[], opts: ActionOptions = {}) {
    const form = { hashes: hashes.join('|') };
    switch (action) {
      case 'start': return this.pauseLike('start', 'resume', hashes);
      case 'stop': return this.pauseLike('stop', 'pause', hashes);
      case 'recheck': return this.call('torrents/recheck', { method: 'POST', form });
      case 'reannounce': return this.call('torrents/reannounce', { method: 'POST', form });
      case 'remove':
        return this.call('torrents/delete', { method: 'POST', form: { ...form, deleteFiles: String(!!opts.deleteData) } });
      default: throw new Error(`unsupported action ${action}`);
    }
  }

  async meta(): Promise<ClientMeta> {
    const [path, cats, tags] = await Promise.all([
      this.call<string>('app/defaultSavePath'), this.call<Record<string, QbittorrentCategory>>('torrents/categories'), this.call<string[]>('torrents/tags'),
    ]);
    const catList = Object.values(cats || {});
    return {
      defaultPath: String(path).trim(),
      freeSpace: this.server.free_space_on_disk ?? null,
      categories: catList.map((c) => c.name).sort(),
      categoryPaths: Object.fromEntries(catList.filter((c) => c.savePath).map((c) => [c.name, c.savePath])),
      tags: (tags || []).slice().sort(),
      supports: { category: 'Category', tags: true, sequential: true, skipCheck: true, firstLast: true },
    };
  }

  async unsupported(): Promise<string[]> { return []; }

  /** Create the category up front if it doesn't exist (409 = already exists). */
  async prepareAdd(opts: AddOptions) {
    if (!opts.category) return;
    try {
      await this.call('torrents/createCategory', { method: 'POST', form: { category: opts.category, savePath: '' } });
    } catch (e) {
      if (errorDetails(e).status !== 409) throw e;
    }
  }

  async add(item: AddItem, opts: AddOptions = {}): Promise<OperationResult> {
    const fd = new FormData();
    if (item.magnet !== undefined) fd.append('urls', item.magnet);
    else fd.append('torrents', new Blob([Buffer.from(item.file.data, 'base64')], { type: 'application/x-bittorrent' }), item.file.name || 'file.torrent');
    if (opts.savePath) fd.append('savepath', opts.savePath);
    if (opts.category) fd.append('category', opts.category);
    if (opts.tags && opts.tags.length) fd.append('tags', opts.tags.join(','));
    // "paused" for qBittorrent 4.x, "stopped" for 5.x – sending both is harmless.
    fd.append('paused', String(!!opts.paused));
    fd.append('stopped', String(!!opts.paused));
    if (opts.skipCheck) fd.append('skip_checking', 'true');
    if (opts.sequential) fd.append('sequentialDownload', 'true');
    if (opts.firstLast) fd.append('firstLastPiecePrio', 'true');
    const r = String(await this.call('torrents/add', { method: 'POST', multipart: fd })).trim();
    if (r === 'Fails.') return { ok: false, error: 'rejected (invalid or duplicate torrent)' };
    return { ok: true };
  }
}

function normalize(hash: string, t: QbittorrentTorrent): Torrent {
  return {
    hash,
    name: t.name,
    state: STATE_MAP[t.state] || 'unknown',
    progress: t.progress,
    size: t.size,
    downloaded: t.downloaded,
    uploaded: t.uploaded,
    dlSpeed: t.dlspeed,
    ulSpeed: t.upspeed,
    eta: t.eta >= 8640000 ? -1 : t.eta,
    ratio: t.ratio,
    seeds: t.num_seeds,
    peers: t.num_leechs,
    savePath: t.save_path,
    addedAt: t.added_on,
    error: t.state === 'error' || t.state === 'missingFiles' ? t.state : null,
    labels: [...new Set([t.category || '', ...(t.tags || '').split(',')].map((s) => s.trim()).filter(Boolean))],
    tracker: trackerHost(t.tracker),
  };
}
