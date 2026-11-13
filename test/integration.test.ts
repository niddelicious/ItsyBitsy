import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, type ChildProcessByStdio } from 'child_process';
import type { Readable } from 'node:stream';
import * as mocks from './mocks';
import type { ApiResponseFor, PublicConnection, StoreData } from '../src/types';

let tr1: Awaited<ReturnType<typeof mocks.transmission>>;
let tr2: typeof tr1;
let qb: Awaited<ReturnType<typeof mocks.qbittorrent>>;
let qb4: typeof qb;
let dl: Awaited<ReturnType<typeof mocks.deluge>>;
let dl1: typeof dl;
let hub: ChildProcessByStdio<null, Readable, null>;
let base: string;
let dataDir: string;
let tempDir: string;
const PASSWORD = 'secret';

function present<T>(value: T | null | undefined): T {
  assert.ok(value !== null && value !== undefined, 'expected a value');
  return value;
}

async function start() {
  [tr1, tr2, qb, qb4, dl, dl1] = await Promise.all([
    mocks.transmission(), mocks.transmission({ legacy: true }), mocks.qbittorrent(),
    mocks.qbittorrent({ version: 'v4.6.7' }), mocks.deluge(), mocks.deluge({ v1: true }),
  ]);
  const cfg = {
    cacheMs: 0,
    instances: [
      { id: 'tr1', name: 'TR One', type: 'transmission', url: tr1.url, username: 'u', password: '${TR_PASS}' },
      { id: 'tr2', name: 'TR Two', type: 'transmission', url: tr2.url, username: 'u', password: 'p' },
      { id: 'qb', name: 'qBit 5', type: 'qbittorrent', url: qb.url, username: 'admin', password: 'pw' },
      { id: 'qb4', name: 'qBit 4', type: 'qbittorrent', url: qb4.url, username: 'admin', password: 'pw' },
      { id: 'dl', name: 'Deluge', type: 'deluge', url: dl.url, password: 'deluge' },
      { id: 'dl1', name: 'Deluge 1', type: 'deluge', url: dl1.url, password: 'deluge' },
      { id: 'dead', name: 'Offline', type: 'transmission', url: 'http://127.0.0.1:1', username: 'x', password: 'y' },
    ],
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-'));
  tempDir = dir;
  const file = path.join(dir, 'config.json');
  dataDir = path.join(dir, 'data');
  fs.writeFileSync(file, JSON.stringify(cfg));
  const port = 18000 + Math.floor(Math.random() * 1000);
  base = `http://127.0.0.1:${port}`;
  hub = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: { ...process.env, CONFIG_PATH: file, DATA_DIR: dataDir, PORT: String(port), APP_PASSWORD: PASSWORD, TR_PASS: 'p', HUB_SECRET_KEY: 'test-key-0123456789abcdefghijklmnopqrstuvwxyz' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('hub startup timed out')), 10000);
    const onExit = (code: number | null) => { clearTimeout(timer); reject(new Error(`hub exited before startup (${code})`)); };
    hub.once('error', (error) => { clearTimeout(timer); reject(error); });
    hub.once('exit', onExit);
    hub.stdout.on('data', (d: Buffer) => {
      if (!d.toString().includes('listening')) return;
      clearTimeout(timer);
      hub.off('exit', onExit);
      resolve();
    });
  });
}

let cookie = '';
async function call<const P extends string, T = ApiResponseFor<P>>(p: P, body?: unknown, method?: string): Promise<{ status: number; json: T }> {
  const opts: RequestInit = body === undefined && !method ? { headers: { Cookie: cookie } } : {
    method: method || 'POST', body: JSON.stringify(body || {}), headers: { 'Content-Type': 'application/json', 'X-Hub': '1', Cookie: cookie },
  };
  const res = await fetch(base + p, opts);
  const sc = res.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  return { status: res.status, json: await res.json() as T };
}

