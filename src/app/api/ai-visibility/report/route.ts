import 'server-only';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { withRateLimit } from '@/lib/withRateLimit';
import { rateLimiters } from '@/lib/ratelimit';
import { apiError, getAuthedUser, getOwnedSite } from '@/lib/ai-visibility/api';
import { summarizeAnswers, type AnswerForStats } from '@/lib/ai-visibility/stats';
import type { AiVisibilityRunT, AiVisibilityScoreT } from '@/lib/types/supabase';

const Query = z.object({
  siteId: z.string().uuid(),
  weeks: z.coerce.number().int().min(1).max(52).default(12),
  runId: z.string().uuid().optional(),
  promptId: z.string().uuid().optional(),
});

const PAGE = 1000;

/** Supabase caps rows per request; page through. RLS keeps everything owner-scoped. */
async function fetchAll<T>(
  build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>
): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
    if (!data || data.length < PAGE) break;
    if (from > 50 * PAGE) break; // hard stop
  }
  return out;
}

function weightedRate(rows: AiVisibilityScoreT[]): number | null {
  const total = rows.reduce((a, r) => a + r.answers, 0);
  if (!total) return null;
  return Math.round((rows.reduce((a, r) => a + Number(r.mention_rate) * r.answers, 0) / total) * 10_000) / 10_000;
}

function competitorRates(rows: AiVisibilityScoreT[]): Record<string, number> {
  const total = rows.reduce((a, r) => a + r.answers, 0);
  const acc: Record<string, number> = {};
  if (!total) return acc;
  for (const r of rows) {
    for (const [name, share] of Object.entries(r.competitor_share ?? {})) {
      acc[name] = (acc[name] ?? 0) + Number(share) * r.answers;
    }
  }
  for (const k of Object.keys(acc)) acc[k] = Math.round((acc[k] / total) * 10_000) / 10_000;
  return acc;
}

async function loadAnswers(db: SupabaseClient, runId: string, cols: string) {
  return fetchAll<AnswerForStats & Record<string, unknown>>((from, to) =>
    db.from('ai_answers').select(cols).eq('run_id', runId).range(from, to) as unknown as PromiseLike<{
      data: (AnswerForStats & Record<string, unknown>)[] | null;
      error: { message: string } | null;
    }>
  );
}

/**
 * GET /api/ai-visibility/report?siteId&weeks=12
 *   → runs, 12-week trend (brand + competitors), latest summary vs previous,
 *     per-prompt stats of the latest run, top cited domains.
 * GET /api/ai-visibility/report?siteId&promptId[&runId]
 *   → answers (text + cited sources) for one prompt of a run (default latest).
 */
export async function GET(req: NextRequest) {
  return withRateLimit(req, rateLimiters.aiv, async () => {
    const auth = await getAuthedUser();
    if (!auth) return apiError('unauthorized', 401);
    const parsed = Query.safeParse(Object.fromEntries(req.nextUrl.searchParams.entries()));
    if (!parsed.success) return apiError('invalidBody', 400);
    const { siteId, weeks, runId, promptId } = parsed.data;
    if (!(await getOwnedSite(siteId, auth.user.id))) return apiError('notFound', 404);
    const db = auth.supabase;

    try {
      const since = new Date(Date.now() - weeks * 7 * 24 * 3600 * 1000).toISOString().slice(0, 10);
      const { data: runsData, error: runsErr } = await db
        .from('ai_visibility_runs')
        .select('id, run_week, source, status, calls_total, calls_done, calls_failed, is_demo, created_at, completed_at')
        .eq('site_id', siteId)
        .gte('run_week', since)
        .order('run_week', { ascending: true });
      if (runsErr) throw new Error(runsErr.message);
      const runs = (runsData ?? []) as Partial<AiVisibilityRunT>[];
      const completed = runs.filter((r) => r.status === 'completed');
      const latest = completed[completed.length - 1] ?? null;

      // Detail mode: answers for one prompt.
      if (promptId) {
        const targetRunId = runId ?? latest?.id;
        if (!targetRunId || !runs.some((r) => r.id === targetRunId)) return apiError('notFound', 404);
        const { data, error } = await db
          .from('ai_answers')
          .select('id, provider, model, sample_index, answer_text, cited_urls, brand_mentioned, brand_rank, competitor_hits, error, created_at')
          .eq('run_id', targetRunId)
          .eq('prompt_id', promptId)
          .order('provider')
          .order('sample_index');
        if (error) throw new Error(error.message);
        return NextResponse.json({ runId: targetRunId, promptId, answers: data ?? [] });
      }

      const runIds = runs.map((r) => r.id!).filter(Boolean);
      const scores = runIds.length
        ? await fetchAll<AiVisibilityScoreT>((from, to) =>
            db.from('ai_visibility_scores').select('*').in('run_id', runIds).range(from, to) as unknown as PromiseLike<{
              data: AiVisibilityScoreT[] | null;
              error: { message: string } | null;
            }>
          )
        : [];

      const trend = completed.map((r) => {
        const rows = scores.filter((s) => s.run_id === r.id);
        return {
          runId: r.id,
          runWeek: r.run_week,
          isDemo: r.is_demo,
          mentionRate: weightedRate(rows),
          competitors: competitorRates(rows),
        };
      });

      let latestSummary = null;
      let previousSummary = null;
      let perPrompt: Array<{ promptId: string; mentionRate: number | null; avgRank: number | null; byProvider: Record<string, number> }> = [];
      if (latest?.id) {
        const cols = 'provider, prompt_id, brand_mentioned, brand_rank, competitor_hits, cited_urls, error';
        latestSummary = summarizeAnswers(await loadAnswers(db, latest.id, cols));
        const prev = completed.filter((r) => !r.is_demo && r.id !== latest.id).pop();
        if (prev?.id) previousSummary = summarizeAnswers(await loadAnswers(db, prev.id, cols));

        const latestRows = scores.filter((s) => s.run_id === latest.id);
        const promptIds = Array.from(new Set(latestRows.map((s) => s.prompt_id)));
        perPrompt = promptIds.map((pid) => {
          const rows = latestRows.filter((s) => s.prompt_id === pid);
          const ranked = rows.filter((r) => r.avg_rank !== null);
          return {
            promptId: pid,
            mentionRate: weightedRate(rows),
            avgRank: ranked.length
              ? Math.round((ranked.reduce((a, r) => a + Number(r.avg_rank), 0) / ranked.length) * 100) / 100
              : null,
            byProvider: Object.fromEntries(rows.map((r) => [r.provider, Number(r.mention_rate)])),
          };
        });
      }

      return NextResponse.json({
        runs,
        trend,
        latest: latest ? { runId: latest.id, runWeek: latest.run_week, isDemo: latest.is_demo, summary: latestSummary } : null,
        previous: previousSummary,
        delta:
          latestSummary?.mentionRate != null && previousSummary?.mentionRate != null
            ? Math.round((latestSummary.mentionRate - previousSummary.mentionRate) * 10_000) / 10_000
            : null,
        perPrompt,
        note: 'sampled_measurement',
      });
    } catch (err) {
      console.error('[aiv-report] failed', err instanceof Error ? err.message : err);
      return apiError('server', 500);
    }
  });
}
