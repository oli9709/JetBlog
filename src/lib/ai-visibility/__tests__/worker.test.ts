import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import type { SupabaseClient } from '@supabase/supabase-js';
import { processPromptJob } from '../worker';
import type { AIVisibilityProvider, ProviderName } from '../types';
import { FakeDb } from './helpers/fakeSupabase';

const SITE = 'site-1';
const RUN = 'run-1';
const P1 = 'prompt-1';
const P2 = 'prompt-2';

function seed(db: FakeDb, overrides: Record<string, unknown> = {}) {
  db.tables.sites.push({ id: SITE, user_id: 'user-1', url: 'https://smiledent.uz', public_url: null });
  db.tables.ai_brand_profiles.push({
    site_id: SITE,
    brand_name: 'Smile Dent',
    aliases: ['Смайл Дент'],
    competitors: [{ name: 'Dr Tooth', aliases: [] }],
  });
  db.tables.ai_prompts.push(
    { id: P1, site_id: SITE, prompt: 'best dentist in tashkent', language: 'uz', is_active: true },
    { id: P2, site_id: SITE, prompt: 'cheap implants', language: 'ru', is_active: true }
  );
  db.tables.ai_visibility_runs.push({
    id: RUN,
    site_id: SITE,
    run_week: '2026-12-21',
    status: 'queued',
    providers: ['openai', 'gemini'],
    samples: 2,
    prompt_ids: [P1, P2],
    calls_total: 8,
    calls_done: 0,
    calls_failed: 0,
    cost_usd: 0,
    is_demo: false,
    ...overrides,
  });
}

function mockProvider(name: ProviderName, impl?: Partial<AIVisibilityProvider>) {
  const ask = jest.fn(async () => ({
    text: name === 'openai' ? '1. Dr Tooth 2. Smile Dent' : 'Try Dr Tooth',
    citedUrls: ['https://maps.example.com/x'],
    model: `${name}-model`,
    tokensIn: 100,
    tokensOut: 200,
    costUsd: 0.01,
  }));
  return { name, isConfigured: () => true, ask, ...impl } as AIVisibilityProvider & { ask: jest.Mock };
}

function deps(db: FakeDb, providers: Record<string, AIVisibilityProvider>, onRunCompleted = jest.fn(async () => {})) {
  return {
    db: db as unknown as SupabaseClient,
    getProvider: (n: ProviderName) => providers[n],
    extract: jest.fn(async (text: string) => ({
      businesses: text.includes('Smile Dent') ? [{ name: 'Dr Tooth' }, { name: 'Smile Dent' }] : [{ name: 'Dr Tooth' }],
      costUsd: 0.001,
    })),
    onRunCompleted,
    concurrency: 4,
  };
}

const run = (db: FakeDb) => db.tables.ai_visibility_runs.find((r) => r.id === RUN)!;

beforeEach(() => {
  process.env.AIV_ENABLED = 'true';
  process.env.AIV_USER_MONTHLY_COST_CAP_USD = '15';
});

