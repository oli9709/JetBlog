import 'server-only';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { withRateLimit } from '@/lib/withRateLimit';
import { rateLimiters } from '@/lib/ratelimit';
import { apiError, getAuthedUser, getOwnedSite, limitUser } from '@/lib/ai-visibility/api';
import { limitsFor } from '@/lib/ai-visibility/config';

const Uuid = z.string().uuid();
const PostBody = z.object({
  siteId: Uuid,
  prompts: z
    .array(
      z.object({
        prompt: z.string().trim().min(3).max(300),
        language: z.enum(['uz', 'ru', 'en']),
      })
    )
    .min(1)
    .max(10),
});

/** Active prompts across all of the user's sites (the limit is per user). */
async function activePromptCount(
  supabase: NonNullable<Awaited<ReturnType<typeof getAuthedUser>>>['supabase']
): Promise<number> {
  // RLS restricts ai_prompts to the caller's own sites.
  const { count, error } = await supabase
    .from('ai_prompts')
    .select('id', { count: 'exact', head: true })
    .eq('is_active', true);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

async function addonLimit(supabase: NonNullable<Awaited<ReturnType<typeof getAuthedUser>>>['supabase'], userId: string) {
  const { data } = await supabase.from('profiles').select('aiv_addon').eq('id', userId).maybeSingle();
  return limitsFor(data?.aiv_addon).prompts;
}

/** GET /api/ai-visibility/prompts?siteId= */
export async function GET(req: NextRequest) {
  return withRateLimit(req, rateLimiters.aiv, async () => {
    const auth = await getAuthedUser();
    if (!auth) return apiError('unauthorized', 401);
    const siteId = req.nextUrl.searchParams.get('siteId') ?? '';
    if (!Uuid.safeParse(siteId).success) return apiError('invalidBody', 400);
    if (!(await getOwnedSite(siteId, auth.user.id))) return apiError('notFound', 404);

    const { data, error } = await auth.supabase
      .from('ai_prompts')
      .select('id, site_id, prompt, language, is_active, created_at')
      .eq('site_id', siteId)
      .eq('is_active', true)
      .order('created_at', { ascending: true });
    if (error) return apiError('server', 500);

    try {
      const [used, limit] = await Promise.all([activePromptCount(auth.supabase), addonLimit(auth.supabase, auth.user.id)]);
      return NextResponse.json({ prompts: data ?? [], used, limit });
    } catch {
      return apiError('server', 500);
    }
  });
}

/** POST /api/ai-visibility/prompts { siteId, prompts: [{ prompt, language }] } */
export async function POST(req: NextRequest) {
  return withRateLimit(req, rateLimiters.aiv, async () => {
    const auth = await getAuthedUser();
    if (!auth) return apiError('unauthorized', 401);
    const limited = await limitUser(rateLimiters.aiv, auth.user.id);
    if (limited) return limited;

    const parsed = PostBody.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return apiError('invalidBody', 400, { details: parsed.error.flatten() });
    const { siteId, prompts } = parsed.data;
    if (!(await getOwnedSite(siteId, auth.user.id))) return apiError('notFound', 404);

    try {
      const [used, limit] = await Promise.all([activePromptCount(auth.supabase), addonLimit(auth.supabase, auth.user.id)]);
      if (used + prompts.length > limit) return apiError('promptLimit', 403, { used, limit });
    } catch {
      return apiError('server', 500);
    }

    // The DB trigger aiv_enforce_prompt_limit is the authoritative (race-safe) check.
    const { data, error } = await auth.supabase
      .from('ai_prompts')
      .insert(prompts.map((p) => ({ site_id: siteId, prompt: p.prompt, language: p.language })))
      .select('id, site_id, prompt, language, is_active, created_at');
    if (error) {
      if (error.message?.includes('AIV_PROMPT_LIMIT')) return apiError('promptLimit', 403);
      console.error('[aiv-prompts] insert failed', error.message);
      return apiError('server', 500);
    }
    return NextResponse.json({ prompts: data ?? [] }, { status: 201 });
  });
}

/**
 * DELETE /api/ai-visibility/prompts?siteId=&id=
 * Soft delete (is_active = false) so past answers and trends keep their prompt.
 */
export async function DELETE(req: NextRequest) {
  return withRateLimit(req, rateLimiters.aiv, async () => {
    const auth = await getAuthedUser();
    if (!auth) return apiError('unauthorized', 401);
    const siteId = req.nextUrl.searchParams.get('siteId') ?? '';
    const id = req.nextUrl.searchParams.get('id') ?? '';
    if (!Uuid.safeParse(siteId).success || !Uuid.safeParse(id).success) return apiError('invalidBody', 400);
    if (!(await getOwnedSite(siteId, auth.user.id))) return apiError('notFound', 404);

    const { data, error } = await auth.supabase
      .from('ai_prompts')
      .update({ is_active: false })
      .eq('id', id)
      .eq('site_id', siteId)
      .select('id');
    if (error) return apiError('server', 500);
    if (!data?.length) return apiError('notFound', 404);
    return NextResponse.json({ success: true });
  });
}
