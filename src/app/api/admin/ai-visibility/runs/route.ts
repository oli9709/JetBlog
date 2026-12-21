import 'server-only';
import { NextRequest, NextResponse } from 'next/server';
import { adminServiceClient, requireAdmin } from '@/lib/API/Services/admin/guard';
import { enabledProviderNames, isAivEnabled, userMonthlyCostCapUsd } from '@/lib/ai-visibility/config';

/** GET /api/admin/ai-visibility/runs?status= — latest 100 runs with status and cost. */
export async function GET(req: NextRequest) {
  const admin = await requireAdmin();
  if (!admin) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

  const status = req.nextUrl.searchParams.get('status');
  const svc = adminServiceClient();
  let q = svc
    .from('ai_visibility_runs')
    .select('id, site_id, run_week, source, status, calls_total, calls_done, calls_failed, cost_usd, is_demo, error, created_at, completed_at, sites(url, user_id)')
    .order('created_at', { ascending: false })
    .limit(100);
  if (status && ['queued', 'running', 'completed', 'failed'].includes(status)) q = q.eq('status', status);

  const { data, error } = await q;
  if (error) return NextResponse.json({ error: 'Query failed' }, { status: 500 });

  const totalCost = (data ?? []).reduce((a, r) => a + Number((r as { cost_usd: number }).cost_usd ?? 0), 0);
  return NextResponse.json({
    enabled: isAivEnabled(),
    providers: enabledProviderNames(),
    monthlyCapUsd: userMonthlyCostCapUsd(),
    runs: data ?? [],
    totalCostUsd: Math.round(totalCost * 1_000_000) / 1_000_000,
  });
}
