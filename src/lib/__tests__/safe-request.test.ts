/** Runs against real local HTTP servers, so "blocked" means no bytes reached the target. */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from '@jest/globals';
import http from 'http';
import type { AddressInfo } from 'net';
import { createSafeRequest, safeRequest } from '@/lib/safe-request';
import { UnsafeUrlError } from '@/lib/ai-visibility/safe-fetch';

type Hit = { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string };
const hits: Hit[] = [];
let server: http.Server;
let port: number;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      hits.push({ method: req.method, url: req.url, headers: req.headers, body });
      const redirect = req.url?.match(/^\/redirect\/(\d+)\?to=(.*)$/);
      if (redirect) return res.writeHead(Number(redirect[1]), { location: decodeURIComponent(redirect[2]) }).end();
      if (req.url === '/hang') return;
      if (req.url === '/drip') { res.write('x'); return; }
      if (req.url === '/big') return res.end('x'.repeat(5000));
      if (req.url === '/500') return res.writeHead(500).end('boom');
      res.end('{"ok":"ʻha"}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => { hits.length = 0; });

/** Fake DNS: every name resolves to the given addresses. */
const dns = (...addresses: string[]) => {
  const calls: string[] = [];
  const lookup = ((host: string, _o: unknown, cb: (e: null, a: unknown) => void) => {
    calls.push(host);
    cb(null, addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
  }) as never;
  return { lookup, calls };
};
/** Reaches the local server under a public-looking name; everything else stays blocked. */
const reachable = () => createSafeRequest({ lookup: dns('127.0.0.1').lookup, isBlocked: (ip) => ip !== '127.0.0.1' });
const post = { method: 'POST' as const, body: '{"a":1}', timeoutMs: 2000 };

describe('blocked targets', () => {
  it.each(['127.0.0.1', '127.1', '2130706433', '0x7f000001', '0.0.0.0', 'localhost', '[::ffff:127.0.0.1]', '[::1]'])(
    '%s: rejected and the server is never reached', async (host) => {
      await expect(safeRequest(`http://${host}:${port}/`, post)).rejects.toBeInstanceOf(UnsafeUrlError);
      expect(hits).toHaveLength(0);
    });

  it.each(['http://169.254.169.254/latest/meta-data', 'http://10.0.0.1/', 'file:///etc/passwd', 'http://u:p@example.com/', 'http://db.internal/'])(
    '%s: rejected', async (url) => {
      await expect(safeRequest(url, post)).rejects.toBeInstanceOf(UnsafeUrlError);
    });

  it('a public name that resolves to loopback', async () => {
    const req = createSafeRequest({ lookup: dns('127.0.0.1').lookup });
    await expect(req(`http://evil.example.com:${port}/`, post)).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(hits).toHaveLength(0);
  });

  it('a name with one public and one private address', async () => {
    const req = createSafeRequest({ lookup: dns('93.184.216.34', '127.0.0.1').lookup });
    await expect(req(`http://mixed.example.com:${port}/`, post)).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(hits).toHaveLength(0);
  });
});

describe('allowed targets', () => {
  it('sends method, headers and body, and resolves the name exactly once (no rebinding window)', async () => {
    const d = dns('127.0.0.1');
    const req = createSafeRequest({ lookup: d.lookup, isBlocked: () => false });
    const res = await req(`http://hook.example.com:${port}/x`, { ...post, body: '{"t":"ʻ"}', headers: { 'X-JetBlog-Event': 'ping' } });
    expect(res).toMatchObject({ ok: true, status: 200, text: '{"ok":"ʻha"}' });
    expect(d.calls).toEqual(['hook.example.com']);
    expect(hits[0]).toMatchObject({ method: 'POST', url: '/x', body: '{"t":"ʻ"}' });
    expect(hits[0].headers).toMatchObject({ 'x-jetblog-event': 'ping', host: `hook.example.com:${port}` });
  });

  it('returns error statuses instead of throwing', async () => {
    expect(await reachable()(`http://h.example.com:${port}/500`, post)).toMatchObject({ ok: false, status: 500, text: 'boom' });
  });

  it('cuts off a long response', async () => {
    const res = await reachable()(`http://h.example.com:${port}/big`, { ...post, maxBytes: 100 });
    expect(res.text).toHaveLength(100);
    expect(res.truncated).toBe(true);
    expect((await reachable()(`http://h.example.com:${port}/big`, { ...post, maxBytes: 5000 })).truncated).toBe(false);
  });

  it.each(['/hang', '/drip'])('%s: TimeoutError', async (path) => {
    await expect(reachable()(`http://h.example.com:${port}${path}`, { ...post, timeoutMs: 100 })).rejects.toMatchObject({ name: 'TimeoutError' });
  });
});

describe('redirects', () => {
  const via = (code: number, to: string) => `http://h.example.com:${port}/redirect/${code}?to=${encodeURIComponent(to)}`;

  it.each(['http://169.254.169.254/', 'http://[::1]/', 'http://localhost/', 'file:///etc/passwd'])(
    'to %s: rejected', async (to) => {
      await expect(reachable()(via(307, to), post)).rejects.toBeInstanceOf(UnsafeUrlError);
      expect(hits).toHaveLength(1);
    });

  it.each([307, 308])('%s keeps the POST body', async (code) => {
    expect((await reachable()(via(code, '/final'), post)).status).toBe(200);
    expect(hits[1]).toMatchObject({ method: 'POST', url: '/final', body: post.body });
  });

  it('302 on POST is a failure, not a silent GET', async () => {
    expect(await reachable()(via(302, '/final'), post)).toMatchObject({ ok: false, status: 302 });
    expect(hits).toHaveLength(1);
  });

  it('302 on GET is followed', async () => {
    expect((await reachable()(via(302, '/final'), { timeoutMs: 2000 })).status).toBe(200);
  });

  it('stops after 3 redirects', async () => {
    let to = '/end';
    for (let i = 0; i < 5; i++) to = `/redirect/307?to=${encodeURIComponent(to)}`;
    await expect(reachable()(`http://h.example.com:${port}${to}`, post)).rejects.toThrow('too many redirects');
    expect(hits).toHaveLength(4);
  });

  it('drops Authorization when the redirect leaves the origin, keeps it otherwise', async () => {
    const auth = { ...post, headers: { authorization: 'Basic x', 'X-Sig': 's' } };
    await reachable()(via(307, `http://other.example.com:${port}/final`), auth);
    expect(hits[1].headers.authorization).toBeUndefined();
    expect(hits[1].headers['x-sig']).toBe('s');
    await reachable()(via(307, '/final'), auth);
    expect(hits[3].headers.authorization).toBe('Basic x');
  });

  it('maxRedirects 0 returns the redirect itself', async () => {
    const res = await reachable()(via(302, '/final'), { method: 'HEAD', timeoutMs: 2000, maxRedirects: 0 });
    expect(res.status).toBe(302);
    expect(hits).toHaveLength(1);
  });
});
