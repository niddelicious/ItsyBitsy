import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SERVER = path.join(__dirname, '..', 'src', 'server.js');

function start(env: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-cfg-'));
  const base: NodeJS.ProcessEnv = { ...process.env, DATA_DIR: path.join(dir, 'data'), CONFIG_PATH: path.join(dir, 'none.json'), PORT: '0', AUTH_MODE: 'none' };
  delete base.HUB_SECRET_KEY;
  delete base.HUB_SECRET_KEY_FILE;
  const r = spawnSync(process.execPath, [SERVER], { env: { ...base, ...env }, encoding: 'utf8', timeout: 10000 });
  fs.rmSync(dir, { recursive: true, force: true });
  return r;
}

test('refuses to start without HUB_SECRET_KEY', () => {
  const r = start({});
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Configuration error: HUB_SECRET_KEY is not set/);
  assert.match(r.stderr, /openssl rand -base64 32/);
});

test('refuses a short HUB_SECRET_KEY', () => {
  const r = start({ HUB_SECRET_KEY: 'too-short' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /too short \(9 characters, need at least 32\)/);
});

test('reports an unreadable HUB_SECRET_KEY_FILE', () => {
  const r = start({ HUB_SECRET_KEY_FILE: '/nonexistent/key' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /HUB_SECRET_KEY_FILE points to \/nonexistent\/key, which cannot be read \(ENOENT\)/);
});

test('reports missing auth settings without a stack trace', () => {
  const r = start({ HUB_SECRET_KEY: 'x'.repeat(32), AUTH_MODE: 'password' });
  assert.equal(r.status, 1);
  assert.equal(r.stderr.trim(), 'Configuration error: AUTH_MODE=password needs APP_PASSWORD');
});
