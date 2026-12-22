/** /api/generate: one atomic reservation, refund only when no article was delivered. */
import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { NextRequest } from 'next/server';

const rpc = jest.fn(async (fn: string, _args: unknown): Promise<{ data: unknown; error: { message: string } | null }> => {
  if (fn === 'reserve_credit') return { data: state.credits > 0 ? (state.credits--, true) : false, error: null };
  state.credits++;
  return { data: null, error: null };
});
const state = { credits: 1, insertFails: false, generateFails: false, finalFails: false, webhookThrows: false, profileWrites: 0 };

function builder(table: string) {
  let isSelectSingle = false;
  const b: Record<string, unknown> = {};
  const chain = () => b;
  Object.assign(b, {
    select: () => { isSelectSingle = true; return b; },
    eq: chain, not: chain, order: chain,
    limit: async () => ({ data: [], error: null }),
    contains: async () => { if (state.webhookThrows) throw new Error('webhook lookup'); return { data: [], error: null }; },
    update: () => { if (table === 'profiles') state.profileWrites++; return b; },
    single: async () => {
      if (table === 'profiles') return { data: { credits_remaining: state.credits }, error: null };
      return state.finalFails ? { data: null, error: { message: 'x' } } : { data: { id: 'art' }, error: null };
    },
    then: (res: (v: unknown) => unknown) => Promise.resolve({ data: null, error: null, isSelectSingle }).then(res),
  });
  return b;
}

jest.mock('@supabase/supabase-js', () => ({ createClient: () => ({ rpc: (f: string, a: unknown) => rpc(f, a) }) }));
jest.mock('@/lib/API/Services/init/supabase', () => ({
  SupabaseServerClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) }, from: (t: string) => builder(t) }),
}));
jest.mock('@/lib/ratelimit', () => ({ rateLimiters: {} }));
jest.mock('@/lib/withRateLimit', () => ({ withRateLimit: (_r: unknown, _l: unknown, h: () => unknown) => h() }));
jest.mock('@/lib/monitoring', () => ({ captureGenerationError: () => undefined }));
jest.mock('@/lib/API/Database/keywords/queries', () => ({ GetKeywordById: async () => ({ data: { keyword: 'k', site_id: 's1', language: 'uz' } }) }));
jest.mock('@/lib/API/Database/keywords/mutations', () => ({ SupabaseUpdateKeyword: async () => ({}) }));
jest.mock('@/lib/API/Database/sites/queries', () => ({ GetSiteById: async () => ({ data: { id: 's1', brand_voice: {} } }) }));
jest.mock('@/lib/API/Database/articles/mutations', () => ({
  SupabaseInsertArticle: async () => (state.insertFails ? { error: { message: 'x' } } : { data: { id: 'art' } }),
}));
jest.mock('@/lib/API/Services/claude/generate', () => ({
  GenerateArticleWithClaude: async () => { if (state.generateFails) throw new Error('claude down'); return { title: 't', content: 'c', tokensUsed: 1 }; },
}));
jest.mock('@/lib/API/Services/image/generate', () => ({ GenerateCoverImage: async () => null }));
jest.mock('@/lib/API/Services/webhook/send', () => ({ sendWebhook: async () => ({}) }));

const call = async () => {
  const { POST } = await import('@/app/api/generate/route');
  // user_id in the body must be ignored
  return POST(new NextRequest('http://x/api/generate', { method: 'POST', body: JSON.stringify({ keywordId: 'k1', user_id: 'victim' }) }));
};
const calls = (fn: string) => rpc.mock.calls.filter((c) => c[0] === fn);

beforeEach(() => {
  rpc.mockClear();
  Object.assign(state, { credits: 1, insertFails: false, generateFails: false, finalFails: false, webhookThrows: false, profileWrites: 0 });
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('/api/generate credits', () => {
  it('success: takes one credit for the session user, no refund, no direct profile write', async () => {
    expect((await call()).status).toBe(200);
    expect(calls('reserve_credit')).toEqual([['reserve_credit', { p_user_id: 'u1' }]]);
    expect(calls('refund_credit')).toHaveLength(0);
    expect(state.credits).toBe(0);
    expect(state.profileWrites).toBe(0);
  });

  it('no credits: 403, nothing refunded', async () => {
    state.credits = 0;
    expect((await call()).status).toBe(403);
    expect(calls('refund_credit')).toHaveLength(0);
  });

  it('two parallel requests with one credit: only one succeeds', async () => {
    const statuses = (await Promise.all([call(), call()])).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 403]);
    expect(state.credits).toBe(0);
  });

  it.each(['insertFails', 'generateFails', 'finalFails'] as const)('%s: refunds exactly once', async (flag) => {
    state[flag] = true;
    expect((await call()).status).toBe(500);
    expect(calls('refund_credit')).toEqual([['refund_credit', { p_user_id: 'u1' }]]);
    expect(state.credits).toBe(1);
  });

  it('error after the article is saved does not refund', async () => {
    state.webhookThrows = true;
    expect((await call()).status).toBe(500);
    expect(calls('refund_credit')).toHaveLength(0);
  });

  it('reserve RPC error: 500, no generation, no refund', async () => {
    rpc.mockImplementationOnce(async () => ({ data: null, error: { message: 'db' } }));
    expect((await call()).status).toBe(500);
    expect(calls('refund_credit')).toHaveLength(0);
    expect(state.credits).toBe(1);
  });
});