test.before(start);
test.after(async () => {
  if (hub && hub.exitCode === null && hub.signalCode === null) {
    await new Promise<void>((resolve) => { hub.once('exit', () => resolve()); hub.kill(); });
  }
  await Promise.all([tr1, tr2, qb, qb4, dl, dl1].filter(Boolean).map((m) =>
    new Promise<void>((resolve, reject) => m.server.close((error) => error ? reject(error) : resolve()))));
  if (tempDir) fs.rmSync(tempDir, { recursive: true });
});

test('requires login', async () => {
  assert.equal((await call('/api/state')).status, 401);
  assert.equal((await call('/api/login', { password: 'nope' })).status, 401);
  assert.equal((await call('/api/login', { password: PASSWORD })).status, 200);
});

test('POST without X-Hub header is rejected', async () => {
  const res = await fetch(base + '/api/action', { method: 'POST', headers: { Cookie: cookie }, body: '{}' });
  assert.equal(res.status, 403);
});

test('aggregates all instances', async () => {
  const { status, json } = await call('/api/state');
  assert.equal(status, 200);
  const byId = Object.fromEntries(json.instances.map((i) => [i.id, i]));
  for (const id of ['tr1', 'tr2', 'qb', 'qb4', 'dl', 'dl1']) assert.ok(byId[id].online, `${id} online: ${byId[id].error}`);
  assert.equal(byId.dead.online, false);
  assert.match(present(byId.dead.error), /connection failed/);
  assert.equal(json.torrents.length, 2 + 2 + 2 + 2 + 1 + 1);
  const t = json.torrents.find((x) => x.id === `tr1:${'a'.repeat(40)}`);
  assert.ok(t);
  assert.equal(t.state, 'downloading');
  assert.deepEqual(t.labels, ['linux']);
  assert.equal(t.tracker, 'opentrackr.org', 'first Transmission tracker, shortened');
  const debian = present(json.torrents.find((x) => x.id === `tr1:${'b'.repeat(40)}`));
  assert.deepEqual(debian.labels, []);
  assert.equal(debian.tracker, '');
  const arch = present(json.torrents.find((x) => x.instance === 'qb' && x.name === 'Arch ISO'));
  assert.deepEqual(arch.labels, ['linux', 'keep', '4k'], 'qBittorrent category + tags');
  assert.equal(arch.tracker, 'archlinux.org');
  assert.equal(present(json.torrents.find((x) => x.id === `tr2:${'b'.repeat(40)}`)).state, 'completed');
  assert.equal(present(json.torrents.find((x) => x.instance === 'qb' && x.name === 'Arch ISO')).eta, -1);
  const d = json.torrents.find((x) => x.instance === 'dl');
  assert.ok(d);
  assert.equal(d.progress, 1);
  assert.equal(d.state, 'seeding');
  assert.deepEqual(d.labels, []);
  assert.equal(d.tracker, 'linuxmint.com');
  assert.equal(byId.qb.dlSpeed, 2000);
  assert.equal(byId.dl.ulSpeed, 40);
});

