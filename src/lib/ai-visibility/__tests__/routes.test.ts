/**
 * Route-level limit checks with Supabase, rate limiting and the queue mocked.
 */
import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { NextRequest } from 'next/server';

const enqueuePromptJobs = jest.fn(async (_r: string, ids: string[]) => ids.length);
jest.mock('@/lib/ai-visibility/queue', () => ({ enqueuePromptJobs: (...a: [string, string[]]) => enqueuePromptJobs(...a) }));
jest.mock('@/lib/ratelimit', () => ({ rateLimiters: {}, checkRateLimit: async () => ({ success: true }) }));
jest.mock('@/lib/withRateLimit', () => ({ withRateLimit: (_req: unknown, _l: unknown, h: () => unknown) => h() }));
jest.mock('@/lib/ai-visibility/providers', () => ({
  getEnabledProviders: () => [{ name: 'openai' }, { name: 'gemini' }],
}));

type Resp = { data: unknown; error: unknown };
const state: {
  user: { id: string } | null;
  ownedSite: boolean;
  addon: string;
  monthRuns: Array<{ cost_usd: number }>;
  rpcResult: Resp;
  promptCount: number;
  insertResult: Resp;
  rpcCalls: Array<[string, Record<string, unknown>]>;
} = {} as never;

function builder(table: string) {
  const b: Record<string, unknown> = {};
  const chain = () => b;
  Object.assign(b, {
    select: (_c?: string, opts?: { head?: boolean }) => {
      if (table === 'ai_prompts' && opts?.head) {
        return { eq: async () => ({ count: state.promptCount, error: null }) };
      }
      return b;
    },
    eq: chain,
    gte: async () => ({ data: state.monthRuns, error: null }),
    maybeSingle: async () => ({ data: table === 'profiles' ? { aiv_addon: state.addon } : null, error: null }),
    insert: () => ({ select: async () => state.insertResult }),
  });
  return b;
}

const supabase = {
  from: (t: string) => builder(t),
  rpc: async (fn: string, args: Record<string, unknown>) => {
    state.rpcCalls.push([fn, args]);
    return state.rpcResult;
  },
};

jest.mock('@/lib/ai-visibility/api', () => {
  const actual = jest.requireActual('@/lib/ai-visibility/api') as Record<string, unknown>;
  return {
    ...actual,
    getAuthedUser: async () => (state.user ? { supabase, user: state.user } : null),
    getOwnedSite: async (siteId: string) => (state.ownedSite ? { id: siteId, user_id: state.user?.id, url: 'https://a.uz' } : null),
    limitUser: async () => null,
  };
});
jest.mock('@/lib/API/Services/init/supabase', () => ({ SupabaseServerClient: async () => supabase }));
jest.mock('@/lib/API/Database/sites/queries', () => ({ GetSiteById: async () => ({ data: null }) }));

const SITE = '11111111-1111-4111-8111-111111111111';

