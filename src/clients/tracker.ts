/**
 * Short tracker name from an announce URL or host, the way Deluge's `tracker_host` does it:
 * "udp://tracker.opentrackr.org:1337/announce" -> "opentrackr.org", "tracker.example.co.uk" -> "example.co.uk".
 * IP addresses are kept as they are.
 */
export function trackerHost(value: string | null | undefined): string {
  const raw = String(value || '').trim();
  if (!raw) return '';
  let host = raw;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try { host = new URL(raw).hostname; } catch { return ''; }
  } else {
    host = raw.split('/')[0].replace(/:\d+$/, '');
  }
  host = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return '';
  if (/^\d+(\.\d+){3}$/.test(host) || host.includes(':')) return host; // IPv4 / IPv6
  const parts = host.split('.');
  if (parts.length <= 2) return host;
  const secondLevel = ['co', 'com', 'net', 'org', 'ac', 'gov', 'edu'];
  const keep = secondLevel.includes(parts[parts.length - 2]) && parts[parts.length - 1].length === 2 ? 3 : 2;
  return parts.slice(-keep).join('.');
}