let cursor: string;
test('changes-only: second poll returns only changed torrents', async () => {
  const first = await call('/api/state');
  assert.equal(first.json.full, true);
  cursor = first.json.cursor;
  const trBefore = tr1.calls.filter((c) => c.method === 'torrent-get').length;
  const second = await call(`/api/state?since=${cursor}`);
  assert.equal(second.json.full, false);
  // Only the actively downloading torrents changed (one per tr/qb instance), not all 10.
  const ids = second.json.torrents.map((t) => t.id).sort();
  assert.ok(ids.length > 0 && ids.length < 10, `got ${ids.length}`);
  assert.ok(ids.includes(`tr1:${'a'.repeat(40)}`));
  assert.ok(ids.includes(`qb:${'d'.repeat(40)}`));
  assert.ok(!ids.includes(`tr2:${'b'.repeat(40)}`), 'idle torrent should not be resent');
  assert.equal(second.json.total, 10);
  // Hub asked Transmission for recently-active only, and qBittorrent with a non-zero rid.
  const trGet = tr1.calls.filter((c) => c.method === 'torrent-get').slice(trBefore);
  assert.ok(trGet.every((c) => c.args.ids === 'recently-active'));
  assert.ok(qb.calls.some((c) => c.path === 'sync/maindata' && /rid=[1-9]/.test(c.query)));
  // Merged qBittorrent partial update kept the other fields.
  const fedora = second.json.torrents.find((t) => t.id === `qb:${'d'.repeat(40)}`);
  assert.ok(fedora);
  assert.equal(fedora.name, 'Fedora ISO');
  assert.ok(fedora.progress > 0.25);
  assert.equal(fedora.tracker, 'fedoraproject.org', 'keeps the last known tracker while none is working');
  cursor = second.json.cursor;
  // Bogus/old cursor -> full list
  assert.equal((await call('/api/state?since=deadbeef.3')).json.full, true);
});

test('bulk actions fan out per instance', async () => {
  const ids = [`tr1:${'a'.repeat(40)}`, `tr2:${'b'.repeat(40)}`, `qb:${'c'.repeat(40)}`, `qb4:${'c'.repeat(40)}`, `dl:${'e'.repeat(40)}`, `dl1:${'e'.repeat(40)}`];
  const { json } = await call('/api/action', { action: 'stop', ids });
  assert.equal(json.results.length, 6);
  json.results.forEach((r) => assert.ok(r.ok, `${r.instance}: ${r.error}`));
  assert.ok(tr1.calls.some((c) => c.method === 'torrent-stop' && c.args.ids[0] === 'a'.repeat(40)));
  assert.ok(qb.calls.some((c) => c.path === 'torrents/stop'));
  assert.ok(qb4.calls.some((c) => c.path === 'torrents/pause'));
  assert.ok(dl.calls.some((c) => c.method === 'core.pause_torrents'));
  assert.ok(dl1.calls.some((c) => c.method === 'core.pause_torrent'));

  const rm = await call('/api/action', { action: 'remove', ids, deleteData: true });
  rm.json.results.forEach((r) => assert.ok(r.ok, `${r.instance}: ${r.error}`));
  assert.ok(tr1.calls.some((c) => c.method === 'torrent-remove' && c.args['delete-local-data'] === true));
  assert.ok(qb.calls.some((c) => c.path === 'torrents/delete' && c.body.includes('deleteFiles=true')));
  assert.ok(dl.calls.some((c) => c.method === 'core.remove_torrents' && c.params[1] === true));
  assert.ok(dl1.calls.some((c) => c.method === 'core.remove_torrent' && c.params[1] === true));

  // Removed torrents are reported to the browser as removed ids.
  const after = await call(`/api/state?since=${cursor}`);
  assert.equal(after.json.full, false);
  assert.ok(after.json.removed.includes(`tr1:${'a'.repeat(40)}`), JSON.stringify(after.json.removed));
  assert.ok(after.json.removed.includes(`qb:${'c'.repeat(40)}`));
});

