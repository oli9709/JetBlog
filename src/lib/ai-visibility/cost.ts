import type { SupabaseClient } from '@supabase/supabase-js';
import { userMonthlyCostCapUsd } from './config';
import type { ProviderName } from './types';

/**
 * USD prices. inPerM / outPerM = per 1M tokens; perCall = flat fee per request
 * (web search / grounding). Defaults are estimates for the default models and
 * MUST be checked against the providers' current price pages before launch.
 * Override per provider with env AIV_PRICE_<PROVIDER>="inPerM,outPerM,perCall",
 * e.g. AIV_PRICE_OPENAI="0.4,1.6,0.01".
 */
export interface Price {
  inPerM: number;
  outPerM: number;
  perCall: number;
}

const DEFAULT_PRICES: Record<ProviderName | 'extract', Price> = {
  openai: { inPerM: 0.4, outPerM: 1.6, perCall: 0.01 },
  gemini: { inPerM: 0.3, outPerM: 2.5, perCall: 0.035 },
  anthropic: { inPerM: 1, outPerM: 5, perCall: 0.01 },
  perplexity: { inPerM: 1, outPerM: 1, perCall: 0.008 },
  // Gemini JSON extraction of recommended businesses (no search).
  extract: { inPerM: 0.1, outPerM: 0.4, perCall: 0 },
};

export function priceFor(provider: ProviderName | 'extract'): Price {
  const raw = process.env[`AIV_PRICE_${provider.toUpperCase()}`];
  if (raw) {
    const [a, b, c] = raw.split(',').map((x) => Number.parseFloat(x.trim()));
    if ([a, b, c].every((n) => Number.isFinite(n) && n >= 0)) {
      return { inPerM: a, outPerM: b, perCall: c };
    }
  }
  return DEFAULT_PRICES[provider];
}

/** Cost of one call. `calls` = number of billable search/grounding requests (default 1). */
export function computeCost(
  provider: ProviderName | 'extract',
  tokensIn: number,
  tokensOut: number,
  calls = 1
): number {
  const p = priceFor(provider);
  const cost =
    (Math.max(0, tokensIn) / 1_000_000) * p.inPerM +
    (Math.max(0, tokensOut) / 1_000_000) * p.outPerM +
    Math.max(0, calls) * p.perCall;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

/** Rough upper bound for one provider call, used to stop before the cap is crossed. */
export function estimateCallCost(provider: ProviderName): number {
  return computeCost(provider, 2_000, 1_500, 1) + computeCost('extract', 2_000, 400, 0);
}

export interface CapStatus {
  spentUsd: number;
  capUsd: number;
  remainingUsd: number;
  exceeded: boolean;
}

/** Month-to-date AI Visibility spend for a user. Requires a service-role client. */
export async function getUserCapStatus(db: SupabaseClient, userId: string): Promise<CapStatus> {
  const capUsd = userMonthlyCostCapUsd();
  const { data, error } = await db.rpc('aiv_user_month_cost', { p_user_id: userId });
  if (error) throw new Error(`aiv_user_month_cost failed: ${error.message}`);
  const spentUsd = Number(data ?? 0);
  const remainingUsd = Math.max(0, capUsd - spentUsd);
  return { spentUsd, capUsd, remainingUsd, exceeded: spentUsd >= capUsd };
}