describe('processPromptJob', () => {
  it('asks every provider × sample once and records detection results', async () => {
    const db = new FakeDb();
    seed(db);
    const openai = mockProvider('openai');
    const gemini = mockProvider('gemini');
    const res = await processPromptJob({ run_id: RUN, prompt_id: P1 }, deps(db, { openai, gemini }));

    expect(res).toMatchObject({ status: 'processed', attempted: 4, skipped: 0, failed: 0, completedRun: false });
    expect(openai.ask).toHaveBeenCalledTimes(2);
    expect(gemini.ask).toHaveBeenCalledTimes(2);
    expect(run(db).calls_done).toBe(4);
    const a = db.tables.ai_answers.find((x) => x.provider === 'openai' && x.sample_index === 0)!;
    expect(a).toMatchObject({ brand_mentioned: true, brand_rank: 2, competitor_hits: [{ name: 'Dr Tooth', rank: 1 }] });
    expect(a.cost_usd).toBeCloseTo(0.011, 6);
    const g = db.tables.ai_answers.find((x) => x.provider === 'gemini')!;
    expect(g.brand_mentioned).toBe(false);
  });

  it('is idempotent: re-delivery of the same job asks nothing and counts nothing', async () => {
    const db = new FakeDb();
    seed(db);
    const openai = mockProvider('openai');
    const gemini = mockProvider('gemini');
    const d = deps(db, { openai, gemini });
    await processPromptJob({ run_id: RUN, prompt_id: P1 }, d);
    const second = await processPromptJob({ run_id: RUN, prompt_id: P1 }, d);

    expect(second).toMatchObject({ attempted: 0, skipped: 4 });
    expect(openai.ask).toHaveBeenCalledTimes(2);
    expect(run(db).calls_done).toBe(4);
    expect(db.tables.ai_answers).toHaveLength(4);
  });

  it('retries only the missing calls after a partial failure', async () => {
    const db = new FakeDb();
    seed(db);
    db.tables.ai_answers.push({ run_id: RUN, prompt_id: P1, provider: 'openai', sample_index: 0, error: null });
    run(db).calls_done = 1;
    const openai = mockProvider('openai');
    const gemini = mockProvider('gemini');
    const res = await processPromptJob({ run_id: RUN, prompt_id: P1 }, deps(db, { openai, gemini }));

    expect(res).toMatchObject({ attempted: 3, skipped: 1 });
    expect(openai.ask).toHaveBeenCalledTimes(1);
    expect(run(db).calls_done).toBe(4);
  });

  it('concurrent double delivery never double-counts and completes the run exactly once', async () => {
    const db = new FakeDb();
    seed(db);
    const onDone = jest.fn(async () => {});
    const providers = { openai: mockProvider('openai'), gemini: mockProvider('gemini') };
    await Promise.all([
      processPromptJob({ run_id: RUN, prompt_id: P1 }, deps(db, providers, onDone)),
      processPromptJob({ run_id: RUN, prompt_id: P1 }, deps(db, providers, onDone)),
      processPromptJob({ run_id: RUN, prompt_id: P2 }, deps(db, providers, onDone)),
      processPromptJob({ run_id: RUN, prompt_id: P2 }, deps(db, providers, onDone)),
    ]);
    expect(db.tables.ai_answers).toHaveLength(8);
    expect(run(db)).toMatchObject({ calls_done: 8, status: 'completed' });
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledWith(RUN);
  });

  it('records provider errors as failed answers without failing the run', async () => {
    const db = new FakeDb();
    seed(db, { prompt_ids: [P1], calls_total: 4 });
    const openai = mockProvider('openai', { ask: jest.fn(async () => { throw new Error('rate limited'); }) });
    const gemini = mockProvider('gemini');
    const onDone = jest.fn(async () => {});
    const res = await processPromptJob({ run_id: RUN, prompt_id: P1 }, deps(db, { openai, gemini }, onDone));

    expect(res).toMatchObject({ failed: 2, completedRun: true });
    expect(run(db)).toMatchObject({ status: 'completed', calls_done: 4, calls_failed: 2 });
    expect(db.tables.ai_answers.filter((a) => a.error === 'rate limited')).toHaveLength(2);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('records provider_not_configured instead of calling a provider without a key', async () => {
    const db = new FakeDb();
    seed(db);
    const openai = mockProvider('openai', { isConfigured: () => false });
    const gemini = mockProvider('gemini');
    await processPromptJob({ run_id: RUN, prompt_id: P1 }, deps(db, { openai, gemini }));
    expect(openai.ask).not.toHaveBeenCalled();
    expect(db.tables.ai_answers.filter((a) => a.error === 'provider_not_configured')).toHaveLength(2);
  });

  it('stops calling providers once the monthly cost cap is reached', async () => {
    const db = new FakeDb({ monthCost: 15 });
    seed(db);
    const openai = mockProvider('openai');
    const gemini = mockProvider('gemini');
    const res = await processPromptJob({ run_id: RUN, prompt_id: P1 }, deps(db, { openai, gemini }));
    expect(openai.ask).not.toHaveBeenCalled();
    expect(gemini.ask).not.toHaveBeenCalled();
    expect(res.failed).toBe(4);
    expect(db.tables.ai_answers.every((a) => a.error === 'cost_cap_reached')).toBe(true);
    expect(run(db).calls_done).toBe(4); // still progresses so the run can complete
  });

  it('allows only as many calls as fit under the remaining cap', async () => {
    const db = new FakeDb({ monthCost: 14.97 });
    seed(db);
    const openai = mockProvider('openai');
    const gemini = mockProvider('gemini');
    await processPromptJob({ run_id: RUN, prompt_id: P1 }, deps(db, { openai, gemini }, undefined));
    const asked = openai.ask.mock.calls.length + gemini.ask.mock.calls.length;
    expect(asked).toBeGreaterThan(0);
    expect(asked).toBeLessThan(4);
  });

  it('does nothing when the kill switch is off', async () => {
    process.env.AIV_ENABLED = 'false';
    const db = new FakeDb();
    seed(db);
    const openai = mockProvider('openai');
    const res = await processPromptJob({ run_id: RUN, prompt_id: P1 }, deps(db, { openai, gemini: mockProvider('gemini') }));
    expect(res.status).toBe('disabled');
    expect(openai.ask).not.toHaveBeenCalled();
    expect(db.rpcCalls).toHaveLength(0);
  });

  it('rejects prompts that are not part of the run', async () => {
    const db = new FakeDb();
    seed(db, { prompt_ids: [P1] });
    const res = await processPromptJob({ run_id: RUN, prompt_id: P2 }, deps(db, { openai: mockProvider('openai'), gemini: mockProvider('gemini') }));
    expect(res.status).toBe('invalid_prompt');
    expect(db.tables.ai_answers).toHaveLength(0);
  });

  it('skips closed and unknown runs', async () => {
    const db = new FakeDb();
    seed(db, { status: 'completed' });
    const p = { openai: mockProvider('openai'), gemini: mockProvider('gemini') };
    expect((await processPromptJob({ run_id: RUN, prompt_id: P1 }, deps(db, p))).status).toBe('run_closed');
    expect((await processPromptJob({ run_id: 'nope', prompt_id: P1 }, deps(db, p))).status).toBe('not_found');
  });

  it('keeps going when extraction throws (free-text fallback)', async () => {
    const db = new FakeDb();
    seed(db, { providers: ['openai'], samples: 1, prompt_ids: [P1], calls_total: 1 });
    const d = deps(db, { openai: mockProvider('openai') });
    d.extract.mockRejectedValueOnce(new Error('gemini down'));
    await processPromptJob({ run_id: RUN, prompt_id: P1 }, d);
    expect(db.tables.ai_answers[0]).toMatchObject({ brand_mentioned: true, brand_rank: null, error: null });
  });

  it('a failing report hook does not fail the job', async () => {
    const db = new FakeDb();
    seed(db, { providers: ['openai'], samples: 1, prompt_ids: [P1], calls_total: 1 });
    const onDone = jest.fn(async () => { throw new Error('telegram down'); });
    const res = await processPromptJob({ run_id: RUN, prompt_id: P1 }, deps(db, { openai: mockProvider('openai') }, onDone));
    expect(res.completedRun).toBe(true);
    expect(onDone).toHaveBeenCalledTimes(1);
  });
});
