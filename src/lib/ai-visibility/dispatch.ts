import type { SupabaseClient } from '@supabase/supabase-js';
import { isAivEnabled, normalizeAddon, samplesPerCall, ADDON_LIMITS } from './config';
import { getUserCapStatus } from './cost';
import type { ProviderName } from './types';

/**
 * Weekly dispatcher core (framework-free, DI for tests). Runs daily; picks the
 * brand profiles whose report_day is today (UTC) and whose owner has a paid
 * add-on, creates the run idempotently via aiv_create_run, and enqueues one
 * job per prompt. A second call on the same day creates nothing new.
 */

export interface DispatchDeps {
  db: SupabaseClient; // service role
  providers: ProviderName[]; // enabled AND configured
  enqueue: (runId: string, promptIds: string[]) => Promise<number>;
  /** Retries reports whose send failed when the run completed (optional). */
  sendReport?: (runId: string) => Promise<unknown>;
  now?: Date;
}

export interface DispatchResult {
  status: 'ok' | 'disabled' | 'no_providers';
  created: number;
  existing: number;
  skipped: number;
  enqueued: number;
  staleFailed: number;
  reportsRetried: number;
}

const STALE_AFTER_MS = 2 * 24 * 60 * 60 * 1000;

type BrandRow = { site_id: string; sites: { user_id: string; is_active: boolean } | null };

export async function runAivDispatcher(deps: DispatchDeps): Promise<DispatchResult> {
  const { db } = deps;
  const now = deps.now ?? new Date();
  const result: DispatchResult = { status: 'ok', created: 0, existing: 0, skipped: 0, enqueued: 0, staleFailed: 0, reportsRetried: 0 };

  if (!isAivEnabled()) return { ...result, status: 'disabled' };

  // Close runs stuck for > 2 days (lost queue messages) so reports and the UI do not hang.
  const staleBefore = new Date(now.getTime() - STALE_AFTER_MS).toISOString();
  const { data: stale, error: staleErr } = await db
    .from('ai_visibility_runs')
    .update({ status: 'failed', error: 'stale: not all calls finished', completed_at: now.toISOString() })
    .in('status', ['queued', 'running'])
    .lt('created_at', staleBefore)
    .select('id');
  if (staleErr) throw new Error(`stale sweep: ${staleErr.message}`);
  result.staleFailed = stale?.length ?? 0;

  if (deps.sendReport) {
    const { data: unsent } = await db
      .from('ai_visibility_runs')
      .select('id')
      .eq('status', 'completed')
      .is('report_sent_at', null)
      .gte('completed_at', staleBefore)
      .limit(50);
    for (const r of unsent ?? []) {
      try {
        await deps.sendReport(r.id as string);
        result.reportsRetried++;
      } catch (err) {
        console.warn('[aiv-dispatcher] report retry failed', err instanceof Error ? err.message : err);
      }
    }
  }

  if (deps.providers.length === 0) return { ...result, status: 'no_providers' };

  const { data: brands, error: bErr } = await db
    .from('ai_brand_profiles')
    .select('site_id, sites!inner(user_id, is_active)')
    .eq('is_enabled', true)
    .eq('report_day', now.getUTCDay());
  if (bErr) throw new Error(`load brand profiles: ${bErr.message}`);

  const rows = ((brands ?? []) as unknown as BrandRow[]).filter((b) => b.sites?.is_active);
  if (rows.length === 0) return result;

  const userIds = Array.from(new Set(rows.map((r) => r.sites!.user_id)));
  const { data: profiles, error: pErr } = await db.from('profiles').select('id, aiv_addon').in('id', userIds);
  if (pErr) throw new Error(`load profiles: ${pErr.message}`);
  const addonByUser = new Map((profiles ?? []).map((p: { id: string; aiv_addon: string }) => [p.id, normalizeAddon(p.aiv_addon)]));

  const runDate = now.toISOString().slice(0, 10);
  const capExceeded = new Map<string, boolean>();

  for (const row of rows) {
    const userId = row.sites!.user_id;
    const addon = addonByUser.get(userId) ?? 'none';
    if (!ADDON_LIMITS[addon].weeklyRuns) {
      result.skipped++;
      continue;
    }

    if (!capExceeded.has(userId)) {
      const cap = await getUserCapStatus(db, userId);
      capExceeded.set(userId, cap.exceeded);
    }
    if (capExceeded.get(userId)) {
      result.skipped++;
      continue;
    }

    const { data, error } = await db.rpc('aiv_create_run', {
      p_site_id: row.site_id,
      p_trigger: 'cron',
      p_run_date: runDate,
      p_providers: deps.providers,
      p_samples: samplesPerCall(),
    });
    if (error) throw new Error(`aiv_create_run(${row.site_id}): ${error.message}`);
    const res = data as { status: string; run_id?: string; prompt_ids?: string[] };

    if (res.status === 'created' && res.run_id && res.prompt_ids?.length) {
      result.created++;
      result.enqueued += await deps.enqueue(res.run_id, res.prompt_ids);
    } else if (res.status === 'exists') {
      result.existing++;
    } else {
      result.skipped++;
    }
  }

  return result;
}
