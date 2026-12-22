import 'server-only';
import { createClient } from '@supabase/supabase-js';

/**
 * Atomic credit reservation and refund (reserve_credit / refund_credit RPCs).
 *
 * The RPCs take any user id and are granted to service_role only, so callers
 * must pass the id of the verified session user, never one from the request.
 */
function creditClient() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/** Takes one credit. Returns false when none is left. Throws if the RPC fails. */
export async function reserveCredit(userId: string): Promise<boolean> {
  const { data, error } = await creditClient().rpc('reserve_credit', { p_user_id: userId });
  if (error) throw new Error(`reserve_credit: ${error.message}`);
  return data === true;
}

/** Gives one credit back. Never throws, so it is safe in error handlers. */
export async function refundCredit(userId: string): Promise<void> {
  try {
    const { error } = await creditClient().rpc('refund_credit', { p_user_id: userId });
    if (error) console.error('[credits] refund_credit failed:', { userId, message: error.message });
  } catch (err) {
    console.error('[credits] refund_credit failed:', { userId, err });
  }
}
