// Minimal fake Transmission / qBittorrent / Deluge servers that mimic the parts of each API the hub uses.
import http from 'http';
import assert from 'node:assert/strict';
import type { DelugeAddOptions, DelugeResponses, QbittorrentSync, TransmissionAddArgs, TransmissionResponses, TransmissionTorrent } from '../src/clients/types';

export interface MockServer { server: http.Server; url: string }
export type TransmissionCall = {
  [M in keyof TransmissionResponses]: {
    method: M;
    args: M extends 'torrent-add' ? TransmissionAddArgs :
      M extends 'torrent-get' ? { fields: (keyof TransmissionTorrent)[]; format?: string; ids?: string } :
      M extends 'free-space' ? { path: string } :
      M extends 'session-get' ? { fields?: string[] } :
      M extends 'session-stats' ? Record<string, never> :
      { ids: string[]; 'delete-local-data'?: boolean };
  }
}[keyof TransmissionResponses];
export interface QbittorrentCall { path: string; query: string; body: string; type: string | undefined }
export type DelugeCall = {
  [M in keyof DelugeResponses]: {
    method: M;
    params: M extends 'core.add_torrent_magnet' | 'core.add_torrent_url' ? [string, DelugeAddOptions] :
      M extends 'core.add_torrent_file' ? [string, string, DelugeAddOptions] :
      M extends 'label.add' ? [string] :
      M extends 'label.set_torrent' ? [string, string] : unknown[];
  }
}[keyof DelugeResponses];

function body(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((r) => { const c: Buffer[] = []; req.on('data', (d: Buffer) => c.push(d)); req.on('end', () => r(Buffer.concat(c))); });
}
function listen(handler: http.RequestListener): Promise<MockServer> {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => {
      const address = s.address();
      assert.ok(address && typeof address !== 'string');
      resolve({ server: s, url: `http://127.0.0.1:${address.port}` });
    });
  });
}

export function transmission({ user = 'u', pass = 'p', legacy = false } = {}) {
  const SID = 'sid-' + Math.random().toString(36).slice(2);
  const torrents: TransmissionTorrent[] = [
    { id: 1, hashString: 'a'.repeat(40), name: 'Ubuntu ISO', status: 4, percentDone: 0.5, sizeWhenDone: 1000, totalSize: 1000, downloadedEver: 500, uploadedEver: 10, rateDownload: 100, rateUpload: 5, eta: 5, uploadRatio: 0.02, peersSendingToUs: 3, peersGettingFromUs: 1, downloadDir: '/dl', addedDate: 1700000000, error: 0, errorString: '', labels: ['linux'], metadataPercentComplete: 1, trackers: [{ announce: 'udp://tracker.opentrackr.org:1337/announce' }, { announce: 'https://torrent.ubuntu.com/announce' }] },
    { id: 2, hashString: 'b'.repeat(40), name: 'Debian ISO', status: 0, percentDone: 1, sizeWhenDone: 2000, totalSize: 2000, downloadedEver: 2000, uploadedEver: 4000, rateDownload: 0, rateUpload: 0, eta: -1, uploadRatio: 2, peersSendingToUs: 0, peersGettingFromUs: 0, downloadDir: '/dl', addedDate: 1700000100, error: 0, errorString: '', labels: [], metadataPercentComplete: 1, trackers: [] },
  ];
  const calls: TransmissionCall[] = [];
  const removed: number[] = [];
  return listen(async (req, res) => {
    if (req.url !== '/transmission/rpc' || req.method !== 'POST') { res.writeHead(404); return res.end(); }
    const auth = 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
    if (req.headers.authorization !== auth) { res.writeHead(401); return res.end(); }
    if (req.headers['x-transmission-session-id'] !== SID) { res.writeHead(409, { 'X-Transmission-Session-Id': SID }); return res.end('<h1>409</h1>'); }
    const raw = JSON.parse((await body(req)).toString()) as { method: TransmissionCall['method']; arguments: TransmissionCall['args'] };
    const call = { method: raw.method, args: raw.arguments } as TransmissionCall;
    const { method, args } = call;
    calls.push(call);
    let out: Record<string, unknown> = {};
    if (method === 'session-get') out = { version: '4.0.6 (abc)', 'rpc-version': 17, 'download-dir': '/downloads' };
    else if (method === 'free-space') out = { path: args.path, 'size-bytes': 1e12 };
    else if (method === 'session-stats') out = { downloadSpeed: 100, uploadSpeed: 5 };
    else if (method === 'torrent-get') {
      const f = args.fields;
      const recent = args.ids === 'recently-active';
      const list = recent ? torrents.filter((t) => t.rateDownload > 0 || t.rateUpload > 0) : torrents;
      if (args.format === 'table' && !legacy) out = { torrents: [f, ...list.map((t) => f.map((k) => t[k]))] };
      else out = { torrents: list.map((t) => Object.fromEntries(f.map((k) => [k, t[k]]))) };
      if (recent) out.removed = removed.splice(0);
      // simulate an active download progressing between polls
      torrents[0] && (torrents[0].percentDone = Math.min(1, torrents[0].percentDone + 0.01));
    } else if (method === 'torrent-remove') {
      for (const h of args.ids) {
        const i = torrents.findIndex((t) => t.hashString === h);
        if (i >= 0) removed.push(torrents.splice(i, 1)[0].id);
      }
    } else if (method === 'torrent-add') {
      if (args.filename && args.filename.includes('dup')) out = { 'torrent-duplicate': { name: 'Dup' } };
      else out = { 'torrent-added': { name: args.filename ? 'Magnet torrent' : 'File torrent' } };
    } else if (['torrent-start', 'torrent-stop', 'torrent-verify', 'torrent-reannounce'].includes(method)) out = {};
    else { res.writeHead(200); return res.end(JSON.stringify({ result: 'method name not recognized' })); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ result: 'success', arguments: out }));
  }).then((m) => ({ ...m, calls }));
}

