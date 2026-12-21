import 'server-only';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { timingSafeEqual } from 'crypto';

/**
 * Service-role client. Only for the AI Visibility cron dispatcher, the worker,
 * the Telegram webhook and admin routes — never for user-facing routes.
 */
export function aivServiceClient(): SupabaseClient {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/** Authorization: Bearer <CRON_SECRET>. No query-string secret (it ends up in logs). */
export function isCronAuthorized(req: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const header = req.headers.get('authorization') ?? '';
  return safeEqual(header, `Bearer ${secret}`);
}

export function qstashSigningConfigured(): boolean {
  return !!(process.env.QSTASH_CURRENT_SIGNING_KEY && process.env.QSTASH_NEXT_SIGNING_KEY);
}

/**
 * Worker auth: QStash signature when signing keys are configured, otherwise
 * Bearer CRON_SECRET (local dev / direct-HTTP fallback). Returns the raw body.
 */
export async function authorizeWorkerRequest(req: Request): Promise<{ ok: boolean; rawBody: string }> {
  const rawBody = await req.text();
  if (qstashSigningConfigured()) {
    const signature = req.headers.get('upstash-signature') ?? '';
    if (!signature) return { ok: false, rawBody };
    try {
      const { Receiver } = await import('@upstash/qstash');
      const receiver = new Receiver({
        currentSigningKey: process.env.QSTASH_CURRENT_SIGNING_KEY!,
        nextSigningKey: process.env.QSTASH_NEXT_SIGNING_KEY!,
      });
      await receiver.verify({ signature, body: rawBody });
      return { ok: true, rawBody };
    } catch {
      return { ok: false, rawBody };
    }
  }
  return { ok: isCronAuthorized(req), rawBody };
}
