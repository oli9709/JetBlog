import 'server-only';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { withRateLimit } from '@/lib/withRateLimit';
import { rateLimiters } from '@/lib/ratelimit';
import { apiError, getAuthedUser, getOwnedSite, limitUser } from '@/lib/ai-visibility/api';
import { limitsFor, normalizeAddon, isAivEnabled } from '@/lib/ai-visibility/config';

const Name = z.string().trim().min(1).max(100);
const Aliases = z.array(Name).max(10).default([]);

const PutBody = z.object({
  siteId: z.string().uuid(),
  brand_name: Name,
  aliases: Aliases,
  competitors: z.array(z.object({ name: Name, aliases: Aliases })).max(5).default([]),
  is_enabled: z.boolean().optional(),
  report_day: z.number().int().min(0).max(6).optional(),
});

/** GET /api/ai-visibility/brand?siteId= → brand profile (or null) + add-on info. */
export async function GET(req: NextRequest) {
  return withRateLimit(req, rateLimiters.aiv, async () => {
    const auth = await getAuthedUser();
    if (!auth) return apiError('unauthorized', 401);
    const siteId = req.nextUrl.searchParams.get('siteId') ?? '';
    if (!z.string().uuid().safeParse(siteId).success) return apiError('invalidBody', 400);
    if (!(await getOwnedSite(siteId, auth.user.id))) return apiError('notFound', 404);

    const [{ data: brand, error }, { data: profile }] = await Promise.all([
      auth.supabase.from('ai_brand_profiles').select('*').eq('site_id', siteId).maybeSingle(),
      auth.supabase
        .from('profiles')
        .select('aiv_addon, aiv_demo_used_at, telegram_owner_chat_id')
        .eq('id', auth.user.id)
        .maybeSingle(),
    ]);
    if (error) return apiError('server', 500);

    const addon = normalizeAddon(profile?.aiv_addon);
    return NextResponse.json({
      brand: brand ?? null,
      addon,
      limits: limitsFor(addon),
      demoUsed: !!profile?.aiv_demo_used_at,
      telegramLinked: !!profile?.telegram_owner_chat_id,
      enabled: isAivEnabled(),
    });
  });
}

/** PUT /api/ai-visibility/brand → upsert the site's brand profile (RLS-scoped). */
export async function PUT(req: NextRequest) {
  return withRateLimit(req, rateLimiters.aiv, async () => {
    const auth = await getAuthedUser();
    if (!auth) return apiError('unauthorized', 401);
    const limited = await limitUser(rateLimiters.aiv, auth.user.id);
    if (limited) return limited;

    const parsed = PutBody.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return apiError('invalidBody', 400, { details: parsed.error.flatten() });
    const { siteId, ...fields } = parsed.data;
    if (!(await getOwnedSite(siteId, auth.user.id))) return apiError('notFound', 404);

    const { data, error } = await auth.supabase
      .from('ai_brand_profiles')
      .upsert(
        {
          site_id: siteId,
          brand_name: fields.brand_name,
          aliases: fields.aliases,
          competitors: fields.competitors,
          ...(fields.is_enabled !== undefined ? { is_enabled: fields.is_enabled } : {}),
          ...(fields.report_day !== undefined ? { report_day: fields.report_day } : {}),
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'site_id' }
      )
      .select('*')
      .single();
    if (error) {
      console.error('[aiv-brand] upsert failed', error.message);
      return apiError('server', 500);
    }
    return NextResponse.json({ brand: data });
  });
}