export function qbittorrent({ user = 'admin', pass = 'pw', version = 'v5.0.2' } = {}) {
  const calls: QbittorrentCall[] = [];
  const cookieName = 'QBT_SID_8080';
  const qremoved: string[] = [];
  const qcats = [{ name: 'movies', savePath: '/qdl/movies' }];
  const qtorrents = [
    { hash: 'c'.repeat(40), name: 'Arch ISO', state: 'stalledUP', progress: 1, size: 900, total_size: 900, downloaded: 900, uploaded: 1800, dlspeed: 0, upspeed: 300, eta: 8640000, ratio: 2, num_seeds: 0, num_leechs: 4, save_path: '/q', added_on: 1700000200, category: 'linux', tags: 'keep, 4k', tracker: 'https://tracker.archlinux.org:443/announce' },
    { hash: 'd'.repeat(40), name: 'Fedora ISO', state: 'downloading', progress: 0.25, size: 4000, total_size: 4000, downloaded: 1000, uploaded: 0, dlspeed: 2000, upspeed: 0, eta: 120, ratio: 0, num_seeds: 9, num_leechs: 2, save_path: '/q', added_on: 1700000300, category: '', tags: '', tracker: 'http://torrent.fedoraproject.org:6969/announce' },
  ];
  let sid: string | null = null;
  return listen(async (req, res) => {
    const url = new URL(req.url || '/', 'http://x');
    const raw = await body(req);
    const p = url.pathname.replace('/api/v2/', '');
    calls.push({ path: p, query: url.search, body: raw.toString('latin1'), type: req.headers['content-type'] });
    if (p === 'auth/login') {
      const f = new URLSearchParams(raw.toString());
      if (f.get('username') === user && f.get('password') === pass) {
        sid = Math.random().toString(36).slice(2);
        res.writeHead(200, { 'Set-Cookie': `${cookieName}=${sid}; HttpOnly; path=/`, 'Content-Type': 'text/plain' });
        return res.end('Ok.');
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('Fails.');
    }
    if (!sid || !(req.headers.cookie || '').includes(`${cookieName}=${sid}`)) { res.writeHead(403); return res.end('Forbidden'); }
    const json = (o: unknown) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    const text = (t: string) => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(t); };
    if (p === 'app/version') return text(version);
    if (p === 'app/defaultSavePath') return text('/qdl');
    if (p === 'torrents/categories') return json(Object.fromEntries(qcats.map((c) => [c.name, c])));
    if (p === 'torrents/tags') return json(['keep', '4k']);
    if (p === 'torrents/createCategory') {
      const name = new URLSearchParams(raw.toString()).get('category') || '';
      if (qcats.some((c) => c.name === name)) { res.writeHead(409); return res.end('exists'); }
      qcats.push({ name, savePath: '' });
      return text('');
    }
    if (p === 'sync/maindata') {
      const rid = Number(url.searchParams.get('rid') || 0);
      const out: QbittorrentSync = { rid: rid + 1, server_state: { dl_info_speed: 2000, up_info_speed: 300 } };
      if (rid === 0) {
        out.full_update = true;
        out.torrents = Object.fromEntries(qtorrents.map(({ hash, ...t }) => [hash, t]));
      } else {
        // only the downloading torrent changed: send just its changed fields (tracker '' = none working right now)
        const d = qtorrents.find((t) => t.state === 'downloading');
        if (d) { d.progress = Math.min(1, d.progress + 0.05); out.torrents = { [d.hash]: { progress: d.progress, tracker: '' } }; }
        out.torrents_removed = qremoved.splice(0);
      }
      return json(out);
    }
    if (p === 'torrents/delete') {
      const hs = (new URLSearchParams(raw.toString()).get('hashes') || '').split('|');
      for (const h of hs) { const i = qtorrents.findIndex((t) => t.hash === h); if (i >= 0) { qtorrents.splice(i, 1); qremoved.push(h); } }
      return text('');
    }
    if (p === 'torrents/info') return json(qtorrents);
    const isV5 = !version.startsWith('v4');
    if ((p === 'torrents/stop' || p === 'torrents/start') && !isV5) { res.writeHead(404); return res.end(); }
    if (['torrents/stop', 'torrents/start', 'torrents/pause', 'torrents/resume', 'torrents/recheck', 'torrents/delete', 'torrents/reannounce'].includes(p)) return text('');
    if (p === 'torrents/add') return text('Ok.');
    res.writeHead(404); res.end();
  }).then((m) => ({ ...m, calls }));
}

