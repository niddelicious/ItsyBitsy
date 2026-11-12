/**
 * Authentication modes (AUTH_MODE):
 *   oidc     – sign in with an OpenID Connect provider such as Authentik (authorization code + PKCE)
 *   proxy    – trust a username header set by a forward-auth proxy (Authentik outpost), only from TRUSTED_PROXIES
 *   password – single shared APP_PASSWORD
 *   none     – no login (only behind something else that protects it)
 * ADMIN_GROUP (oidc/proxy): members may manage connections; everyone else can only use torrents.
 */
import crypto from 'node:crypto';
import net from 'node:net';
import type { IncomingHttpHeaders } from 'node:http';
import { readSecretEnv } from './store';
import type { SessionInfo, User } from './types';

const b64u = (b: string | Uint8Array) => Buffer.from(b).toString('base64url');

export interface AuthRequest {
  headers: IncomingHttpHeaders;
  socket: { remoteAddress?: string };
}
interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  publicUrl: string;
  scopes: string;
  userClaim: string;
  groupsClaim: string;
  redirectUri: string;
}
interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  end_session_endpoint?: string;
}
interface IdClaims {
  iss: string;
  aud: string | string[];
  exp: number;
  nonce: string;
  sub: string;
  preferred_username?: string;
  email?: string;
  [claim: string]: unknown;
}
interface SessionToken { u: string; a: boolean; exp: number }
interface OidcState { state: string; nonce: string; verifier: string; ret: string; exp: number }

export class Auth {
  env: NodeJS.ProcessEnv;
  log: Console;
  key: Buffer;
  password: string;
  mode: string;
  adminGroup: string;
  secureCookie: boolean;
  sessionMs: number;
  failures: Map<string, { count: number; until: number; windowStart: number }>;
  oidc: OidcConfig;
  trusted?: net.BlockList;
  userHeader = 'x-authentik-username';
  groupsHeader = 'x-authentik-groups';
  proxyLogout = '/outpost.goauthentik.io/sign_out';
  disc?: { at: number; doc: Discovery };
  jwks?: { at: number; keys: (crypto.JsonWebKey & { kid?: string })[] };

