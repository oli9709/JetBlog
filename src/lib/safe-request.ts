import 'server-only';
import http from 'http';
import https from 'https';
import { lookup as dnsLookup } from 'dns';
import { isIP, type LookupFunction } from 'net';
import { isPrivateIp, parsePublicUrl, UnsafeUrlError } from '@/lib/ai-visibility/safe-fetch';

/**
 * SSRF-safe HTTP request for user-supplied URLs (webhooks, WordPress, Ghost,
 * platform detection, article images).
 *
 * The address check runs inside the socket's own DNS lookup, so the address
 * that was checked is the one connected to (no DNS rebinding window). Every
 * redirect hop goes through the same check, and Authorization is dropped when a
 * redirect leaves the origin. Any port is allowed, because self-hosted sites and
 * webhook receivers often use a non-default one.
 */

export interface SafeRequestOptions {
  method?: 'GET' | 'HEAD' | 'POST';
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  /** Total time for all hops, including reading the response. */
  timeoutMs: number;
  /** Default 3. With 0, a redirect is returned as the response. */
  maxRedirects?: number;
  /** A longer response is cut off here and marked `truncated`. Default 1 MB. */
  maxBytes?: number;
}

export interface SafeResponse {
  url: string;
  ok: boolean;
  status: number;
  statusText: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  text: string;
  truncated: boolean;
}

type Deps = { lookup?: typeof dnsLookup; isBlocked?: (ip: string) => boolean };

export function createSafeRequest({ lookup = dnsLookup, isBlocked = isPrivateIp }: Deps = {}) {
  const guardedLookup: LookupFunction = (hostname, options, callback) => {
    lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, []);
      if (addresses.length === 0 || addresses.some((a) => isBlocked(a.address))) {
        return callback(new UnsafeUrlError('address not allowed'), []);
      }
      if (options.all) return callback(null, addresses);
      // Single-address form, used when autoSelectFamily is off
      (callback as unknown as (e: null, address: string, family: number) => void)(null, addresses[0].address, addresses[0].family);
    });
  };

  function once(url: URL, opts: SafeRequestOptions, signal: AbortSignal): Promise<SafeResponse> {
    const maxBytes = opts.maxBytes ?? 1_000_000;
    // Sockets never call lookup for an IP literal, so check it here.
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(host) && isBlocked(host)) return Promise.reject(new UnsafeUrlError('address not allowed'));

    return new Promise((resolve, reject) => {
      // fetch-style reason: a timeout surfaces as TimeoutError
      const fail = (err: Error) => reject(signal.aborted ? signal.reason : err);
      const client = url.protocol === 'https:' ? https : http;
      const req = client.request(
        url,
        {
          method: opts.method ?? 'GET',
          headers: {
            'User-Agent': 'JetBlogBot/1.0 (+https://jetblog.app)',
            Accept: '*/*',
            ...opts.headers,
            ...(opts.body !== undefined ? { 'Content-Length': String(Buffer.byteLength(opts.body)) } : {}),
          },
          lookup: guardedLookup,
          // A pooled socket would skip the lookup
          agent: false,
          signal,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          const done = (truncated: boolean) => {
            const body = Buffer.concat(chunks);
            const status = res.statusCode ?? 0;
            resolve({
              url: url.toString(),
              ok: status >= 200 && status < 300,
              status,
              statusText: res.statusMessage ?? '',
              headers: res.headers,
              body,
              text: body.toString('utf8'),
              truncated,
            });
          };
          res.on('data', (chunk: Buffer) => {
            const room = maxBytes - size;
            chunks.push(chunk.subarray(0, room));
            size += chunk.length;
            if (size > maxBytes) {
              done(true);
              res.destroy();
            }
          });
          res.on('end', () => done(false));
          res.on('error', fail);
        }
      );
      req.on('error', fail);
      req.end(opts.body);
    });
  }

  return async function safeRequest(raw: string, opts: SafeRequestOptions): Promise<SafeResponse> {
    const signal = AbortSignal.timeout(opts.timeoutMs);
    const maxRedirects = opts.maxRedirects ?? 3;
    let current = raw;
    let headers = { ...opts.headers };
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const url = parsePublicUrl(current, { anyPort: true });
      const res = await once(url, { ...opts, headers }, signal);
      const location = res.headers.location;
      // 301/302/303 would turn a POST into a GET and drop the article, so for
      // POST only 307/308 are followed and the others are returned as failures.
      const follow = opts.method !== 'POST' ? [301, 302, 303, 307, 308] : [307, 308];
      if (!location || maxRedirects === 0 || !follow.includes(res.status)) return res;
      let next: URL;
      try {
        next = new URL(location, url);
      } catch {
        throw new UnsafeUrlError('invalid redirect');
      }
      if (next.origin !== url.origin) {
        headers = Object.fromEntries(Object.entries(headers).filter(([k]) => k.toLowerCase() !== 'authorization'));
      }
      current = next.toString();
    }
    throw new UnsafeUrlError('too many redirects');
  };
}

export const safeRequest = createSafeRequest();
