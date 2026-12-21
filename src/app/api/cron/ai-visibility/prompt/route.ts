/**
 * /api/cron/ai-visibility/prompt — AI Visibility WORKER (one run × one prompt).
 *
 * Asks every provider of the run × samples (concurrency 4), skipping answers
 * already stored, records failures as answers with `error` (the run never
 * fails because of one call), increments calls_done atomically through
 * aiv_record_answer(), and the job that completes the run sends the report.
 *
 * Auth: QStash signature when signing keys are set, else Bearer CRON_SECRET.
 * Retry semantics: 200 = done (incl. permanent problems), 5xx = QStash retries
 * (only DB errors throw; retries are idempotent).
 */

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { extractBusinesses } from '@/lib/ai-visibility/detect';
import { getProvider } from '@/lib/ai-visibility/providers';
import { sendRunReport } from '@/lib/ai-visibility/report';
import { aivServiceClient, authorizeWorkerRequest } from '@/lib/ai-visibility/server-auth';
import { processPromptJob } from '@/lib/ai-visibility/worker';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const Body = z.object({ run_id: z.string().uuid(), prompt_id: z.string().uuid() });

export async function POST(req: Request): Promise<Response> {
  const { ok, rawBody } = await authorizeWorkerRequest(req);
  if (!ok) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
  }
  const parsed = Body.safeParse(json);
  if (!parsed.success) return NextResponse.json({ error: 'Invalid body' }, { status: 400 });

  // zod infers optional keys while tsconfig has strict: false; both are validated uuids here.
  const job = parsed.data as { run_id: string; prompt_id: string };
  const db = aivServiceClient();
  try {
    const result = await processPromptJob(job, {
      db,
      getProvider,
      extract: extractBusinesses,
      onRunCompleted: async (runId) => {
        await sendRunReport(db, runId);
      },
    });
    return NextResponse.json({ success: true, ...job, ...result });
  } catch (err) {
    console.error(`[aiv-worker] run=${job.run_id} prompt=${job.prompt_id} error:`, err);
    return NextResponse.json({ error: 'Worker error' }, { status: 500 });
  }
}
