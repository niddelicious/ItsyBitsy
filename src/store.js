'use strict';
/**
 * Persistent storage for connections and settings: one JSON file (default /data/hub.json).
 * Client passwords are encrypted with AES-256-GCM using a key derived from HUB_SECRET_KEY.
 * Writes are atomic (temp file + rename) and the file is created with mode 0600.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TYPES = ['transmission', 'qbittorrent', 'deluge'];
const AAD = Buffer.from('torrent-hub/v1');

/** Read NAME, or the file named by NAME_FILE (Docker secrets). */
function readSecretEnv(name, env = process.env) {
  if (env[`${name}_FILE`]) return fs.readFileSync(env[`${name}_FILE`], 'utf8').trim();
  return env[name] || '';
}

/** Master key from HUB_SECRET_KEY(_FILE), or a generated key file next to the data. */
function loadMasterKey(dataDir) {
  const fromEnv = readSecretEnv('HUB_SECRET_KEY');
  if (fromEnv) return { key: crypto.createHash('sha256').update(fromEnv).digest(), source: 'env' };
  const keyFile = path.join(dataDir, 'secret.key');
  if (!fs.existsSync(keyFile)) {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('base64'), { mode: 0o600 });
  }
  const raw = Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'base64');
  return { key: crypto.createHash('sha256').update(raw).digest(), source: 'file' };
}

/** Derive purpose-specific subkeys (password encryption, session signing, …). */
function subkey(master, purpose) {
  return Buffer.from(crypto.hkdfSync('sha256', master, Buffer.alloc(0), Buffer.from(purpose), 32));
}

function expandEnv(value) {
  if (typeof value === 'string') return value.replace(/\$\{(\w+)\}/g, (_, k) => process.env[k] ?? '');
  if (Array.isArray(value)) return value.map(expandEnv);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandEnv(v)]));
  return value;
}

const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

