import { NextRequest, NextResponse } from 'next/server';
import type { Ratelimit } from '@upstash/ratelimit';
import { SupabaseServerClient } from '@/lib/API/Services/init/supabase';
import { checkRateLimit } from './ratelimit';

/**
 * Key for the limiter: the verified session user, otherwise the client IP.
 * Never use a header the client can set freely (such as x-user-id): a new value
 * per request would give a new bucket per request.
 */
async function rateLimitKey(req: NextRequest): Promise<string> {
  try {
    const supabase = await SupabaseServerClient();
    const { data } = await supabase.auth.getUser();
    if (data.user) return `user:${data.user.id}`;
  } catch {
    // Auth unavailable: fall back to the IP
  }
  // Last entry: added by the proxy closest to us. Earlier ones can be forged.
  const ip = req.headers.get('x-forwarded-for')?.split(',').pop()?.trim();
  return ip ? `ip:${ip}` : 'anonymous';
}

/** Rate limit wrapper — har bir API route da takrorlanishni oldini oladi. */
export async function withRateLimit(
  req: NextRequest,
  limiter: Ratelimit,
  handler: () => Promise<NextResponse>
): Promise<NextResponse> {
  const { success, retryAfter } = await checkRateLimit(limiter, await rateLimitKey(req));

  if (!success) {
    return NextResponse.json(
      { error: 'Too many requests. Iltimos, biroz kuting.', code: 'rateLimited', retryAfter },
      {
        status: 429,
        headers: { 'Retry-After': String(retryAfter) },
      }
    );
  }

  return handler();
}