test('adds magnets and files to multiple targets', async () => {
  const fileData = Buffer.from('d8:announce0:e').toString('base64');
  const { json } = await call('/api/add', {
    targets: ['tr1', 'qb', 'dl', 'dead'],
    magnets: ['magnet:?xt=urn:btih:' + 'f'.repeat(40) + '&dn=My+Linux', 'f'.repeat(40), 'garbage'],
    files: [{ name: 'x.torrent', data: fileData }],
    paused: true,
    savePath: '/downloads/linux',
  });
  // 3 valid items (2 magnets + 1 file) × 3 reachable targets, plus one error for the offline target
  assert.equal(json.results.length, 10);
  assert.match(present(present(json.results.find((r) => r.instance === 'dead')).error), /connection failed/);
  const okFor = (inst: string) => json.results.filter((r) => r.instance === inst && r.ok).length;
  assert.equal(okFor('tr1'), 3);
  assert.equal(okFor('qb'), 3);
  assert.equal(okFor('dl'), 3);
  assert.equal(okFor('dead'), 0);
  assert.ok(json.results.some((r) => r.item === 'My Linux'));
  const add = tr1.calls.filter((c) => c.method === 'torrent-add').find((c) => c.args.metainfo);
  assert.ok(add);
  assert.equal(add.args.paused, true);
  assert.equal(add.args['download-dir'], '/downloads/linux');
  const qadd = qb.calls.find((c) => c.path === 'torrents/add' && c.body.includes('x.torrent'));
  assert.ok(qadd);
  assert.match(present(qadd.type), /multipart\/form-data/);
  assert.ok(qadd.body.includes('/downloads/linux'));
  assert.ok(dl.calls.some((c) => c.method === 'core.add_torrent_file' && c.params[2].add_paused === true && c.params[2].download_location === '/downloads/linux'));
  assert.ok(dl.calls.some((c) => c.method === 'core.add_torrent_magnet'));
});

test('meta: default folder, free space, categories and capabilities', async () => {
  const tr = (await call('/api/meta?instance=tr1')).json;
  assert.equal(tr.defaultPath, '/downloads');
  assert.equal(tr.freeSpace, 1e12);
  assert.equal(tr.supports.category, 'Label');
  assert.equal(tr.supports.sequential, false); // 4.0 mock
  assert.ok(tr.paths.includes('/downloads'));
  const q = (await call('/api/meta?instance=qb')).json;
  assert.deepEqual(q.tags, ['4k', 'keep']);
  assert.ok(q.categories.includes('movies'));
  assert.ok(q.paths.includes('/qdl/movies'), 'category folder suggested');
  const d = (await call('/api/meta?instance=dl')).json;
  assert.equal(d.supports.category, 'Label');
  assert.deepEqual(d.categories, ['tv']);
  assert.equal((await call('/api/meta?instance=nope')).status, 404);
});

test('add with per-target folder, category, tags and options', async () => {
  const { json } = await call('/api/add', {
    targets: [
      { id: 'tr1', savePath: '/downloads/tv', category: 'tv' },
      { id: 'qb', savePath: '', category: 'anime' },
      { id: 'dl', savePath: '/deluge-dl/Shows', category: 'Shows' },
    ],
    magnets: ['magnet:?xt=urn:btih:' + '1'.repeat(40)],
    tags: 'keep, 4k',
    sequential: true, skipCheck: true, firstLast: true,
  });
  const tradd = tr1.calls.filter((c) => c.method === 'torrent-add').pop();
  assert.ok(tradd);
  assert.deepEqual(tradd.args.labels, ['tv', 'keep', '4k']);
  assert.equal(tradd.args['download-dir'], '/downloads/tv');
  assert.equal(tradd.args.sequential_download, undefined, 'not sent to 4.0');
  const trNote = json.results.find((r) => r.instance === 'tr1' && r.item === 'options');
  assert.ok(trNote);
  assert.match(present(trNote.note), /sequential download needs Transmission 4.1/);
  assert.match(present(trNote.note), /skip hash check/);

  assert.ok(qb.calls.some((c) => c.path === 'torrents/createCategory' && c.body.includes('anime')));
  const qadd = present(qb.calls.filter((c) => c.path === 'torrents/add').pop()).body;
  for (const s of ['anime', 'keep,4k', 'sequentialDownload', 'skip_checking', 'firstLastPiecePrio']) assert.ok(qadd.includes(s), s);
  assert.ok(!json.results.some((r) => r.instance === 'qb' && r.item === 'options'));

  assert.ok(dl.calls.some((c) => c.method === 'label.add' && c.params[0] === 'shows'));
  const dadd = dl.calls.filter((c) => c.method === 'core.add_torrent_magnet').find((c) => c.params[0].includes('1111'));
  assert.ok(dadd);
  assert.equal(dadd.params[1].download_location, '/deluge-dl/Shows');
  assert.equal(dadd.params[1].sequential_download, true);
  assert.equal(dadd.params[1].seed_mode, true);
  assert.equal(dadd.params[1].prioritize_first_last_pieces, true);
  assert.ok(dl.calls.some((c) => c.method === 'label.set_torrent' && c.params[1] === 'shows'));
  assert.match(present(present(json.results.find((r) => r.instance === 'dl' && r.item === 'options')).note), /tags not supported/);
  json.results.filter((r) => r.item !== 'options').forEach((r) => assert.ok(r.ok, `${r.instance}: ${r.error}`));
});

