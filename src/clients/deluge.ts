import { request, cookiesFrom } from './http';
import { errorDetails } from '../errors';
import { trackerHost } from './tracker';
import type { Action, ActionOptions, AddItem, AddOptions, ClientMeta, ClientState, OperationResult, RuntimeConnection, Torrent, TorrentClient, TorrentState } from '../types';
import type { DelugeAddOptions, DelugeResponses } from './types';

const FIELDS = [
  'name', 'state', 'progress', 'total_wanted', 'total_done', 'total_uploaded',
  'download_payload_rate', 'upload_payload_rate', 'eta', 'ratio', 'num_seeds',
  'num_peers', 'save_path', 'time_added', 'label', 'message', 'tracker_host',
];

const STATE_MAP: Record<string, TorrentState> = {
  Downloading: 'downloading', Seeding: 'seeding', Paused: 'paused', Checking: 'checking',
  Queued: 'queued', Error: 'error', Allocating: 'downloading', Moving: 'moving',
};

export default class DelugeClient implements TorrentClient {
  cfg: RuntimeConnection;
  url: string;
  cookie: string | null;
  seq: number;
  version: string | null;
  labelPlugin?: boolean;
  pluginCheckedAt?: number;

  constructor(cfg: RuntimeConnection) {
    this.cfg = cfg;
    let url = cfg.url.replace(/\/+$/, '');
    if (!/\/json$/.test(url)) url += '/json';
    this.url = url;
    this.cookie = null;
    this.seq = 0;
    this.version = null;
  }