export function deluge({ pass = 'deluge', v1 = false } = {}) {
  const calls: DelugeCall[] = [];
  let session: string | null = null;
  let connected = false;
  const labels = ['tv'];
  return listen(async (req, res) => {
    const raw = JSON.parse((await body(req)).toString()) as DelugeCall & { id: number };
    const { method, params, id } = raw;
    calls.push(raw);
    const send = (result: unknown, error: { message: string; code: number } | null = null, headers: http.OutgoingHttpHeaders = {}) => { res.writeHead(200, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify({ id, result, error })); };
    if (method === 'auth.login') {
      if (params[0] !== pass) return send(false);
      session = Math.random().toString(36).slice(2);
      return send(true, null, { 'Set-Cookie': `_session_id=${session}; Path=/json` });
    }
    if (!session || !(req.headers.cookie || '').includes(session)) return send(null, { message: 'Not authenticated', code: 1 });
    if (method === 'web.connected') return send(connected);
    if (method === 'web.get_hosts') return send([['host1', '127.0.0.1', 58846, 'localclient']]);
    if (method === 'web.connect') { connected = true; return send([]); }
    if (method.startsWith('core.') || method === 'daemon.info') {
      if (!connected) return send(null, { message: 'Unknown method', code: 2 });
    }
    if (method === 'daemon.info') return send('2.1.1');
    if (method === 'core.get_config_value') return send('/deluge-dl');
    if (method === 'core.get_free_space') return send(5e11);
    if (method === 'core.get_enabled_plugins') return send(['Label']);
    if (method === 'label.get_labels') return send(labels.slice());
    if (method === 'label.add') { labels.push(params[0]); return send(null); }
    if (method === 'label.set_torrent') return send(null);
    if (method === 'web.update_ui') return send({
      connected,
      torrents: connected ? { ['e'.repeat(40)]: { name: 'Mint ISO', state: 'Seeding', progress: 100, total_wanted: 3000, total_done: 3000, total_uploaded: 300, download_payload_rate: 0, upload_payload_rate: 40, eta: 0, ratio: 0.1, num_seeds: 0, num_peers: 1, save_path: '/d', time_added: 1700000400.5, label: '', message: 'OK', tracker_host: 'linuxmint.com' } } : {},
      stats: { download_rate: 0, upload_rate: 40 },
    });
    if (v1 && /_torrents$/.test(method)) return send(null, { message: 'Unknown method', code: 2 });
    if (method.startsWith('core.')) return send(method.startsWith('core.add') ? 'newhash' : null);
    send(null, { message: 'Unknown method', code: 2 });
  }).then((m) => ({ ...m, calls }));
}
