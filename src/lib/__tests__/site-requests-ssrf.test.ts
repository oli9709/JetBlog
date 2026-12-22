/**
 * WordPress, Ghost, detection and article images: internal targets are never
 * reached, and the normal flow still works. The mocked safeRequest is the real
 * implementation; `open` only lets it treat 127.0.0.1 as public.
 */
import { describe, it, expect, jest, beforeAll, beforeEach, afterAll } from '@jest/globals';
import http from 'http';
import type { AddressInfo } from 'net';
import { NextRequest } from 'next/server';

process.env.SUPABASE_VAULT_KEY = 'test-only-key-0123456789-0123456789';

const state = { open: false };
jest.mock('@/lib/safe-request', () => {
  const real = jest.requireActual('@/lib/safe-request') as typeof import('@/lib/safe-request');
  const opened = real.createSafeRequest({ isBlocked: (ip) => ip !== '127.0.0.1' });
  return { ...real, safeRequest: (u: string, o: never) => (state.open ? opened : real.safeRequest)(u, o) };
});
jest.mock('@/lib/ratelimit', () => ({ rateLimiters: {} }));
jest.mock('@/lib/withRateLimit', () => ({ withRateLimit: (_r: unknown, _l: unknown, h: () => unknown) => h() }));

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x80]);
type Hit = { route: string; auth?: string; body: Buffer };
const hits: Hit[] = [];
let server: http.Server;
let base: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const route = `${req.method} ${req.url?.split('?')[0]}`;
      hits.push({ route, auth: req.headers.authorization, body: Buffer.concat(chunks) });
      const json = (v: unknown) => res.end(JSON.stringify(v));
      if (route === 'GET /img.png') return res.end(PNG);
      if (route === 'GET /wp-json/wp/v2/tags') return json([{ id: 5, name: 'Seo' }]);
      if (route === 'POST /wp-json/wp/v2/media') return json({ id: 9 });
      // Larger than the 1 MB default: must still parse
      if (route === 'POST /wp-json/wp/v2/posts') return json({ id: 42, link: 'https://s.uz/p', pad: 'x'.repeat(1_500_000) });
      if (route === 'POST /ghost/api/admin/posts/') return json({ posts: [{ id: 'g1', url: 'https://g.uz/p' }] });
      if (route === 'GET /') { res.setHeader('x-powered-by', 'WordPress'); return res.end('<link href="/wp-content/x.css">'); }
      if (route === 'GET /wp-json/' || route === 'GET /wp-json/wp/v2/posts') return json([]);
      res.writeHead(route === 'HEAD /wp-login.php' ? 302 : 404, { location: '/x' }).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => {
  hits.length = 0;
  state.open = false;
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

const wordpress = async () => {
  const [{ WordPressAdapter }, { encryptText }] = await Promise.all([import('@/lib/adapters/wordpress'), import('@/lib/utils/encryption')]);
  return new WordPressAdapter(base, 'admin', encryptText('pw'));
};
const ghost = async () => new (await import('@/lib/adapters/ghost')).GhostAdapter(base, 'id:abcd');
const detect = async () => {
  const { POST } = await import('@/app/api/sites/detect/route');
  return (await POST(new NextRequest('http://x/', { method: 'POST', body: JSON.stringify({ url: base }) }))).json();
};
const article = () => ({ title: 't', content: 'c', tags: ['seo'], featuredImageUrl: `${base}/img.png` }) as never;

describe('internal targets are never reached', () => {
  it('WordPress', async () => {
    const wp = await wordpress();
    expect(await wp.verify()).toEqual({ ok: false, error: 'address not allowed' });
    await expect(wp.publish(article())).rejects.toThrow('address not allowed');
    expect(hits).toHaveLength(0);
  });
  it('Ghost', async () => {
    const g = await ghost();
    expect(await g.verify()).toEqual({ ok: false, error: 'address not allowed' });
    await expect(g.publish(article())).rejects.toThrow('address not allowed');
    expect(hits).toHaveLength(0);
  });
  it('platform detection', async () => {
    expect(await detect()).toEqual({ platform: 'unknown', confidence: 'low', hints: [] });
    expect(hits).toHaveLength(0);
  });
  it('legacy WordPress publish and verify', async () => {
    const [{ PublishToWordPress }, { VerifyWordPressConnection }] = await Promise.all([
      import('@/lib/API/Services/wordpress/publish'), import('@/lib/API/Services/wordpress/verify')]);
    const url = base.replace('127.0.0.1', '[::ffff:127.0.0.1]');
    const res = await PublishToWordPress({ url, username: 'u', applicationPassword: 'p', title: 't', content: 'c', status: 'published', featuredImageUrl: `${base}/img.png` });
    expect(res.success).toBe(false);
    expect((await VerifyWordPressConnection(url, 'u', 'p')).success).toBe(false);
    expect(hits).toHaveLength(0);
  });
});

describe('public sites still work', () => {
  beforeEach(() => { state.open = true; });

  it('WordPress: uploads the exact image bytes, resolves tags, publishes', async () => {
    expect(await (await wordpress()).publish(article())).toEqual({ postId: '42', url: 'https://s.uz/p' });
    expect(hits.find((h) => h.route === 'POST /wp-json/wp/v2/media')?.body.equals(PNG)).toBe(true);
    // The site password must not go to the image host
    expect(hits.find((h) => h.route === 'GET /img.png')?.auth).toBeUndefined();
    const post = hits.find((h) => h.route === 'POST /wp-json/wp/v2/posts');
    expect(post?.auth).toMatch(/^Basic /);
    expect(JSON.parse(String(post?.body))).toMatchObject({ title: 't', featured_media: 9, tags: [5], status: 'publish' });
  });
  it('Ghost publishes', async () => {
    expect(await (await ghost()).publish(article())).toEqual({ postId: 'g1', url: 'https://g.uz/p' });
    expect(hits[0].auth).toMatch(/^Ghost /);
  });
  it('detection recognises WordPress', async () => {
    const res = await detect();
    expect(res).toMatchObject({ platform: 'wordpress', confidence: 'high' });
    expect(res.hints).toHaveLength(4);
  });
});