class Store {
  constructor({ dataDir, legacyConfigPath, log = console }) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'hub.json');
    this.log = log;
    const mk = loadMasterKey(dataDir);
    this.keySource = mk.source;
    this.master = mk.key;
    this.encKey = subkey(mk.key, 'connection-passwords');
    this.data = { version: 1, settings: {}, instances: [] };

    if (fs.existsSync(this.file)) {
      this.data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.data.instances = this.data.instances || [];
      this.data.settings = this.data.settings || {};
    } else if (legacyConfigPath && fs.existsSync(legacyConfigPath)) {
      this.importLegacy(legacyConfigPath);
    } else {
      this.save();
    }
  }

  // ---------- crypto ----------
  encrypt(plain) {
    if (!plain) return null;
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', this.encKey, iv);
    c.setAAD(AAD);
    const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
    return `enc:v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${ct.toString('base64')}`;
  }

  decrypt(blob) {
    if (!blob) return '';
    const [, , iv, tag, ct] = String(blob).split(':');
    const d = crypto.createDecipheriv('aes-256-gcm', this.encKey, Buffer.from(iv, 'base64'));
    d.setAAD(AAD);
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
  }

  // ---------- persistence ----------
  save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  importLegacy(file) {
    const raw = expandEnv(JSON.parse(fs.readFileSync(file, 'utf8')));
    const { instances = [], ...settings } = raw;
    this.data.settings = settings;
    for (const inst of instances) this.data.instances.push(this.validate(inst, null));
    this.save();
    this.log.log(`Imported ${instances.length} connection(s) from ${file} into ${this.file}. config.json is no longer needed.`);
  }

  // ---------- validation ----------
  validate(input, existing) {
    const err = (m) => Object.assign(new Error(m), { status: 400 });
    const str = (v, max = 500) => (v == null ? '' : String(v).trim().slice(0, max));
    const out = existing ? { ...existing } : {};

    if (!existing) {
      out.type = str(input.type);
      if (!TYPES.includes(out.type)) throw err(`type must be one of ${TYPES.join(', ')}`);
      let id = slug(input.id || input.name) || out.type;
      const taken = new Set(this.data.instances.map((i) => i.id));
      for (let n = 2, base = id; taken.has(id); n++) id = `${base}-${n}`;
      out.id = id;
    }
    if (input.name !== undefined || !existing) {
      out.name = str(input.name, 60) || out.id;
    }
    if (input.url !== undefined || !existing) {
      out.url = str(input.url);
      let u;
      try { u = new URL(out.url); } catch { throw err('url must be a valid http(s) URL'); }
      if (!/^https?:$/.test(u.protocol)) throw err('url must start with http:// or https://');
    }
    if (input.username !== undefined) out.username = str(input.username, 200);
    // Password: undefined or "" on update = keep; null = clear; string = set.
    if (input.password === null) out.password = null;
    else if (typeof input.password === 'string' && (input.password !== '' || !existing)) out.password = this.encrypt(input.password);
    if (input.color !== undefined) {
      const c = str(input.color, 20);
      if (c && !/^#[0-9a-f]{3,8}$/i.test(c)) throw err('color must be a hex colour like #ff7eb6');
      out.color = c || undefined;
    }
    if (input.paths !== undefined) {
      const list = Array.isArray(input.paths) ? input.paths : String(input.paths || '').split(/\n|,/);
      out.paths = list.map((p) => str(p)).filter(Boolean).slice(0, 50);
    }
    for (const k of ['rpcPath', 'daemonHost']) if (input[k] !== undefined) out[k] = str(input[k], 200) || undefined;
    for (const k of ['timeoutMs', 'fullSyncMs']) {
      if (input[k] !== undefined && input[k] !== '' && input[k] !== null) {
        const n = Number(input[k]);
        if (!Number.isFinite(n) || n < 500 || n > 3600000) throw err(`${k} must be between 500 and 3600000`);
        out[k] = n;
      } else if (input[k] === '' || input[k] === null) delete out[k];
    }
    return out;
  }

  // ---------- CRUD ----------
  /** Connection configs with decrypted passwords, for building clients (server-side only). */
  runtimeInstances() {
    return this.data.instances.map((i) => this.runtime(i));
  }

  runtime(i) {
    let password = '';
    try { password = this.decrypt(i.password); } catch { this.log.error(`Cannot decrypt password for "${i.id}" – wrong HUB_SECRET_KEY?`); }
    return { ...i, password };
  }

  /** What the UI may see: never the password itself. */
  publicInstance(i) {
    const { password, ...rest } = i;
    return { ...rest, hasPassword: !!password };
  }

  list() { return this.data.instances.map((i) => this.publicInstance(i)); }

  get(id) { return this.data.instances.find((i) => i.id === id) || null; }

  create(input) {
    const inst = this.validate(input, null);
    this.data.instances.push(inst);
    this.save();
    return inst;
  }

  update(id, input) {
    const idx = this.data.instances.findIndex((i) => i.id === id);
    if (idx < 0) throw Object.assign(new Error('unknown connection'), { status: 404 });
    if (input.type && input.type !== this.data.instances[idx].type) throw Object.assign(new Error('type cannot be changed – create a new connection instead'), { status: 400 });
    const inst = this.validate(input, this.data.instances[idx]);
    this.data.instances[idx] = inst;
    this.save();
    return inst;
  }

  remove(id) {
    const before = this.data.instances.length;
    this.data.instances = this.data.instances.filter((i) => i.id !== id);
    if (this.data.instances.length === before) throw Object.assign(new Error('unknown connection'), { status: 404 });
    this.save();
  }

  reorder(ids) {
    const byId = new Map(this.data.instances.map((i) => [i.id, i]));
    const ordered = ids.map((id) => byId.get(id)).filter(Boolean);
    for (const i of this.data.instances) if (!ids.includes(i.id)) ordered.push(i);
    this.data.instances = ordered;
    this.save();
  }

  /** Merge a draft (from the edit form) with the stored connection, for "Test connection". */
  draft(input) {
    const existing = input.id ? this.get(input.id) : null;
    const { password: _p, ...probe } = input;
    const base = existing ? this.runtime(existing) : { id: 'test', type: input.type };
    const merged = { ...base, ...Object.fromEntries(Object.entries(probe).filter(([, v]) => v !== undefined && v !== '')) };
    if (typeof input.password === 'string' && input.password !== '') merged.password = input.password;
    if (!TYPES.includes(merged.type)) throw Object.assign(new Error('unknown type'), { status: 400 });
    try { new URL(merged.url); } catch { throw Object.assign(new Error('url must be a valid http(s) URL'), { status: 400 }); }
    return merged;
  }
}

module.exports = { Store, subkey, readSecretEnv, TYPES };
