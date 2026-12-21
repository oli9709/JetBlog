import { describe, it, expect, jest, afterEach } from '@jest/globals';
import {
  ADDON_LIMITS,
  enabledProviderNames,
  hasPaidAddon,
  isAivEnabled,
  limitsFor,
  normalizeAddon,
  samplesPerCall,
  userMonthlyCostCapUsd,
} from '../config';
import { computeCost, estimateCallCost, getUserCapStatus, priceFor } from '../cost';
import type { SupabaseClient } from '@supabase/supabase-js';

const ENV = { ...process.env };
afterEach(() => {
  process.env = { ...ENV };
});

describe('add-on limits', () => {
  it('match the spec: demo 3 / standard 20 / agency 50', () => {
    expect(ADDON_LIMITS.none).toEqual({ prompts: 3, manualRuns: 'once', maxProviders: 2, samples: 1, weeklyRuns: false });
    expect(ADDON_LIMITS.standard.prompts).toBe(20);
    expect(ADDON_LIMITS.agency.prompts).toBe(50);
    expect(ADDON_LIMITS.standard.weeklyRuns && ADDON_LIMITS.agency.weeklyRuns).toBe(true);
  });

  it.each([
    ['standard', 'standard'],
    ['agency', 'agency'],
    ['none', 'none'],
    ['AGENCY', 'none'],
    [null, 'none'],
    [undefined, 'none'],
    ['pro', 'none'],
  ])('normalizeAddon(%p) → %s', (input, out) => {
    expect(normalizeAddon(input)).toBe(out);
  });

  it('unknown add-on values get demo limits and are not paid', () => {
    expect(limitsFor('gold').prompts).toBe(3);
    expect(hasPaidAddon('gold')).toBe(false);
    expect(hasPaidAddon('standard')).toBe(true);
  });
});

describe('env config', () => {
  it('kill switch is off unless explicitly enabled', () => {
    delete process.env.AIV_ENABLED;
    expect(isAivEnabled()).toBe(false);
    process.env.AIV_ENABLED = 'false';
    expect(isAivEnabled()).toBe(false);
    process.env.AIV_ENABLED = 'TRUE';
    expect(isAivEnabled()).toBe(true);
  });

  it('providers default to openai,gemini; unknown and duplicate names dropped', () => {
    delete process.env.AIV_PROVIDERS;
    expect(enabledProviderNames()).toEqual(['openai', 'gemini']);
    process.env.AIV_PROVIDERS = ' Perplexity, anthropic,foo,anthropic ';
    expect(enabledProviderNames()).toEqual(['perplexity', 'anthropic']);
  });

  it('samples default 2, clamped to 1..3', () => {
    delete process.env.AIV_SAMPLES;
    expect(samplesPerCall()).toBe(2);
    process.env.AIV_SAMPLES = '9';
    expect(samplesPerCall()).toBe(3);
    process.env.AIV_SAMPLES = '0';
    expect(samplesPerCall()).toBe(1);
    process.env.AIV_SAMPLES = 'x';
    expect(samplesPerCall()).toBe(2);
  });

  it('monthly cap defaults to 15', () => {
    delete process.env.AIV_USER_MONTHLY_COST_CAP_USD;
    expect(userMonthlyCostCapUsd()).toBe(15);
    process.env.AIV_USER_MONTHLY_COST_CAP_USD = '-1';
    expect(userMonthlyCostCapUsd()).toBe(15);
    process.env.AIV_USER_MONTHLY_COST_CAP_USD = '3.5';
    expect(userMonthlyCostCapUsd()).toBe(3.5);
  });
});

describe('cost', () => {
  it('computes tokens + per-call fee', () => {
    process.env.AIV_PRICE_OPENAI = '1,2,0.01';
    expect(priceFor('openai')).toEqual({ inPerM: 1, outPerM: 2, perCall: 0.01 });
    expect(computeCost('openai', 1_000_000, 500_000, 2)).toBeCloseTo(1 + 1 + 0.02, 6);
  });

  it('ignores malformed price overrides', () => {
    process.env.AIV_PRICE_GEMINI = 'cheap';
    expect(priceFor('gemini').perCall).toBeGreaterThan(0);
  });

  it('estimate is positive for every provider', () => {
    for (const p of ['openai', 'gemini', 'anthropic', 'perplexity'] as const) expect(estimateCallCost(p)).toBeGreaterThan(0);
  });

  it('cap status uses the month-to-date RPC', async () => {
    process.env.AIV_USER_MONTHLY_COST_CAP_USD = '10';
    const rpc = jest.fn(async () => ({ data: '12.5', error: null }));
    const s = await getUserCapStatus({ rpc } as unknown as SupabaseClient, 'u1');
    expect(rpc).toHaveBeenCalledWith('aiv_user_month_cost', { p_user_id: 'u1' });
    expect(s).toEqual({ spentUsd: 12.5, capUsd: 10, remainingUsd: 0, exceeded: true });
  });

  it('cap status throws on RPC error (worker retries)', async () => {
    const rpc = jest.fn(async () => ({ data: null, error: { message: 'boom' } }));
    await expect(getUserCapStatus({ rpc } as unknown as SupabaseClient, 'u1')).rejects.toThrow('boom');
  });
});
