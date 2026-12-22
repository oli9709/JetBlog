import 'server-only';
import http from 'http';
import https from 'https';
import { lookup as dnsLookup } from 'dns';
import { isIP, type LookupFunction } from 'net';
import { isPrivateIp, parsePublicUrl, UnsafeUrlError } from '@/lib/ai-visibility/safe-fetch';

/**
 * SSRF-safe HTTP request for user-supplied webhook endpoints.
 *
 * The address check runs inside the socket's own DNS lookup, so the address
 * that was checked is the one connected to (no DNS rebinding window). Every
 * redirect hop goes through the same check. Any port is allowed, because
 * webhook receivers often use a non-default one.
 */

export interface SafeRequestOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  /** Total time for all hops, including reading the response. */
  timeoutMs: number;
  maxRedirects?: number;
  /** A longer response is cut off here. */
  maxBytes?: number;
}

export interface SafeResponse {
  url: string;
  ok: boolean;
  status: number;
  statusText: string;
  text: string;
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

  function once(url: URL, opts: SafeRequestOptions, signal: AbortSignal): Promise<SafeResponse & { location?: string }> {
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
          const done = () => {
            const status = res.statusCode ?? 0;
            resolve({
              url: url.toString(),
              ok: status >= 200 && status < 300,
              status,
              statusText: res.statusMessage ?? '',
              text: Buffer.concat(chunks).toString('utf8'),
              location: res.headers.location,
            });
          };
          res.on('data', (chunk: Buffer) => {
            const room = maxBytes - size;
            chunks.push(chunk.subarray(0, room));
            size += chunk.length;
            if (size >= maxBytes) {
              done();
              res.destroy();
            }
          });
          res.on('end', done);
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
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const url = parsePublicUrl(current, { anyPort: true });
      const { location, ...res } = await once(url, opts, signal);
      // 301/302/303 would turn a POST into a GET and drop the article, so for
      // POST only 307/308 are followed and the others are returned as failures.
      const follow = (opts.method ?? 'GET') === 'GET' ? [301, 302, 303, 307, 308] : [307, 308];
      if (!location || !follow.includes(res.status)) return res;
      try {
        current = new URL(location, url).toString();
      } catch {
        throw new UnsafeUrlError('invalid redirect');
      }
    }
    throw new UnsafeUrlError('too many redirects');
  };
}

export const safeRequest = createSafeRequest();
