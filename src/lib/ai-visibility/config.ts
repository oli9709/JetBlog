import { ALL_PROVIDERS, type Addon, type ProviderName } from './types';

/** Global kill switch: AIV_ENABLED must be "true", "1" or "on". Unset = disabled. */
export function isAivEnabled(): boolean {
  const v = (process.env.AIV_ENABLED ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'on';
}

/** Providers enabled via AIV_PROVIDERS (comma list). Default: openai,gemini. Unknown names are ignored. */
export function enabledProviderNames(): ProviderName[] {
  const raw = process.env.AIV_PROVIDERS ?? 'openai,gemini';
  const seen = new Set<ProviderName>();
  for (const part of raw.split(',')) {
    const p = part.trim().toLowerCase() as ProviderName;
    if ((ALL_PROVIDERS as readonly string[]).includes(p)) seen.add(p);
  }
  return Array.from(seen);
}

/** Samples per prompt × provider for weekly / manual runs (AIV_SAMPLES, default 2, clamped 1..3). */
export function samplesPerCall(): number {
  const n = Number.parseInt(process.env.AIV_SAMPLES ?? '2', 10);
  if (!Number.isFinite(n)) return 2;
  return Math.min(3, Math.max(1, n));
}

/** Per-user monthly provider spend cap in USD (AIV_USER_MONTHLY_COST_CAP_USD, default 15). */
export function userMonthlyCostCapUsd(): number {
  const n = Number.parseFloat(process.env.AIV_USER_MONTHLY_COST_CAP_USD ?? '15');
  return Number.isFinite(n) && n >= 0 ? n : 15;
}

export const PROVIDER_TIMEOUT_MS = 60_000;
export const WORKER_CONCURRENCY = 4;

export interface AddonLimits {
  prompts: number;
  /** Runs the user may start by hand. Demo: once ever; paid: once per site per day. */
  manualRuns: 'once' | 'daily';
  /** Max providers per run (null = all enabled). */
  maxProviders: number | null;
  /** Samples per prompt × provider (null = AIV_SAMPLES). */
  samples: number | null;
  weeklyRuns: boolean;
}

/** Must stay in sync with SQL aiv_prompt_limit() and aiv_create_run(). */
export const ADDON_LIMITS: Record<Addon, AddonLimits> = {
  none: { prompts: 3, manualRuns: 'once', maxProviders: 2, samples: 1, weeklyRuns: false },
  standard: { prompts: 20, manualRuns: 'daily', maxProviders: null, samples: null, weeklyRuns: true },
  agency: { prompts: 50, manualRuns: 'daily', maxProviders: null, samples: null, weeklyRuns: true },
};

export function normalizeAddon(v: unknown): Addon {
  return v === 'standard' || v === 'agency' ? v : 'none';
}

export function limitsFor(addon: unknown): AddonLimits {
  return ADDON_LIMITS[normalizeAddon(addon)];
}

export function hasPaidAddon(addon: unknown): boolean {
  return normalizeAddon(addon) !== 'none';
}
