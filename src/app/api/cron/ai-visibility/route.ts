/**
 * /api/cron/ai-visibility — AI Visibility weekly DISPATCHER.
 *
 * Schedule daily (e.g. Vercel Cron "15 5 * * *"). For every enabled brand
 * profile whose report_day is today (UTC) and whose owner has a paid add-on,
 * it creates the run idempotently (UNIQUE site_id, run_week) and enqueues one
 * job per prompt to /api/cron/ai-visibility/prompt (QStash, or direct HTTP
 * when QSTASH_TOKEN is unset). Calling it twice a day creates nothing new.
 *
 * Auth: Authorization: Bearer <CRON_SECRET>.
 * Kill switch: AIV_ENABLED must be true.
 */

import { NextResponse } from 'next/server';
import { runAivDispatcher } from '@/lib/ai-visibility/dispatch';
import { getEnabledProviders } from '@/lib/ai-visibility/providers';
import { enqueuePromptJobs } from '@/lib/ai-visibility/queue';
import { sendRunReport } from '@/lib/ai-visibility/report';
import { aivServiceClient, isCronAuthorized } from '@/lib/ai-visibility/server-auth';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

async function handle(req: Request) {
  if (!isCronAuthorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const db = aivServiceClient();
    const result = await runAivDispatcher({
      db,
      providers: getEnabledProviders().map((p) => p.name),
      enqueue: enqueuePromptJobs,
      sendReport: (runId) => sendRunReport(db, runId),
    });
    return NextResponse.json({ success: true, processedAt: new Date().toISOString(), ...result });
  } catch (err) {
    console.error('[aiv-dispatcher] error:', err);
    return NextResponse.json({ error: 'Dispatcher error' }, { status: 500 });
  }
}

export const GET = handle;
export const POST = handle;
