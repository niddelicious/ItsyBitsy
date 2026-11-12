import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import crypto from 'crypto';
import { Auth, type AuthRequest } from '../src/auth';

const KEY = crypto.randomBytes(32);
const b64u = (x: string | Uint8Array) => Buffer.from(x).toString('base64url');
const fakeReq = (headers: AuthRequest['headers'] = {}, ip = '10.0.0.5'): AuthRequest => ({ headers, socket: { remoteAddress: ip } });

interface Code {
  challenge: string | null;
  nonce: string | null;
  user: string;
  groups: string[];
  override: Record<string, unknown>;
}
interface Provider { srv: http.Server; base: string; codes: Map<string, Code> }

/** Minimal OpenID provider shaped like Authentik. */
function idp({ alg = 'RS256' } = {}) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  const codes = new Map<string, Code>();
  let base: string;
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || '/', base);
    const json = (o: unknown, st = 200) => { res.writeHead(st, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname === '/application/o/hub/.well-known/openid-configuration') {
      return json({ issuer: `${base}/application/o/hub/`, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, jwks_uri: `${base}/jwks`, end_session_endpoint: `${base}/end` });
    }
    if (u.pathname === '/jwks') return json({ keys: [jwk] });
    if (u.pathname === '/token') {
      let b = '';
      req.on('data', (d) => { b += d; });
      req.on('end', () => {
        const f = new URLSearchParams(b);
        const c = codes.get(f.get('code') || '');
        if (!c) return json({ error: 'invalid_grant' }, 400);
        const challenge = b64u(crypto.createHash('sha256').update(f.get('code_verifier') || '').digest());
        if (challenge !== c.challenge) return json({ error: 'invalid_grant', error_description: 'PKCE mismatch' }, 400);
        if (f.get('client_secret') !== 'shh') return json({ error: 'invalid_client' }, 401);
        const header = { alg, kid: 'k1', typ: 'JWT' };
        const claims = { iss: `${base}/application/o/hub/`, aud: 'hub-client', sub: 'u1', preferred_username: c.user, groups: c.groups, nonce: c.nonce, exp: Math.floor(Date.now() / 1000) + 300, ...c.override };
        const data = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(claims))}`;
        const sig = alg === 'HS256' ? crypto.createHmac('sha256', 'shh').update(data).digest() : crypto.sign('sha256', Buffer.from(data), privateKey);
        json({ id_token: `${data}.${b64u(sig)}`, access_token: 'x', token_type: 'Bearer' });
      });
      return;
    }
    res.writeHead(404); res.end();
  });
  return new Promise<Provider>((r) => srv.listen(0, '127.0.0.1', () => {
    const address = srv.address();
    assert.ok(address && typeof address !== 'string');
    base = `http://127.0.0.1:${address.port}`;
    r({ srv, base, codes });
  }));
}

async function loginFlow(auth: Auth, p: Provider, { user = 'nidde', groups = [], override = {}, tamperState = false }: {
  user?: string; groups?: string[]; override?: Record<string, unknown>; tamperState?: boolean;
} = {}) {
  const [location, setCookie] = await auth.oidcStart('/#tab=tr1');
  const u = new URL(location);
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('redirect_uri'), 'https://torrents.example.com/auth/callback');
  const code = crypto.randomBytes(8).toString('hex');
  p.codes.set(code, { challenge: u.searchParams.get('code_challenge'), nonce: u.searchParams.get('nonce'), user, groups, override });
  const cookie = setCookie.split(';')[0];
  const state = tamperState ? 'evil' : u.searchParams.get('state');
  return auth.oidcCallback(fakeReq({ cookie }), new URL(`https://torrents.example.com/auth/callback?code=${code}&state=${state}`));
}

const oidcEnv = (base: string, extra: NodeJS.ProcessEnv = {}) => ({
  AUTH_MODE: 'oidc', OIDC_ISSUER: `${base}/application/o/hub/`, OIDC_CLIENT_ID: 'hub-client', OIDC_CLIENT_SECRET: 'shh',
  PUBLIC_URL: 'https://torrents.example.com', ADMIN_GROUP: 'torrent-admins', ...extra,
});

