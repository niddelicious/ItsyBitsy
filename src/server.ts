import http, { type IncomingMessage, type ServerResponse, type OutgoingHttpHeaders } from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Hub } from './hub';
import { Store, subkey } from './store';
import { Auth } from './auth';
import { errorDetails } from './errors';
import type { Action, AddItem, AddTarget } from './types';

const ROOT_DIR = path.join(__dirname, '..', '..');

const PORT = parseInt(process.env.PORT || '8080', 10);
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT_DIR, 'data');
const LEGACY_CONFIG = process.env.CONFIG_PATH || path.join(ROOT_DIR, 'config.json');
const MAX_BODY = 64 * 1024 * 1024;
const VERSION = (JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')) as { version: string }).version;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const STATIC_DIR = path.join(ROOT_DIR, 'public');

function startup<T>(make: () => T): T {
  try { return make(); } catch (e) {
    console.error(`Configuration error: ${errorDetails(e).message}`);
    process.exit(1);
  }
}
const store = startup(() => new Store({ dataDir: DATA_DIR, legacyConfigPath: LEGACY_CONFIG }));
const auth = startup(() => new Auth({ signingKey: subkey(store.master, 'session-signing') }));
const hub = new Hub(store.data.settings, store.runtimeInstances());
const syncHub = () => hub.setInstances(store.runtimeInstances());

// ---------- helpers ----------
function send(req: IncomingMessage, res: ServerResponse, status: number, body: unknown, headers: OutgoingHttpHeaders = {}) {
  let buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const h: OutgoingHttpHeaders = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...headers };
  if (!h['Content-Type']) h['Content-Type'] = 'application/json; charset=utf-8';
  if (buf.length > 1024 && /\bgzip\b/.test(String(req.headers['accept-encoding'] || '')) && /json|text|javascript|svg/.test(String(h['Content-Type']))) {
    buf = zlib.gzipSync(buf, { level: 5 });
    h['Content-Encoding'] = 'gzip';
    h.Vary = 'Accept-Encoding';
  }
  h['Content-Length'] = buf.length;
  res.writeHead(status, h);
  res.end(req.method === 'HEAD' ? undefined : buf);
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(Object.assign(new Error('invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/manifest+json', '.png': 'image/png', '.ico': 'image/x-icon' };
/**
 * Static files. Pages (index.html, manifest.json) link their scripts, styles and icons with a version
 * stamp, `style.css?v=<package version>-<content hash>`, so a release or any changed file gets new URLs and
 * no browser, home-screen app or proxy can pair a new page with an old stylesheet. Stamped requests are cached
 * for a year (`immutable`); everything else is `no-cache` with an ETag, so revalidating costs a 304.
 */
const STAMPED = ['style.css', 'theme.js', 'app.js', 'icon.svg', 'manifest.json'];
const PAGES = new Set(['/index.html', '/manifest.json']);
/** Browser scripts compiled from public/*.ts into dist/public. */
const COMPILED = new Set(['/app.js', '/app.js.map', '/theme.js', '/theme.js.map']);
const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'";
const staticCache = new Map<string, { body: Buffer; type: string; etag: string; version: string }>();

function resolveStatic(p: string) {
  const dir = COMPILED.has(p) ? PUBLIC_DIR : STATIC_DIR;
  const file = path.normalize(path.join(dir, p));
  if (!file.startsWith(dir + path.sep) || path.extname(file) === '.ts') return null;
  return file;
}
const hashOf = (buf: Buffer) => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 10);

/** `?v=` value for an asset: package version plus a hash of its current content. */
function assetVersion(name: string): string {
  const file = resolveStatic('/' + name);
  try { return `${VERSION}-${hashOf(fs.readFileSync(file!))}`; } catch { return VERSION; }
}

/** Append `?v=…` to every href/src (HTML) or "src" (manifest) that names a stamped asset. */
function stampAssets(text: string): string {
  const versions = new Map(STAMPED.map((n) => [n, assetVersion(n)]));
  return text.replace(/((?:href|src)="|"src":\s*")(\.?\/?)([\w.-]+)"/g, (m, pre: string, dot: string, name: string) =>
    versions.has(name) ? `${pre}${dot}${name}?v=${versions.get(name)}"` : m);
}

function loadStatic(p: string) {
  const cached = staticCache.get(p);
  if (cached) return cached;
  const file = resolveStatic(p);
  if (!file) return null;
  let raw: Buffer;
  try { raw = fs.readFileSync(file); } catch { return null; }
  const body = PAGES.has(p) ? Buffer.from(stampAssets(raw.toString('utf8'))) : raw;
  const entry = {
    body, type: MIME[path.extname(file)] || 'application/octet-stream', etag: `"${hashOf(body)}"`,
    version: `${VERSION}-${hashOf(raw)}`, // same value assetVersion() puts in the links
  };
  if (process.env.NODE_ENV === 'production') staticCache.set(p, entry); // in development, edits show up on reload
  return entry;
}

function serveStatic(req: IncomingMessage, res: ServerResponse, url: URL) {
  let p = decodeURIComponent(url.pathname);
  if (p === '/' || p === '') p = '/index.html';
  const entry = loadStatic(p);
  if (!entry) return send(req, res, 404, 'not found', { 'Content-Type': 'text/plain' });
  // Long-cache only a current stamp: an old page asking for ?v=<old> gets today's file, but not for a year.
  const stamped = p !== '/index.html' && url.searchParams.get('v') === entry.version;
  const headers = {
    'Content-Type': entry.type,
    'Cache-Control': stamped ? 'public, max-age=31536000, immutable' : 'no-cache',
    ETag: entry.etag,
    'Content-Security-Policy': CSP,
  };
  if (req.headers['if-none-match'] === entry.etag) {
    res.writeHead(304, { ETag: entry.etag, 'Cache-Control': headers['Cache-Control'] });
    return res.end();
  }
  send(req, res, 200, entry.body, headers);
}

// ---------- routes ----------
const VALID_ACTIONS: Action[] = ['start', 'stop', 'recheck', 'reannounce', 'remove'];

async function api(req: IncomingMessage, res: ServerResponse, url: URL) {
  const route = `${req.method} ${url.pathname}`;

  // CSRF guard: browsers can't add custom headers cross-site without a CORS preflight, which we never allow.
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-hub'] !== '1') return send(req, res, 403, { error: 'missing X-Hub header' });

  if (route === 'GET /api/session') return send(req, res, 200, auth.sessionInfo(req), { 'Cache-Control': 'no-store' });

  if (route === 'POST /api/login') {
    if (auth.mode !== 'password') return send(req, res, 400, { error: `login is handled by ${auth.mode}` });
    const { password } = await readJson(req);
    const user = await auth.passwordLogin(req, password);
    return send(req, res, 200, { ok: true }, { 'Set-Cookie': auth.sessionCookie(user) });
  }

  if (route === 'POST /api/logout') {
    return send(req, res, 200, { ok: true, redirect: await auth.logoutUrl() }, { 'Set-Cookie': auth.clearSessionCookie() });
  }

  const user = auth.user(req);
  if (!user) return send(req, res, 401, { error: 'not authenticated', loginUrl: auth.mode === 'oidc' ? '/auth/login' : null });

  // ----- connections (admin only) -----
  if (url.pathname === '/api/connections' || url.pathname.startsWith('/api/connections/')) {
    if (!user.admin) return send(req, res, 403, { error: 'only admins can manage connections' });
    const id = decodeURIComponent(url.pathname.slice('/api/connections/'.length));
    if (route === 'GET /api/connections') return send(req, res, 200, { connections: store.list() });
    if (route === 'POST /api/connections') {
      const inst = store.create(await readJson(req));
      syncHub();
      console.log(`[connections] ${user.name} created "${inst.id}" (${inst.type} ${inst.url})`);
      return send(req, res, 201, store.publicInstance(inst));
    }
    if (route === 'POST /api/connections/test') {
      try {
        return send(req, res, 200, await hub.test(store.draft(await readJson(req))));
      } catch (e) {
        if (errorDetails(e).status) throw e;
        return send(req, res, 200, { ok: false, error: errorDetails(e).message });
      }
    }
    if (route === 'POST /api/connections/order') {
      const { ids } = await readJson(req);
      if (!Array.isArray(ids)) return send(req, res, 400, { error: 'ids must be an array' });
      store.reorder(ids.map(String));
      syncHub();
      return send(req, res, 200, { connections: store.list() });
    }
    if (req.method === 'PUT' && id) {
      const inst = store.update(id, await readJson(req));
      syncHub();
      console.log(`[connections] ${user.name} updated "${id}"`);
      return send(req, res, 200, store.publicInstance(inst));
    }
    if (req.method === 'DELETE' && id) {
      store.remove(id);
      syncHub();
      console.log(`[connections] ${user.name} deleted "${id}"`);
      return send(req, res, 200, { ok: true });
    }
    return send(req, res, 404, { error: 'not found' });
  }

  if (route === 'GET /api/state') return send(req, res, 200, await hub.state(url.searchParams.get('since')), { 'Cache-Control': 'no-store' });

  if (route === 'POST /api/action') {
    const { action: rawAction, ids, deleteData } = await readJson(req);
    const action = VALID_ACTIONS.find((a) => a === rawAction);
    if (!action) return send(req, res, 400, { error: 'unknown action' });
    if (!Array.isArray(ids) || !ids.length) return send(req, res, 400, { error: 'no torrents selected' });
    if (!ids.every((id): id is string => typeof id === 'string')) return send(req, res, 400, { error: 'ids must contain strings' });
    return send(req, res, 200, { results: await hub.action(action, ids, { deleteData: !!deleteData }) });
  }

  if (route === 'GET /api/meta') {
    return send(req, res, 200, await hub.meta(url.searchParams.get('instance'), url.searchParams.has('fresh')));
  }

  if (route === 'POST /api/add') {
    const body = await readJson(req);
    const items: AddItem[] = [];
    if (body.magnets !== undefined && !Array.isArray(body.magnets)) return send(req, res, 400, { error: 'magnets must be an array' });
    if (body.files !== undefined && !Array.isArray(body.files)) return send(req, res, 400, { error: 'files must be an array' });
    for (const m of Array.isArray(body.magnets) ? body.magnets : []) {
      const s = String(m).trim();
      if (/^(magnet:\?|https?:\/\/)/i.test(s)) items.push({ magnet: s });
      else if (/^[a-f0-9]{40}$/i.test(s) || /^[a-z2-7]{32}$/i.test(s)) items.push({ magnet: `magnet:?xt=urn:btih:${s}` });
    }
    for (const f of Array.isArray(body.files) ? body.files : []) {
      if (f && typeof f.data === 'string' && f.data.length) items.push({ file: { name: String(f.name || 'file.torrent'), data: f.data } });
    }
    if (!items.length) return send(req, res, 400, { error: 'nothing to add' });
    const str = (v: unknown) => (v == null ? '' : String(v).trim());
    const targets: AddTarget[] = (Array.isArray(body.targets) ? body.targets : [])
      .map((t) => (typeof t === 'string' ? { id: t } : { id: str(t && t.id), savePath: str(t && t.savePath), category: str(t && t.category) }))
      .map((t) => ({ ...t, savePath: t.savePath || str(body.savePath), category: t.category || str(body.category) })); // top-level values act as defaults
    if (!targets.length) return send(req, res, 400, { error: 'pick at least one target instance' });
    const tags = (Array.isArray(body.tags) ? body.tags : str(body.tags).split(',')).map(str).filter(Boolean);
    const shared = { tags, paused: !!body.paused, sequential: !!body.sequential, skipCheck: !!body.skipCheck, firstLast: !!body.firstLast };
    return send(req, res, 200, { results: await hub.add(targets, items, shared) });
  }

  return send(req, res, 404, { error: 'not found' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  try {
    if (url.pathname === '/healthz') return send(req, res, 200, { ok: true, version: VERSION });
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (url.pathname === '/auth/login' && auth.mode === 'oidc') {
      const [location, cookie] = await auth.oidcStart(url.searchParams.get('return'));
      res.writeHead(302, { Location: location, 'Set-Cookie': cookie, 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (url.pathname === '/auth/callback' && auth.mode === 'oidc') {
      try {
        const { user, returnTo } = await auth.oidcCallback(req, url);
        console.log(`[auth] ${user.name} signed in${user.admin ? ' (admin)' : ''}`);
        res.writeHead(302, { Location: returnTo, 'Set-Cookie': [auth.sessionCookie(user), auth.cookie('th_oidc', '', 0, '/auth')], 'Cache-Control': 'no-store' });
        return res.end();
      } catch (e) {
        console.warn(`[auth] OIDC callback failed: ${errorDetails(e).message}`);
        const msg = errorDetails(e).message.replace(/[<>&"]/g, '');
        return send(req, res, 401, `<!doctype html><meta charset="utf-8"><title>Sign-in failed</title><body style="font-family:system-ui;padding:2em"><h1>Sign-in failed</h1><p>${msg}</p><p><a href="/auth/login">Try again</a></p>`, { 'Content-Type': 'text/html; charset=utf-8' });
      }
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(req, res, 405, { error: 'method not allowed' });
    return serveStatic(req, res, url);
  } catch (e) {
    const error = errorDetails(e);
    if (!error.status || error.status >= 500) console.error(`[${req.method} ${url.pathname}]`, e);
    if (!res.headersSent) send(req, res, error.status || 500, { error: error.message || 'internal error' });
  }
});

server.listen(PORT, () => {
  console.log(`itsybitsy ${VERSION} listening on :${PORT} – auth: ${auth.mode}${auth.adminGroup ? ` (admins: ${auth.adminGroup})` : ''}, data: ${store.file}, ${hub.instances.length} connection(s)`);
  if (auth.mode === 'none') console.warn('WARNING: AUTH_MODE is none – the UI is open to anyone who can reach it.');
});

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
