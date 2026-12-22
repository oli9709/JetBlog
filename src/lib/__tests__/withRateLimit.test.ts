import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { NextRequest, NextResponse } from 'next/server';

const state: { user: { id: string } | null; authThrows: boolean; allow: boolean } = { user: null, authThrows: false, allow: true };
const keys: string[] = [];
jest.mock('@/lib/API/Services/init/supabase', () => ({
  SupabaseServerClient: async () => {
    if (state.authThrows) throw new Error('auth down');
    return { auth: { getUser: async () => ({ data: { user: state.user } }) } };
  },
}));
jest.mock('@/lib/ratelimit', () => ({
  checkRateLimit: async (_l: unknown, key: string) => { keys.push(key); return { success: state.allow, retryAfter: 7 }; },
}));

const run = async (headers: Record<string, string>) => {
  const { withRateLimit } = await import('@/lib/withRateLimit');
  return withRateLimit(new NextRequest('http://x/', { headers }), {} as never, async () => NextResponse.json({ ok: true }));
};

beforeEach(() => { keys.length = 0; Object.assign(state, { user: null, authThrows: false, allow: true }); });

describe('withRateLimit key', () => {
  it('ignores a rotating x-user-id header', async () => {
    await run({ 'x-user-id': 'a', 'x-forwarded-for': '1.1.1.1' });
    await run({ 'x-user-id': 'b', 'x-forwarded-for': '1.1.1.1' });
    expect(keys).toEqual(['ip:1.1.1.1', 'ip:1.1.1.1']);
  });
  it('uses the verified user regardless of headers', async () => {
    state.user = { id: 'u1' };
    await run({ 'x-user-id': 'a', 'x-forwarded-for': '1.1.1.1' });
    await run({ 'x-forwarded-for': '2.2.2.2' });
    expect(keys).toEqual(['user:u1', 'user:u1']);
  });
  it('ignores forged leading x-forwarded-for entries', async () => {
    await run({ 'x-forwarded-for': '9.9.9.9, 1.1.1.1' });
    expect(keys).toEqual(['ip:1.1.1.1']);
  });
  it('falls back to the IP when auth fails', async () => {
    state.authThrows = true;
    await run({ 'x-forwarded-for': '1.1.1.1' });
    expect(keys).toEqual(['ip:1.1.1.1']);
  });
  it('returns 429 with Retry-After when limited', async () => {
    state.allow = false;
    const res = await run({});
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('7');
  });
});