test('OIDC: full login with PKCE, RS256, admin group', async () => {
  const p = await idp();
  try {
    const auth = new Auth({ env: oidcEnv(p.base), signingKey: KEY });
    const admin = await loginFlow(auth, p, { groups: ['torrent-admins', 'users'] });
    assert.deepEqual(admin.user, { name: 'nidde', admin: true });
    assert.equal(admin.returnTo, '/#tab=tr1');
    const plain = await loginFlow(auth, p, { user: 'guest', groups: ['users'] });
    assert.equal(plain.user.admin, false);

    // session cookie round-trip
    const cookie = auth.sessionCookie(admin.user).split(';')[0];
    assert.match(auth.sessionCookie(admin.user), /Secure/); // https PUBLIC_URL -> Secure cookies
    assert.deepEqual(auth.user(fakeReq({ cookie })), { name: 'nidde', admin: true });
    assert.equal(auth.user(fakeReq({ cookie: cookie.slice(0, -2) + 'xx' })), null, 'tampered session rejected');
    assert.equal(await auth.logoutUrl(), `${p.base}/end`);
  } finally { p.srv.close(); }
});

test('OIDC: rejects bad state, wrong audience, expired token, bad nonce', async () => {
  const p = await idp();
  try {
    const auth = new Auth({ env: oidcEnv(p.base), signingKey: KEY });
    await assert.rejects(loginFlow(auth, p, { tamperState: true }), /state mismatch/);
    await assert.rejects(loginFlow(auth, p, { override: { aud: 'someone-else' } }), /audience/);
    await assert.rejects(loginFlow(auth, p, { override: { exp: 1000 } }), /expired/);
    await assert.rejects(loginFlow(auth, p, { override: { nonce: 'x' } }), /nonce/);
    await assert.rejects(loginFlow(auth, p, { override: { iss: 'https://evil/' } }), /issuer/);
  } finally { p.srv.close(); }
});

test('OIDC: HS256 tokens (Authentik provider without signing key)', async () => {
  const p = await idp({ alg: 'HS256' });
  try {
    const auth = new Auth({ env: oidcEnv(p.base, { ADMIN_GROUP: '' }), signingKey: KEY });
    const r = await loginFlow(auth, p);
    assert.deepEqual(r.user, { name: 'nidde', admin: true }); // no ADMIN_GROUP -> everyone is admin
  } finally { p.srv.close(); }
});

test('proxy mode: headers only trusted from TRUSTED_PROXIES', () => {
  const auth = new Auth({ env: { AUTH_MODE: 'proxy', TRUSTED_PROXIES: '172.18.0.0/16', ADMIN_GROUP: 'torrent-admins' }, signingKey: KEY });
  const h = { 'x-authentik-username': 'nidde', 'x-authentik-groups': 'users|torrent-admins' };
  assert.deepEqual(auth.user(fakeReq(h, '172.18.0.3')), { name: 'nidde', admin: true });
  assert.deepEqual(auth.user(fakeReq({ ...h, 'x-authentik-groups': 'users' }, '::ffff:172.18.0.3')), { name: 'nidde', admin: false });
  assert.equal(auth.user(fakeReq(h, '192.168.1.50')), null, 'spoofed header from untrusted IP');
  assert.equal(auth.user(fakeReq({}, '172.18.0.3')), null, 'trusted proxy but no user');
  assert.throws(() => new Auth({ env: { AUTH_MODE: 'proxy' }, signingKey: KEY }), /TRUSTED_PROXIES/);
});

test('password mode: lockout after 5 failures per client IP', async () => {
  const auth = new Auth({ env: { APP_PASSWORD: 'right', TRUSTED_PROXIES: '10.0.0.1' }, signingKey: KEY });
  assert.equal(auth.mode, 'password');
  const fromA = fakeReq({ 'x-forwarded-for': '203.0.113.7' }, '10.0.0.1'); // via trusted proxy
  for (let i = 0; i < 5; i++) await assert.rejects(auth.passwordLogin(fromA, 'wrong'), /wrong password/);
  await assert.rejects(auth.passwordLogin(fromA, 'right'), /too many attempts/);
  // a different client behind the same proxy is not locked out
  const fromB = fakeReq({ 'x-forwarded-for': '203.0.113.8' }, '10.0.0.1');
  assert.deepEqual(await auth.passwordLogin(fromB, 'right'), { name: 'admin', admin: true });
});