test('legacy config.json was imported into encrypted storage', () => {
  const raw = fs.readFileSync(path.join(dataDir, 'hub.json'), 'utf8');
  const stored = JSON.parse(raw) as StoreData;
  assert.equal(stored.instances.length, 7);
  assert.ok(!/"password":\s*"(?!enc:v1:)/.test(raw), 'every stored password is encrypted');
  assert.match(present(stored.instances[0].password), /^enc:v1:/);
  assert.equal(stored.instances[0].id, 'tr1');
  assert.equal(fs.statSync(path.join(dataDir, 'hub.json')).mode & 0o777, 0o600);
});

test('connections CRUD', async () => {
  const list = (await call('/api/connections')).json;
  assert.equal(list.connections.length, 7);
  assert.ok(list.connections.every((c) => !('password' in c)), 'passwords never leave the server');
  assert.equal(present(list.connections.find((c) => c.id === 'tr1')).hasPassword, true);

  // test: good and bad credentials
  assert.equal((await call('/api/connections/test', { type: 'transmission', url: tr2.url, username: 'u', password: 'p' })).json.ok, true);
  const bad = (await call('/api/connections/test', { type: 'transmission', url: tr2.url, username: 'u', password: 'wrong' })).json;
  assert.equal(bad.ok, false);
  assert.match(present(bad.error), /authentication failed/);
  // test an existing connection with the stored password (blank password = keep)
  assert.equal((await call('/api/connections/test', { id: 'tr1', type: 'transmission', url: tr1.url, password: '' })).json.ok, true);

  // create
  const created = await call<'/api/connections', PublicConnection>('/api/connections', { type: 'transmission', name: 'TR One', url: tr1.url, username: 'u', password: 'p', paths: '/a\n/b' });
  assert.equal(created.status, 201);
  assert.equal(created.json.id, 'tr-one'); // slug from name, unique
  assert.deepEqual(created.json.paths, ['/a', '/b']);
  let st = (await call('/api/state')).json;
  assert.ok(st.instances.some((i) => i.id === 'tr-one' && i.online));
  assert.ok(st.torrents.some((t) => t.instance === 'tr-one'));

  // validation
  assert.equal((await call('/api/connections', { type: 'rtorrent', url: 'http://x' })).status, 400);
  assert.equal((await call('/api/connections', { type: 'deluge', url: 'ftp://x' })).status, 400);

  // update: rename, keep password
  const upd = await call('/api/connections/tr-one', { name: 'Renamed', password: '' }, 'PUT');
  assert.equal(upd.json.name, 'Renamed');
  assert.equal(upd.json.hasPassword, true);

  // tab group: trimmed, whitespace collapsed, reported in /api/state, empty clears it
  const grouped = await call('/api/connections/tr-one', { group: '  Audio   books ' }, 'PUT');
  assert.equal(grouped.json.group, 'Audio books');
  st = (await call('/api/state')).json;
  assert.equal(present(st.instances.find((i) => i.id === 'tr-one')).group, 'Audio books');
  assert.equal(present(st.instances.find((i) => i.id === 'tr1')).group, null);
  assert.equal((await call('/api/connections/tr-one', { group: '' }, 'PUT')).json.group, undefined);
  st = (await call('/api/state')).json;
  assert.ok(present(st.instances.find((i) => i.id === 'tr-one')).online, 'still authenticates with kept password');

  // reorder
  const ord = (await call('/api/connections/order', { ids: ['tr-one'] })).json;
  assert.equal(ord.connections[0].id, 'tr-one');
  assert.equal((await call('/api/state')).json.instances[0].id, 'tr-one');

  // delete -> its torrents are reported removed
  const cur = (await call('/api/state')).json.cursor;
  assert.equal((await call('/api/connections/tr-one', undefined, 'DELETE')).status, 200);
  const after = (await call(`/api/state?since=${cur}`)).json;
  assert.ok(after.removed.some((id) => id.startsWith('tr-one:')));
  assert.ok(!after.instances.some((i) => i.id === 'tr-one'));
  assert.equal((await call('/api/connections/tr-one', undefined, 'DELETE')).status, 404);
});

test('scripts, styles and icons are linked with a version stamp', async () => {
  const version = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')).version;
  const page = await fetch(base + '/');
  assert.equal(page.headers.get('cache-control'), 'no-cache');
  const html = await page.text();
  const stamp = (name: string, text = html) => {
    const m = new RegExp(`(?:href|src)="(${name.replace('.', '\\.')}\\?v=([^"]+))"`).exec(text);
    assert.ok(m, `${name} is stamped`);
    assert.ok(m[2].startsWith(version + '-'), `${name} stamp starts with the version: ${m[2]}`);
    return m[1];
  };
  const css = stamp('style.css'), js = stamp('app.js');
  stamp('icon.svg'); stamp('manifest.json');
  assert.doesNotMatch(html, /(?:href|src)="(?:style\.css|app\.js|icon\.svg)"/, 'no unstamped asset links left');

  // Current stamp -> cached for a year; unstamped or stale stamp -> revalidate every time.
  const fresh = await fetch(`${base}/${css}`);
  assert.equal(fresh.status, 200);
  assert.match(present(fresh.headers.get('cache-control')), /max-age=31536000.*immutable/);
  assert.match(present((await fetch(`${base}/${js}`)).headers.get('cache-control')), /immutable/);
  assert.equal((await fetch(`${base}/style.css?v=0.0.1-old`)).headers.get('cache-control'), 'no-cache');
  const plain = await fetch(`${base}/style.css`);
  assert.equal(plain.headers.get('cache-control'), 'no-cache');

  // ETag revalidation.
  const etag = present(plain.headers.get('etag'));
  const again = await fetch(`${base}/style.css`, { headers: { 'If-None-Match': etag } });
  assert.equal(again.status, 304);

  // The manifest's icon is stamped too.
  const manifest = await (await fetch(base + '/manifest.json')).json() as { icons: { src: string }[] };
  assert.match(manifest.icons[0].src, new RegExp(`^icon\\.svg\\?v=${version.replace(/\./g, '\\.')}-`));
});

test('serves the UI', async () => {
  const res = await fetch(base + '/');
  assert.equal(res.status, 200);
  assert.match(await res.text(), /ItsyBitsy/);
  assert.deepEqual(await (await fetch(base + '/healthz')).json(), { ok: true, version: JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')).version });
  assert.equal((await fetch(base + '/../src/server.js')).status, 404);
  assert.equal((await fetch(base + '/app.ts')).status, 404);
  assert.equal((await fetch(base + '/style.css')).status, 200);
  const app = await fetch(base + '/app.js');
  assert.equal(app.status, 200);
  assert.match(present(app.headers.get('content-type')), /javascript/);
  const script = await app.text();
  assert.match(script, /thStats/);
  assert.ok(!script.includes('require('), 'browser build must not contain CommonJS imports');
});
