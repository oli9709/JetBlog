import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import crypto from 'crypto';

const updates: string[] = [];
jest.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: (table: string) => {
      const b: Record<string, unknown> = {};
      Object.assign(b, {
        select: () => b,
        eq: () => b,
        update: () => { updates.push(table); return b; },
        single: async () => ({ data: { id: 'w1', secret_key: 'sek', is_active: true, site_id: 's1' }, error: null }),
        then: (r: (v: unknown) => unknown) => Promise.resolve({ error: null }).then(r),
      });
      return b;
    },
  }),
}));

const body = JSON.stringify({ event: 'article.published', data: { id: 'a1' } });
const hmac = (b: string, key = 'sek') => crypto.createHmac('sha256', key).update(b).digest('hex');
const send = async (signature?: string) => {
  const { POST } = await import('@/app/api/webhooks/receive/route');
  const headers: Record<string, string> = { 'x-jetblog-webhook-id': 'w1' };
  if (signature !== undefined) headers['x-jetblog-signature'] = signature;
  return POST(new Request('http://x/', { method: 'POST', headers, body }));
};

beforeEach(() => { updates.length = 0; jest.spyOn(console, 'error').mockImplementation(() => undefined); });

describe('/api/webhooks/receive signature', () => {
  it.each([
    ['missing', undefined], ['empty', ''], ['prefix only', 'sha256='], ['not hex', 'sha256=zz'],
    ['wrong secret', `sha256=${hmac(body, 'other')}`], ['other body', `sha256=${hmac('{}')}`],
  ])('%s: 401 and nothing is written', async (_n, sig) => {
    expect((await send(sig)).status).toBe(401);
    expect(updates).toEqual([]);
  });
  it.each([['with prefix', `sha256=${hmac(body)}`], ['bare hex', hmac(body)]])('valid %s: accepted', async (_n, sig) => {
    expect((await send(sig)).status).toBe(200);
    expect(updates).toEqual(['articles', 'webhooks']);
  });
});