  constructor({ env = process.env, signingKey, log = console }: {
    env?: NodeJS.ProcessEnv; signingKey: Buffer; log?: Console;
  }) {
    this.env = env;
    this.log = log;
    this.key = signingKey;
    this.password = readSecretEnv('APP_PASSWORD', env);
    this.mode = (env.AUTH_MODE || (this.password ? 'password' : 'none')).toLowerCase();
    this.adminGroup = env.ADMIN_GROUP || '';
    this.secureCookie = /^(1|true|yes)$/i.test(env.COOKIE_SECURE || '') || /^https:/i.test(env.PUBLIC_URL || '');
    this.sessionMs = Number(env.SESSION_DAYS || 7) * 864e5;
    this.failures = new Map(); // ip -> { count, until }

    if (!['oidc', 'proxy', 'password', 'none'].includes(this.mode)) throw new Error(`AUTH_MODE must be oidc, proxy, password or none (got "${this.mode}")`);
    if (this.mode === 'password' && !this.password) throw new Error('AUTH_MODE=password needs APP_PASSWORD');
    this.oidc = {
        issuer: (env.OIDC_ISSUER || '').trim(),
        clientId: env.OIDC_CLIENT_ID || '',
        clientSecret: readSecretEnv('OIDC_CLIENT_SECRET', env),
        publicUrl: (env.PUBLIC_URL || '').replace(/\/+$/, ''),
        scopes: env.OIDC_SCOPES || 'openid profile email',
        userClaim: env.OIDC_USER_CLAIM || 'preferred_username',
        groupsClaim: env.OIDC_GROUPS_CLAIM || 'groups',
        redirectUri: `${(env.PUBLIC_URL || '').replace(/\/+$/, '')}/auth/callback`,
      };
    if (this.mode === 'oidc') {
      for (const [k, v] of [['OIDC_ISSUER', this.oidc.issuer], ['OIDC_CLIENT_ID', this.oidc.clientId], ['PUBLIC_URL', this.oidc.publicUrl]]) {
        if (!v) throw new Error(`AUTH_MODE=oidc needs ${k}`);
      }
    }
    // TRUSTED_PROXIES: required for proxy mode; in other modes it lets login rate-limiting see the real client IP.
    const list = (env.TRUSTED_PROXIES || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (list.length) {
      this.trusted = new net.BlockList();
      for (const entry of list) {
        const [ip, bits] = entry.split('/');
        const type = net.isIPv6(ip) ? 'ipv6' : 'ipv4';
        if (bits) this.trusted.addSubnet(ip, Number(bits), type); else this.trusted.addAddress(ip, type);
      }
    }
    if (this.mode === 'proxy') {
      if (!this.trusted) throw new Error('AUTH_MODE=proxy needs TRUSTED_PROXIES (IPs or CIDRs of your reverse proxy)');
      this.userHeader = (env.PROXY_USER_HEADER || 'x-authentik-username').toLowerCase();
      this.groupsHeader = (env.PROXY_GROUPS_HEADER || 'x-authentik-groups').toLowerCase();
      this.proxyLogout = env.PROXY_LOGOUT_URL || '/outpost.goauthentik.io/sign_out';
    }
  }

  // ---------- signed values (session + OIDC state cookies) ----------
  sign(obj: object) {
    const body = b64u(JSON.stringify(obj));
    return `${body}.${crypto.createHmac('sha256', this.key).update(body).digest('base64url')}`;
  }

  unsign<T extends { exp: number }>(token: string | null): T | null {
    if (!token || typeof token !== 'string') return null;
    const [body, sig] = token.split('.');
    if (!body || !sig) return null;
    const expected = crypto.createHmac('sha256', this.key).update(body).digest('base64url');
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    try {
      const obj = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as T;
      return obj.exp && obj.exp < Date.now() ? null : obj;
    } catch { return null; }
  }

  cookie(name: string, value: string, maxAgeSec: number, pathAttr = '/') {
    return `${name}=${value}; Path=${pathAttr}; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${this.secureCookie ? '; Secure' : ''}`;
  }

  sessionCookie(user: User) {
    const token = this.sign({ u: user.name, a: !!user.admin, exp: Date.now() + this.sessionMs });
    return this.cookie('th_session', token, Math.floor(this.sessionMs / 1000));
  }

  clearSessionCookie() { return this.cookie('th_session', '', 0); }

  static getCookie(req: AuthRequest, name: string) {
    const m = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(req.headers.cookie || '');
    return m ? m[1] : null;
  }

  isAdmin(groups: string[]) { return !this.adminGroup || groups.includes(this.adminGroup); }

  // ---------- who is this request? ----------
  /** Returns { name, admin } or null. */
  user(req: AuthRequest): User | null {
    if (this.mode === 'none') return { name: 'anonymous', admin: true };
    if (this.mode === 'proxy') {
      if (!this.isTrusted(peerIp(req))) return null;
      const name = req.headers[this.userHeader];
      if (!name) return null;
      const groups = String(req.headers[this.groupsHeader] || '').split(/[|,]/).map((g) => g.trim()).filter(Boolean);
      return { name: String(name), admin: this.isAdmin(groups) };
    }
    const s = this.unsign<SessionToken>(Auth.getCookie(req, 'th_session'));
    return s ? { name: s.u, admin: !!s.a } : null;
  }

  sessionInfo(req: AuthRequest): SessionInfo {
    const user = this.user(req);
    return {
      mode: this.mode,
      authenticated: !!user,
      user: user && user.name,
      admin: !!(user && user.admin),
      loginUrl: this.mode === 'oidc' ? '/auth/login' : null,
      canLogout: this.mode !== 'none',
    };
  }

  // ---------- password mode ----------
  async passwordLogin(req: AuthRequest, password: unknown) {
    const ip = this.clientIp(req);
    const f = this.failures.get(ip);
    if (f && f.until > Date.now()) {
      throw Object.assign(new Error(`too many attempts – try again in ${Math.ceil((f.until - Date.now()) / 60000)} min`), { status: 429 });
    }
    const a = crypto.createHash('sha256').update(String(password || '')).digest();
    const b = crypto.createHash('sha256').update(this.password).digest();
    if (crypto.timingSafeEqual(a, b)) {
      this.failures.delete(ip);
      return { name: 'admin', admin: true };
    }
    const rec = f && f.windowStart > Date.now() - 15 * 60000 ? f : { count: 0, windowStart: Date.now(), until: 0 };
    rec.count++;
    if (rec.count >= 5) rec.until = Date.now() + 15 * 60000; // 5 failures in 15 min -> 15 min lockout
    this.failures.set(ip, rec);
    if (this.failures.size > 10000) this.failures.clear();
    await new Promise((r) => setTimeout(r, 800));
    throw Object.assign(new Error('wrong password'), { status: 401 });
  }

  // ---------- OIDC ----------
  async discovery(): Promise<Discovery> {
    if (this.disc && Date.now() - this.disc.at < 3600e3) return this.disc.doc;
    const base = this.oidc.issuer.endsWith('/') ? this.oidc.issuer : `${this.oidc.issuer}/`;
    const res = await fetch(`${base}.well-known/openid-configuration`);
    if (!res.ok) throw new Error(`OIDC discovery failed: HTTP ${res.status}`);
    const doc = await res.json() as Discovery;
    this.disc = { at: Date.now(), doc };
    return doc;
  }

  async jwk(kid?: string, refresh = false): Promise<crypto.KeyObject> {
    const doc = await this.discovery();
    if (refresh || !this.jwks || Date.now() - this.jwks.at > 3600e3) {
      const res = await fetch(doc.jwks_uri);
      if (!res.ok) throw new Error(`fetching JWKS failed: HTTP ${res.status}`);
      const body = await res.json() as { keys?: (crypto.JsonWebKey & { kid?: string })[] };
      this.jwks = { at: Date.now(), keys: body.keys || [] };
    }
    const key = this.jwks!.keys.find((k) => !kid || k.kid === kid);
    if (!key && !refresh) return this.jwk(kid, true);
    if (!key) throw new Error('signing key not found in JWKS');
    return crypto.createPublicKey({ key, format: 'jwk' });
  }

  async verifyIdToken(idToken: string, nonce: string) {
    const [h, p, s] = String(idToken).split('.');
    if (!h || !p || !s) throw new Error('malformed id_token');
    const header = JSON.parse(Buffer.from(h, 'base64url').toString()) as { alg: string; kid?: string };
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString()) as IdClaims;
    const data = Buffer.from(`${h}.${p}`);
    const sig = Buffer.from(s, 'base64url');
    const alg = header.alg;
    let ok = false;
    if (/^HS(256|384|512)$/.test(alg)) {
      // Authentik uses HS256 with the client secret when the provider has no signing key.
      if (!this.oidc.clientSecret) throw new Error('id_token is HMAC-signed but OIDC_CLIENT_SECRET is not set');
      const mac = crypto.createHmac(`sha${alg.slice(2)}`, this.oidc.clientSecret).update(data).digest();
      ok = mac.length === sig.length && crypto.timingSafeEqual(mac, sig);
    } else if (/^(RS|PS|ES)(256|384|512)$/.test(alg)) {
      const key = await this.jwk(header.kid);
      const hash = `sha${alg.slice(2)}`;
      const opts: crypto.VerifyKeyObjectInput = { key };
      if (alg.startsWith('ES')) opts.dsaEncoding = 'ieee-p1363';
      if (alg.startsWith('PS')) { opts.padding = crypto.constants.RSA_PKCS1_PSS_PADDING; opts.saltLength = crypto.constants.RSA_PSS_SALTLEN_DIGEST; }
      ok = crypto.verify(hash, data, opts, sig);
    } else {
      throw new Error(`unsupported id_token algorithm ${alg}`);
    }
    if (!ok) throw new Error('id_token signature invalid');
    const doc = await this.discovery();
    const now = Date.now() / 1000;
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== doc.issuer) throw new Error('id_token issuer mismatch');
    if (!aud.includes(this.oidc.clientId)) throw new Error('id_token audience mismatch');
    if (!claims.exp || claims.exp < now - 60) throw new Error('id_token expired');
    if (claims.nonce !== nonce) throw new Error('id_token nonce mismatch');
    return claims;
  }

  /** Returns [redirectUrl, setCookie] to start the login. */
  async oidcStart(returnTo?: string | null): Promise<[string, string]> {
    const doc = await this.discovery();
    const state = b64u(crypto.randomBytes(16));
    const nonce = b64u(crypto.randomBytes(16));
    const verifier = b64u(crypto.randomBytes(32));
    const challenge = b64u(crypto.createHash('sha256').update(verifier).digest());
    const ret = typeof returnTo === 'string' && /^\/(?!\/)/.test(returnTo) ? returnTo : '/';
    const cookie = this.cookie('th_oidc', this.sign({ state, nonce, verifier, ret, exp: Date.now() + 10 * 60000 }), 600, '/auth');
    const url = new URL(doc.authorization_endpoint);
    Object.entries({
      response_type: 'code', client_id: this.oidc.clientId, redirect_uri: this.oidc.redirectUri, scope: this.oidc.scopes,
      state, nonce, code_challenge: challenge, code_challenge_method: 'S256',
    }).forEach(([k, v]) => url.searchParams.set(k, v));
    return [url.toString(), cookie];
  }

  /** Handles /auth/callback. Returns { user, returnTo }. */
  async oidcCallback(req: AuthRequest, url: URL) {
    const st = this.unsign<OidcState>(Auth.getCookie(req, 'th_oidc'));
    if (url.searchParams.get('error')) throw new Error(`login failed: ${url.searchParams.get('error_description') || url.searchParams.get('error')}`);
    if (!st || st.state !== url.searchParams.get('state')) throw new Error('login state mismatch or expired – please try again');
    const doc = await this.discovery();
    const body = new URLSearchParams({
      grant_type: 'authorization_code', code: url.searchParams.get('code') || '', redirect_uri: this.oidc.redirectUri,
      client_id: this.oidc.clientId, code_verifier: st.verifier,
    });
    if (this.oidc.clientSecret) body.set('client_secret', this.oidc.clientSecret);
    const res = await fetch(doc.token_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body });
    const tok = await res.json().catch(() => ({})) as { id_token?: string; error_description?: string; error?: string };
    if (!res.ok || !tok.id_token) throw new Error(`token exchange failed: ${tok.error_description || tok.error || `HTTP ${res.status}`}`);
    const claims = await this.verifyIdToken(tok.id_token, st.nonce);
    const groupClaim = claims[this.oidc.groupsClaim];
    const groups = (Array.isArray(groupClaim) ? groupClaim : groupClaim ? [groupClaim] : []).map(String);
    const name = claims[this.oidc.userClaim] || claims.preferred_username || claims.email || claims.sub;
    return { user: { name: String(name), admin: this.isAdmin(groups) }, returnTo: st.ret };
  }

  isTrusted(ip: string) {
    if (!this.trusted || !ip) return false;
    return this.trusted.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4');
  }

  /** Real client IP: the peer, or the last untrusted X-Forwarded-For hop when the peer is a trusted proxy. */
  clientIp(req: AuthRequest) {
    let ip = peerIp(req);
    if (!this.isTrusted(ip)) return ip;
    const hops = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
    while (hops.length && this.isTrusted(ip)) ip = hops.pop()!.replace(/^::ffff:/, '');
    return ip;
  }

  async logoutUrl() {
    if (this.mode === 'proxy') return this.proxyLogout;
    if (this.mode === 'oidc') {
      try { return (await this.discovery()).end_session_endpoint || null; } catch { return null; }
    }
    return null;
  }
}

function peerIp(req: AuthRequest) {
  const ip = req.socket.remoteAddress || '';
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}