  async raw<M extends keyof DelugeResponses>(method: M, params: unknown[] = []): Promise<DelugeResponses[M]> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (this.cookie) headers.Cookie = this.cookie;
    const res = await request(this.url, {
      method: 'POST', headers, body: JSON.stringify({ method, params, id: ++this.seq }),
    }, this.cfg.timeoutMs);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const cookies = cookiesFrom(res);
    if (cookies.length) this.cookie = cookies.join('; ');
    const body = await res.json() as { result: DelugeResponses[M]; error?: { message?: string; code: number } };
    if (body.error) {
      const err = Object.assign(new Error(body.error.message || 'Deluge error'), { code: body.error.code });
      throw err;
    }
    return body.result;
  }

  resync() {}

  async login() {
    const ok = await this.raw('auth.login', [this.cfg.password || '']);
    if (!ok) throw new Error('authentication failed (check password)');
    await this.ensureDaemon();
  }

  /** The Deluge web UI must be connected to a daemon before core.* calls work. */
  async ensureDaemon() {
    if (await this.raw('web.connected')) return;
    const hosts = (await this.raw('web.get_hosts')) || [];
    if (!hosts.length) throw new Error('web UI has no daemon hosts configured');
    const wanted = this.cfg.daemonHost;
    const host = hosts.find((h) => wanted && (h[0] === wanted || h[1] === wanted || `${h[1]}:${h[2]}` === wanted)) || hosts[0];
    await this.raw('web.connect', [host[0]]);
    for (let i = 0; i < 10; i++) {
      if (await this.raw('web.connected')) return;
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error('could not connect web UI to the Deluge daemon');
  }

  async call<M extends keyof DelugeResponses>(method: M, params: unknown[] = [], retried = false): Promise<DelugeResponses[M]> {
    if (!this.cookie) await this.login();
    try {
      return await this.raw(method, params);
    } catch (e) {
      // code 1 = not authenticated; also re-check daemon connection once.
      if (retried) throw e;
      if (errorDetails(e).code === 1) await this.login();
      else if (/unknown method|not connected/i.test(errorDetails(e).message)) await this.ensureDaemon();
      else throw e;
      return this.call(method, params, true);
    }
  }

  async fetchState(): Promise<ClientState> {
    const ui = await this.call('web.update_ui', [FIELDS, {}]);
    if (ui && ui.connected === false) {
      await this.ensureDaemon();
      throw new Error('daemon was disconnected, reconnecting');
    }
    if (!this.version) {
      try { this.version = String(await this.call('daemon.info')); } catch { this.version = 'deluge'; }
    }
    const torrents = Object.entries((ui && ui.torrents) || {}).map(([hash, t]): Torrent => ({
      hash,
      name: t.name,
      state: STATE_MAP[t.state] || 'unknown',
      progress: (t.progress || 0) / 100,
      size: t.total_wanted,
      downloaded: t.total_done,
      uploaded: t.total_uploaded,
      dlSpeed: t.download_payload_rate,
      ulSpeed: t.upload_payload_rate,
      eta: t.eta > 0 ? t.eta : -1,
      ratio: t.ratio >= 0 ? t.ratio : 0,
      seeds: t.num_seeds,
      peers: t.num_peers,
      savePath: t.save_path,
      addedAt: Math.round(t.time_added || 0),
      error: t.state === 'Error' ? (t.message || 'error') : null,
      labels: t.label ? [t.label] : [],
      tracker: trackerHost(t.tracker_host),
    }));
    const stats = (ui && ui.stats) || {};
    // Deluge's web API has no changes-only call, so it is always a full fetch (the hub still diffs it for the browser).
    return { version: this.version, dlSpeed: stats.download_rate || 0, ulSpeed: stats.upload_rate || 0, fetched: torrents.length, torrents };
  }

  /** Try the Deluge 2 batch method; fall back to one call per torrent (Deluge 1.3). */
  async batch(multi: keyof DelugeResponses, single: keyof DelugeResponses, hashes: string[], extra: unknown[] = []) {
    try {
      return await this.call(multi, [hashes, ...extra]);
    } catch (e) {
      if (!/unknown method/i.test(errorDetails(e).message)) throw e;
      for (const h of hashes) await this.call(single, [single === 'core.remove_torrent' ? h : [h], ...extra]);
      return null;
    }
  }

  async action(action: Action, hashes: string[], opts: ActionOptions = {}) {
    switch (action) {
      case 'start': return this.batch('core.resume_torrents', 'core.resume_torrent', hashes);
      case 'stop': return this.batch('core.pause_torrents', 'core.pause_torrent', hashes);
      case 'recheck': return this.call('core.force_recheck', [hashes]);
      case 'reannounce': return this.call('core.force_reannounce', [hashes]);
      case 'remove': return this.batch('core.remove_torrents', 'core.remove_torrent', hashes, [!!opts.deleteData]);
      default: throw new Error(`unsupported action ${action}`);
    }
  }

  async hasLabelPlugin() {
    if (this.labelPlugin === undefined || Date.now() - (this.pluginCheckedAt || 0) > 60000) {
      const plugins = (await this.call('core.get_enabled_plugins')) || [];
      this.labelPlugin = plugins.includes('Label');
      this.pluginCheckedAt = Date.now();
    }
    return this.labelPlugin;
  }

  get isV2() { return /^2\./.test(this.version || ''); }

  async meta(): Promise<ClientMeta> {
    if (!this.version) {
      try { this.version = String(await this.call('daemon.info')); } catch { this.version = 'deluge'; }
    }
    const path = await this.call('core.get_config_value', ['download_location']);
    let freeSpace: number | null = null;
    try { freeSpace = await this.call('core.get_free_space', [path]); } catch { /* ignore */ }
    const label = await this.hasLabelPlugin();
    const labels = label ? ((await this.call('label.get_labels')) || []).slice().sort() : [];
    return {
      defaultPath: path,
      freeSpace,
      categories: labels,
      tags: [],
      supports: { category: label ? 'Label' : null, tags: false, sequential: this.isV2, skipCheck: this.isV2, firstLast: true },
    };
  }

  async unsupported(opts: AddOptions) {
    const out = [];
    if (opts.category && !(await this.hasLabelPlugin())) out.push('label ignored: Label plugin is not enabled');
    if (opts.tags && opts.tags.length) out.push('tags not supported (Deluge has a single label)');
    if (!this.version) { try { this.version = String(await this.call('daemon.info')); } catch { /* ignore */ } }
    if (opts.sequential && !this.isV2) out.push('sequential download needs Deluge 2');
    if (opts.skipCheck && !this.isV2) out.push('skip hash check needs Deluge 2');
    return out;
  }

  /** Deluge labels are lowercase and must exist before use. */
  labelName(category?: string) { return String(category || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_'); }

  async prepareAdd(opts: AddOptions) {
    if (!opts.category || !(await this.hasLabelPlugin())) return;
    const name = this.labelName(opts.category);
    const labels = (await this.call('label.get_labels')) || [];
    if (!labels.includes(name)) await this.call('label.add', [name]);
  }

  async add(item: AddItem, opts: AddOptions = {}): Promise<OperationResult> {
    const options: DelugeAddOptions = { add_paused: !!opts.paused };
    if (opts.savePath) options.download_location = opts.savePath;
    if (opts.firstLast) options.prioritize_first_last_pieces = true;
    if (opts.sequential && this.isV2) options.sequential_download = true;
    if (opts.skipCheck && this.isV2) options.seed_mode = true;
    let id;
    if (item.magnet !== undefined && item.magnet.startsWith('magnet:')) id = await this.call('core.add_torrent_magnet', [item.magnet, options]);
    else if (item.magnet !== undefined) id = await this.call('core.add_torrent_url', [item.magnet, options]);
    else id = await this.call('core.add_torrent_file', [item.file.name || 'file.torrent', item.file.data, options]);
    if (!id) return { ok: true, duplicate: true };
    if (opts.category && this.labelPlugin) {
      try { await this.call('label.set_torrent', [id, this.labelName(opts.category)]); } catch (e) { return { ok: true, note: `added, but label failed: ${errorDetails(e).message}` }; }
    }
    return { ok: true };
  }
}
