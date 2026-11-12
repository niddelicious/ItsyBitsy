
/** fetch with a hard timeout and a readable error message. */
import { errorDetails } from '../errors';

export async function request(url: string, opts: RequestInit = {}, timeoutMs = 8000): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal, redirect: 'manual' });
  } catch (err) {
    const error = errorDetails(err);
    if (error.name === 'AbortError') throw new Error(`timeout after ${timeoutMs} ms`);
    const cause = error.cause;
    const detail = cause instanceof Error
      ? ('code' in cause ? cause.code : cause.message)
      : undefined;
    throw new Error(detail ? `connection failed (${detail})` : error.message);
  } finally {
    clearTimeout(timer);
  }
}

export function basicAuth(user?: string, pass?: string) {
  if (!user && !pass) return undefined;
  return 'Basic ' + Buffer.from(`${user || ''}:${pass || ''}`).toString('base64');
}

/** Extract "name=value" pairs from Set-Cookie headers. */
export function cookiesFrom(res: Response) {
  const list = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter((c): c is string => c !== null);
  return list.map((c) => c.split(';')[0].trim()).filter(Boolean);
}