function req(url: string, body?: unknown) {
  return new NextRequest(`http://localhost${url}`, {
    method: 'POST',
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  process.env.AIV_ENABLED = 'true';
  process.env.AIV_USER_MONTHLY_COST_CAP_USD = '15';
  process.env.AIV_SAMPLES = '2';
  Object.assign(state, {
    user: { id: 'user-1' },
    ownedSite: true,
    addon: 'none',
    monthRuns: [],
    rpcResult: { data: { status: 'created', run_id: 'run-1', prompt_ids: ['p1', 'p2'] }, error: null },
    promptCount: 0,
    insertResult: { data: [{ id: 'p1' }], error: null },
    rpcCalls: [],
  });
  enqueuePromptJobs.mockClear();
});

describe('POST /api/ai-visibility/run-now', () => {
  const load = () => require('@/app/api/ai-visibility/run-now/route').POST as (r: NextRequest) => Promise<Response>;

  it('401 without a session', async () => {
    state.user = null;
    expect((await load()(req('/api/ai-visibility/run-now', { siteId: SITE }))).status).toBe(401);
  });

  it('404 for a site the user does not own', async () => {
    state.ownedSite = false;
    expect((await load()(req('/api/ai-visibility/run-now', { siteId: SITE }))).status).toBe(404);
  });

  it('503 when the kill switch is off', async () => {
    process.env.AIV_ENABLED = '';
    expect((await load()(req('/api/ai-visibility/run-now', { siteId: SITE }))).status).toBe(503);
  });

  it('demo users get a demo run with 1 sample, then jobs are enqueued', async () => {
    const res = await load()(req('/api/ai-visibility/run-now', { siteId: SITE }));
    expect(res.status).toBe(202);
    expect(state.rpcCalls[0]).toEqual(['aiv_create_run', { p_site_id: SITE, p_trigger: 'demo', p_run_date: null, p_providers: ['openai', 'gemini'], p_samples: 1 }]);
    expect(enqueuePromptJobs).toHaveBeenCalledWith('run-1', ['p1', 'p2']);
  });

  it('paid add-on gets a manual run with AIV_SAMPLES', async () => {
    state.addon = 'agency';
    await load()(req('/api/ai-visibility/run-now', { siteId: SITE }));
    expect(state.rpcCalls[0][1]).toMatchObject({ p_trigger: 'manual', p_samples: 2 });
  });

  it.each([
    ['exists', 409, 'alreadyRan'],
    ['demo_used', 403, 'demoUsed'],
    ['not_allowed', 403, 'notAllowed'],
    ['no_prompts', 400, 'noPrompts'],
    ['no_brand', 400, 'noBrand'],
  ])('maps aiv_create_run status %s → %i %s and enqueues nothing', async (status, http, code) => {
    state.rpcResult = { data: { status }, error: null };
    const res = await load()(req('/api/ai-visibility/run-now', { siteId: SITE }));
    expect(res.status).toBe(http);
    expect((await res.json()).code).toBe(code);
    expect(enqueuePromptJobs).not.toHaveBeenCalled();
  });

  it('403 costCap when month-to-date spend reached the cap (no run created)', async () => {
    state.monthRuns = [{ cost_usd: 10 }, { cost_usd: 5 }];
    const res = await load()(req('/api/ai-visibility/run-now', { siteId: SITE }));
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('costCap');
    expect(state.rpcCalls).toHaveLength(0);
  });

  it('400 on a non-uuid siteId', async () => {
    expect((await load()(req('/api/ai-visibility/run-now', { siteId: 'x' }))).status).toBe(400);
  });
});

describe('POST /api/ai-visibility/prompts', () => {
  const load = () => require('@/app/api/ai-visibility/prompts/route').POST as (r: NextRequest) => Promise<Response>;
  const body = (n: number) => ({ siteId: SITE, prompts: Array.from({ length: n }, (_, i) => ({ prompt: `prompt number ${i}`, language: 'uz' })) });

  it('allows up to the demo limit of 3', async () => {
    state.promptCount = 1;
    expect((await load()(req('/api/ai-visibility/prompts', body(2)))).status).toBe(201);
  });

  it('rejects going over the demo limit', async () => {
    state.promptCount = 2;
    const res = await load()(req('/api/ai-visibility/prompts', body(2)));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'promptLimit', used: 2, limit: 3 });
  });

  it('standard add-on allows 20', async () => {
    state.addon = 'standard';
    state.promptCount = 15;
    expect((await load()(req('/api/ai-visibility/prompts', body(5)))).status).toBe(201);
    state.promptCount = 16;
    expect((await load()(req('/api/ai-visibility/prompts', body(5)))).status).toBe(403);
  });

  it('maps the DB trigger error (race) to promptLimit', async () => {
    state.insertResult = { data: null, error: { message: 'AIV_PROMPT_LIMIT' } };
    const res = await load()(req('/api/ai-visibility/prompts', body(1)));
    expect(res.status).toBe(403);
  });

  it('validates prompt length (max 300) and batch size (max 10)', async () => {
    expect((await load()(req('/api/ai-visibility/prompts', { siteId: SITE, prompts: [{ prompt: 'a'.repeat(301), language: 'uz' }] }))).status).toBe(400);
    expect((await load()(req('/api/ai-visibility/prompts', body(11)))).status).toBe(400);
  });
});
