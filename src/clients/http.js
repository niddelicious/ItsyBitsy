'use strict';

/** fetch with a hard timeout and a readable error message. */
async function request(url, opts = {}, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal, redirect: 'manual' });
  } catch (err) {
    if (err.name === 'AbortError') throw new Error(`timeout after ${timeoutMs} ms`);
    const cause = err.cause && (err.cause.code || err.cause.message);
    throw new Error(cause ? `connection failed (${cause})` : err.message);
  } finally {
    clearTimeout(timer);
  }
}

function basicAuth(user, pass) {
  if (!user && !pass) return undefined;
  return 'Basic ' + Buffer.from(`${user || ''}:${pass || ''}`).toString('base64');
}

/** Extract "name=value" pairs from Set-Cookie headers. */
function cookiesFrom(res) {
  const list = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter(Boolean);
  return list.map((c) => c.split(';')[0].trim()).filter(Boolean);
}

module.exports = { request, basicAuth, cookiesFrom };
