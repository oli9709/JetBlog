import type { SupabaseClient } from '@supabase/supabase-js';
import type {
  AiBrandProfileT,
  AiPromptT,
  AiVisibilityRunT,
} from '@/lib/types/supabase';
import { WORKER_CONCURRENCY, isAivEnabled } from './config';
import { estimateCallCost, getUserCapStatus } from './cost';
import { detectMentions } from './match';
import type { AIVisibilityProvider, ExtractedBusiness, ProviderName } from './types';

/**
 * Worker core for one { run_id, prompt_id } job. Framework-free and fully
 * dependency-injected so it can be unit-tested with mocked providers and DB.
 *
 * Idempotency: answers already stored for (run, prompt, provider, sample) are
 * skipped, and aiv_record_answer() ignores duplicates, so QStash retries or a
 * double delivery never double-count calls_done or double-charge.
 */

export interface WorkerDeps {
  db: SupabaseClient;
  getProvider: (name: ProviderName) => AIVisibilityProvider;
  extract: (answerText: string) => Promise<{ businesses: ExtractedBusiness[]; costUsd: number }>;
  onRunCompleted?: (runId: string) => Promise<void>;
  concurrency?: number;
}

export interface WorkerResult {
  status: 'processed' | 'disabled' | 'not_found' | 'run_closed' | 'invalid_prompt';
  attempted: number;
  skipped: number;
  failed: number;
  completedRun: boolean;
}

type SiteRow = { id: string; user_id: string; url: string | null; public_url?: string | null };

const MAX_ERROR_LEN = 500;

function errorMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.slice(0, MAX_ERROR_LEN) || 'unknown error';
}

async function runPool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await fn(item);
    }
  });
  await Promise.all(workers);
}

export async function processPromptJob(
  job: { run_id: string; prompt_id: string },
  deps: WorkerDeps
): Promise<WorkerResult> {
  const { db } = deps;
  const result: WorkerResult = { status: 'processed', attempted: 0, skipped: 0, failed: 0, completedRun: false };

  if (!isAivEnabled()) return { ...result, status: 'disabled' };

  const { data: run, error: runErr } = await db
    .from('ai_visibility_runs')
    .select('*')
    .eq('id', job.run_id)
    .maybeSingle<AiVisibilityRunT>();
  if (runErr) throw new Error(`load run: ${runErr.message}`);
  if (!run) return { ...result, status: 'not_found' };
  if (run.status === 'completed' || run.status === 'failed') return { ...result, status: 'run_closed' };
  if (!(run.prompt_ids ?? []).includes(job.prompt_id)) return { ...result, status: 'invalid_prompt' };

  const [{ data: prompt, error: pErr }, { data: site, error: sErr }, { data: brand, error: bErr }] = await Promise.all([
    db.from('ai_prompts').select('*').eq('id', job.prompt_id).eq('site_id', run.site_id).maybeSingle<AiPromptT>(),
    db.from('sites').select('id, user_id, url, public_url').eq('id', run.site_id).maybeSingle<SiteRow>(),
    db.from('ai_brand_profiles').select('*').eq('site_id', run.site_id).maybeSingle<AiBrandProfileT>(),
  ]);
  if (pErr || sErr || bErr) throw new Error(`load job context: ${(pErr ?? sErr ?? bErr)!.message}`);
  if (!prompt || !site || !brand) return { ...result, status: 'invalid_prompt' };

  const { data: existing, error: exErr } = await db
    .from('ai_answers')
    .select('provider, sample_index')
    .eq('run_id', run.id)
    .eq('prompt_id', prompt.id);
  if (exErr) throw new Error(`load existing answers: ${exErr.message}`);
  const done = new Set((existing ?? []).map((a: { provider: string; sample_index: number }) => `${a.provider}:${a.sample_index}`));

  const calls: Array<{ provider: ProviderName; sample: number }> = [];
  for (const provider of run.providers) {
    for (let sample = 0; sample < run.samples; sample++) {
      if (done.has(`${provider}:${sample}`)) result.skipped++;
      else calls.push({ provider, sample });
    }
  }
  if (calls.length === 0) return result;

  // Cost cap: month-to-date spend plus what this job has reserved so far.
  const cap = await getUserCapStatus(db, site.user_id);
  let reserved = cap.spentUsd;

  const brandSpec = {
    name: brand.brand_name,
    aliases: brand.aliases ?? [],
    domain: site.public_url || site.url,
  };
  const competitors = (brand.competitors ?? []).map((c) => ({ name: c.name, aliases: c.aliases ?? [] }));

  const record = async (answer: Record<string, unknown>) => {
    const { data, error } = await db.rpc('aiv_record_answer', { p_answer: answer });
    if (error) throw new Error(`aiv_record_answer: ${error.message}`);
    if ((data as { completed_now?: boolean } | null)?.completed_now) result.completedRun = true;
  };

  await runPool(calls, deps.concurrency ?? WORKER_CONCURRENCY, async ({ provider: name, sample }) => {
    const base = { run_id: run.id, prompt_id: prompt.id, provider: name, sample_index: sample };
    result.attempted++;

    const estimate = estimateCallCost(name);
    if (reserved + estimate > cap.capUsd) {
      result.failed++;
      await record({ ...base, error: 'cost_cap_reached' });
      return;
    }
    reserved += estimate;

    const provider = deps.getProvider(name);
    if (!provider.isConfigured()) {
      result.failed++;
      await record({ ...base, error: 'provider_not_configured' });
      return;
    }

    const started = Date.now();
    let answer;
    try {
      answer = await provider.ask(prompt.prompt, prompt.language);
    } catch (err) {
      result.failed++;
      await record({ ...base, error: errorMessage(err), latency_ms: Date.now() - started });
      return;
    }
    const latency = Date.now() - started;

    let extracted: ExtractedBusiness[] = [];
    let extractCost = 0;
    try {
      const ex = await deps.extract(answer.text);
      extracted = ex.businesses;
      extractCost = ex.costUsd;
    } catch (err) {
      console.warn('[aiv-worker] extraction failed (non-fatal):', errorMessage(err));
    }

    const detection = detectMentions({ answerText: answer.text, extracted, brand: brandSpec, competitors });
    const cost = Math.round((answer.costUsd + extractCost) * 1_000_000) / 1_000_000;
    reserved += cost - estimate;

    await record({
      ...base,
      model: answer.model,
      answer_text: answer.text,
      cited_urls: answer.citedUrls,
      brand_mentioned: detection.brandMentioned,
      brand_rank: detection.brandRank,
      competitor_hits: detection.competitorHits,
      extracted: { businesses: extracted },
      tokens_in: answer.tokensIn,
      tokens_out: answer.tokensOut,
      cost_usd: cost,
      latency_ms: latency,
    });
  });

  if (result.completedRun && deps.onRunCompleted) {
    try {
      await deps.onRunCompleted(run.id);
    } catch (err) {
      console.error('[aiv-worker] onRunCompleted failed (non-fatal):', errorMessage(err));
    }
  }

  return result;
}
