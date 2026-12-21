import 'server-only';

export interface PromptJob {
  run_id: string;
  prompt_id: string;
}

export function workerUrl(): string {
  const appUrl = (process.env.NEXT_PUBLIC_APP_URL ?? '').replace(/\/$/, '');
  return `${appUrl}/api/cron/ai-visibility/prompt`;
}

/**
 * One queue message per prompt. QStash when QSTASH_TOKEN is set (retries,
 * DLQ, dedup by run+prompt); otherwise fire-and-forget HTTP with CRON_SECRET
 * (local dev), like the autopilot dispatcher.
 */
export async function enqueuePromptJobs(runId: string, promptIds: string[]): Promise<number> {
  const url = workerUrl();
  const qstashToken = process.env.QSTASH_TOKEN;

  if (qstashToken) {
    const { Client } = await import('@upstash/qstash');
    const qstash = new Client({ token: qstashToken });
    await Promise.all(
      promptIds.map((promptId) =>
        qstash.publishJSON({
          url,
          body: { run_id: runId, prompt_id: promptId } satisfies PromptJob,
          retries: 3,
          deduplicationId: `aiv-${runId}-${promptId}`,
        })
      )
    );
    return promptIds.length;
  }

  const secret = process.env.CRON_SECRET;
  if (!secret) throw new Error('CRON_SECRET is required for the direct-HTTP queue fallback');
  for (const promptId of promptIds) {
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ run_id: runId, prompt_id: promptId } satisfies PromptJob),
    }).catch((err) => console.error(`[aiv-queue] fallback HTTP failed run=${runId} prompt=${promptId}:`, err));
  }
  return promptIds.length;
}
