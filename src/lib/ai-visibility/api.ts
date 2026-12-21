import 'server-only';
import { NextResponse } from 'next/server';
import type { SupabaseClient, User } from '@supabase/supabase-js';
import type { Ratelimit } from '@upstash/ratelimit';
import { SupabaseServerClient } from '@/lib/API/Services/init/supabase';
import { GetSiteById } from '@/lib/API/Database/sites/queries';
import { checkRateLimit } from '@/lib/ratelimit';
import type { SiteT } from '@/lib/types/supabase';

/**
 * Shared helpers for user-facing /api/ai-visibility routes. They use the
 * cookie-scoped (RLS) Supabase client only — never the service role.
 * Error bodies carry a stable `code` the UI maps to AiVisibility.errors.*.
 */

export type ErrorCode =
  | 'unauthorized' | 'notFound' | 'invalidBody' | 'disabled' | 'promptLimit' | 'noBrand'
  | 'noPrompts' | 'notAllowed' | 'demoUsed' | 'alreadyRan' | 'costCap'
  | 'telegramNotConfigured' | 'server' | 'rateLimited';

export function apiError(code: ErrorCode, status: number, extra: Record<string, unknown> = {}) {
  return NextResponse.json({ error: code, code, ...extra }, { status });
}

export async function getAuthedUser(): Promise<{ supabase: SupabaseClient; user: User } | null> {
  const supabase = (await SupabaseServerClient()) as unknown as SupabaseClient;
  const { data, error } = await supabase.auth.getUser();
  if (error || !data.user) return null;
  return { supabase, user: data.user };
}

/** Ownership check via GetSiteById(siteId, userId). Returns null when not owned / missing. */
export async function getOwnedSite(siteId: string, userId: string): Promise<SiteT | null> {
  try {
    const res = await GetSiteById(siteId, userId);
    return res.data && res.data.user_id === userId ? res.data : null;
  } catch {
    return null;
  }
}

/** Per-user limiter (the IP-based withRateLimit wrapper runs first). */
export async function limitUser(limiter: Ratelimit, userId: string): Promise<NextResponse | null> {
  try {
    const { success, retryAfter } = await checkRateLimit(limiter, `user:${userId}`);
    if (success) return null;
    return NextResponse.json(
      { error: 'rateLimited', code: 'rateLimited', retryAfter },
      { status: 429, headers: { 'Retry-After': String(retryAfter ?? 60) } }
    );
  } catch (err) {
    // Fail open on limiter outage; DB constraints still cap run-now and prompt counts.
    console.warn('[aiv] rate limiter unavailable:', err instanceof Error ? err.message : err);
    return null;
  }
}

export function siteUrlOf(site: Pick<SiteT, 'url'> & { public_url?: string | null }): string | null {
  const u = (site.public_url || site.url || '').trim();
  return u || null;
}
