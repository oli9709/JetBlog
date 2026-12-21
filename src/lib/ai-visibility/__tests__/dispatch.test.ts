import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import type { SupabaseClient } from '@supabase/supabase-js';
import { runAivDispatcher } from '../dispatch';
import { FakeDb } from './helpers/fakeSupabase';

// 2026-12-21 is a Monday (getUTCDay() === 1).
const MONDAY = new Date('2026-12-21T05:00:00Z');

function seed(db: FakeDb) {
  const add = (n: number, addon: string, reportDay: number, isActive = true) => {
    const user = `user-${n}`;
    const site = `site-${n}`;
    db.tables.profiles.push({ id: user, aiv_addon: addon });
    db.tables.sites.push({ id: site, user_id: user, is_active: isActive });
    db.tables.ai_brand_profiles.push({ site_id: site, is_enabled: true, report_day: reportDay });
    db.tables.ai_prompts.push({ id: `p-${n}-a`, site_id: site, is_active: true }, { id: `p-${n}-b`, site_id: site, is_active: true });
  };
  add(1, 'standard', 1); // due
  add(2, 'agency', 1); // due
  add(3, 'none', 1); // demo user: never weekly
  add(4, 'standard', 3); // other day
  add(5, 'agency', 1, false); // inactive site
}

function deps(db: FakeDb, extra: Record<string, unknown> = {}) {
  const enqueue = jest.fn(async (_runId: string, ids: string[]) => ids.length);
  return { enqueue, d: { db: db as unknown as SupabaseClient, providers: ['openai', 'gemini'] as const, enqueue, now: MONDAY, ...extra } };
}

beforeEach(() => {
  process.env.AIV_ENABLED = 'true';
  process.env.AIV_SAMPLES = '2';
  process.env.AIV_USER_MONTHLY_COST_CAP_USD = '15';
});

describe('runAivDispatcher', () => {
  it('creates runs only for paid, enabled, active sites due today and enqueues one job per prompt', async () => {
    const db = new FakeDb();
    seed(db);
    const { enqueue, d } = deps(db);
    const res = await runAivDispatcher({ ...d, providers: [...d.providers] });

    expect(res).toMatchObject({ status: 'ok', created: 2, existing: 0, skipped: 1, enqueued: 4 });
    expect(enqueue).toHaveBeenCalledTimes(2);
    const runs = db.tables.ai_visibility_runs;
    expect(runs.map((r) => r.site_id).sort()).toEqual(['site-1', 'site-2']);
    expect(runs[0]).toMatchObject({ run_week: '2026-12-21', source: 'cron', samples: 2, calls_total: 8 });
  });

  it('is idempotent within a day', async () => {
    const db = new FakeDb();
    seed(db);
    const { enqueue, d } = deps(db);
    await runAivDispatcher({ ...d, providers: [...d.providers] });
    const again = await runAivDispatcher({ ...d, providers: [...d.providers] });
    expect(again).toMatchObject({ created: 0, existing: 2, enqueued: 0 });
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(db.tables.ai_visibility_runs).toHaveLength(2);
  });

  it('respects the kill switch', async () => {
    process.env.AIV_ENABLED = '';
    const db = new FakeDb();
    seed(db);
    const { enqueue, d } = deps(db);
    const res = await runAivDispatcher({ ...d, providers: [...d.providers] });
    expect(res.status).toBe('disabled');
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('does nothing without configured providers', async () => {
    const db = new FakeDb();
    seed(db);
    const { enqueue, d } = deps(db);
    const res = await runAivDispatcher({ ...d, providers: [] });
    expect(res.status).toBe('no_providers');
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('skips users over their monthly cost cap', async () => {
    const db = new FakeDb({ monthCost: 20 });
    seed(db);
    const { enqueue, d } = deps(db);
    const res = await runAivDispatcher({ ...d, providers: [...d.providers] });
    expect(res.created).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('fails stale runs and retries unsent reports', async () => {
    const db = new FakeDb();
    db.tables.ai_visibility_runs.push(
      { id: 'old', status: 'running', created_at: '2026-12-10T00:00:00Z' },
      { id: 'fresh', status: 'running', created_at: '2026-12-21T01:00:00Z' },
      { id: 'done', status: 'completed', report_sent_at: null, completed_at: '2026-12-20T10:00:00Z', created_at: '2026-12-20T00:00:00Z' }
    );
    const sendReport = jest.fn(async () => 'sent');
    const { d } = deps(db, { sendReport });
    const res = await runAivDispatcher({ ...d, providers: [...d.providers] });
    expect(res.staleFailed).toBe(1);
    expect(db.tables.ai_visibility_runs.find((r) => r.id === 'old')!.status).toBe('failed');
    expect(db.tables.ai_visibility_runs.find((r) => r.id === 'fresh')!.status).toBe('running');
    expect(sendReport).toHaveBeenCalledWith('done');
  });
});
