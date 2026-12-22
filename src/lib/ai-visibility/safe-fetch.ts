import 'server-only';
import { lookup } from 'dns/promises';
import { isIP } from 'net';

/**
 * SSRF-safe GET for user-supplied site URLs:
 *  - http/https only, default ports only (80/443)
 *  - every hostname resolved; private, loopback, link-local, CGNAT, multicast
 *    and reserved addresses (v4 and v6, incl. v4-mapped) rejected
 *  - redirects followed manually (max 3), each hop re-validated
 *  - response size and time limited
 * Residual risk: DNS rebinding between our lookup and fetch's own lookup.
 */

export class UnsafeUrlError extends Error {}

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
}

const V4_BLOCKS: Array<[string, number]> = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];

export function isPrivateIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const n = ipv4ToInt(ip);
    return V4_BLOCKS.some(([base, bits]) => {
      const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
      return (n & mask) === (ipv4ToInt(base) & mask);
    });
  }
  if (kind === 6) {
    const s = ip.toLowerCase();
    const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIp(mapped[1]);
    // URL normalises ::ffff:10.0.0.1 to its hex form, ::ffff:a00:1
    const hex = s.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hex) {
      const hi = parseInt(hex[1], 16);
      const lo = parseInt(hex[2], 16);
      return isPrivateIp([hi >> 8, hi & 255, lo >> 8, lo & 255].join('.'));
    }
    // Allow global unicast (2000::/3) only: this drops loopback, unique local,
    // link local, multicast, NAT64 and IPv4-compatible addresses.
    if (!/^[23][0-9a-f]{3}:/.test(s)) return true;
    // Documentation, Teredo and 6to4 (the last two can embed a private IPv4)
    return /^2001:0?db8:/.test(s) || /^2001:(0{1,4})?:/.test(s) || s.startsWith('2002:');
  }
  return true; // not an IP → treat as unsafe here
}

export type Resolver = (host: string) => Promise<Array<{ address: string }>>;

const defaultResolver: Resolver = (host) => lookup(host, { all: true, verbatim: true });

/** URL checks that need no DNS: scheme, credentials, port and local hostnames. */
export function parsePublicUrl(raw: string, opts: { anyPort?: boolean } = {}): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeUrlError('invalid url');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new UnsafeUrlError('protocol not allowed');
  if (url.username || url.password) throw new UnsafeUrlError('credentials in url not allowed');
  if (!opts.anyPort && url.port && url.port !== '80' && url.port !== '443') throw new UnsafeUrlError('port not allowed');

  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) {
    throw new UnsafeUrlError('host not allowed');
  }
  return url;
}

export async function assertPublicUrl(raw: string, resolve: Resolver = defaultResolver): Promise<URL> {
  const url = parsePublicUrl(raw);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addrs = isIP(host) ? [{ address: host }] : await resolve(host);
  if (addrs.length === 0 || addrs.some((a) => isPrivateIp(a.address))) {
    throw new UnsafeUrlError('address not allowed');
  }
  return url;
}

export async function safeFetchText(
  raw: string,
  opts: { timeoutMs?: number; maxBytes?: number; maxRedirects?: number; accept?: string } = {}
): Promise<{ url: string; status: number; text: string }> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const maxBytes = opts.maxBytes ?? 1_000_000;
  const maxRedirects = opts.maxRedirects ?? 3;
  const deadline = AbortSignal.timeout(timeoutMs);

  let current = raw;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const url = await assertPublicUrl(current);
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: deadline,
      headers: {
        'User-Agent': 'JetBlogBot/1.0 (+https://jetblog.app)',
        Accept: opts.accept ?? 'text/html,application/xhtml+xml',
      },
    });

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new UnsafeUrlError('redirect without location');
      current = new URL(loc, url).toString();
      continue;
    }

    const reader = res.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel();
          break;
        }
        chunks.push(value);
      }
    }
    const text = new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(chunks.map((c) => Buffer.from(c))));
    return { url: url.toString(), status: res.status, text };
  }
  throw new UnsafeUrlError('too many redirects');
}
