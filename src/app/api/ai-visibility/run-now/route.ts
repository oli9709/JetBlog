import 'server-only';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { withRateLimit } from '@/lib/withRateLimit';
import { rateLimiters } from '@/lib/ratelimit';
import { apiError, getAuthedUser, getOwnedSite, limitUser } from '@/lib/ai-visibility/api';
import { hasPaidAddon, isAivEnabled, samplesPerCall, userMonthlyCostCapUsd } from '@/lib/ai-visibility/config';
import { getEnabledProviders } from '@/lib/ai-visibility/providers';
import { enqueuePromptJobs } from '@/lib/ai-visibility/queue';

const Body = z.object({ siteId: z.string().uuid() });

const STATUS_MAP: Record<string, { code: Parameters<typeof apiError>[0]; status: number }> = {
  exists: { code: 'alreadyRan', status: 409 },
  no_brand: { code: 'noBrand', status: 400 },
  no_prompts: { code: 'noPrompts', status: 400 },
  not_allowed: { code: 'notAllowed', status: 403 },
  demo_used: { code: 'demoUsed', status: 403 },
};

/**
 * POST /api/ai-visibility/run-now { siteId }
 * Paid add-on: one manual run per site per day. Everyone else: one demo run
 * ever (3 prompts, 2 providers, 1 sample). Run creation and all limits are
 * enforced in SQL by aiv_create_run() under the caller's own JWT.
 */
export async function POST(req: NextRequest) {
  return withRateLimit(req, rateLimiters.aivRunNow, async () => {
    const auth = await getAuthedUser();
    if (!auth) return apiError('unauthorized', 401);
    if (!isAivEnabled()) return apiError('disabled', 503);
    const limited = await limitUser(rateLimiters.aivRunNow, auth.user.id);
    if (limited) return limited;

    const parsed = Body.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return apiError('invalidBody', 400);
    const site = await getOwnedSite(parsed.data.siteId, auth.user.id);
    if (!site) return apiError('notFound', 404);

    const providers = getEnabledProviders().map((p) => p.name);
    if (providers.length === 0) return apiError('disabled', 503);

    const { data: profile } = await auth.supabase.from('profiles').select('aiv_addon').eq('id', auth.user.id).maybeSingle();
    const paid = hasPaidAddon(profile?.aiv_addon);

    // Month-to-date spend from the user's own runs (RLS-scoped). The worker re-checks per call.
    const monthStart = new Date();
    monthStart.setUTCDate(1);
    monthStart.setUTCHours(0, 0, 0, 0);
    const { data: monthRuns, error: costErr } = await auth.supabase
      .from('ai_visibility_runs')
      .select('cost_usd')
      .gte('created_at', monthStart.toISOString());
    if (costErr) return apiError('server', 500);
    const spent = (monthRuns ?? []).reduce((a: number, r: { cost_usd: number | string }) => a + Number(r.cost_usd ?? 0), 0);
    if (spent >= userMonthlyCostCapUsd()) return apiError('costCap', 403);

    const { data, error } = await auth.supabase.rpc('aiv_create_run', {
      p_site_id: site.id,
      p_trigger: paid ? 'manual' : 'demo',
      p_run_date: null,
      p_providers: providers,
      p_samples: paid ? samplesPerCall() : 1,
    });
    if (error) {
      console.error('[aiv-run-now] aiv_create_run failed', error.message);
      return apiError('server', 500);
    }
    const res = data as { status: string; run_id?: string; prompt_ids?: string[] };
    if (res.status !== 'created' || !res.run_id || !res.prompt_ids?.length) {
      const mapped = STATUS_MAP[res.status] ?? { code: 'server' as const, status: 500 };
      return apiError(mapped.code, mapped.status);
    }

    try {
      await enqueuePromptJobs(res.run_id, res.prompt_ids);
    } catch (err) {
      // The run row exists; the dispatcher's stale sweep closes it if nothing runs.
      console.error('[aiv-run-now] enqueue failed', err instanceof Error ? err.message : err);
      return apiError('server', 502);
    }
    return NextResponse.json({ status: 'queued', runId: res.run_id, demo: !paid }, { status: 202 });
  });
}
