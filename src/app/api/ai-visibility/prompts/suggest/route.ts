import 'server-only';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { withRateLimit } from '@/lib/withRateLimit';
import { rateLimiters } from '@/lib/ratelimit';
import { isGeminiConfigured } from '@/lib/API/Services/init/gemini';
import { apiError, getAuthedUser, getOwnedSite, limitUser, siteUrlOf } from '@/lib/ai-visibility/api';
import { isAivEnabled } from '@/lib/ai-visibility/config';
import { UnsafeUrlError } from '@/lib/ai-visibility/safe-fetch';
import { scanSite, suggestPrompts } from '@/lib/ai-visibility/site-scan';

const Body = z.object({ siteId: z.string().uuid(), language: z.enum(['uz', 'ru', 'en']) });

/** POST /api/ai-visibility/prompts/suggest → up to 10 prompt ideas from the site's homepage. */
export async function POST(req: NextRequest) {
  return withRateLimit(req, rateLimiters.aivSuggest, async () => {
    const auth = await getAuthedUser();
    if (!auth) return apiError('unauthorized', 401);
    if (!isAivEnabled() || !isGeminiConfigured()) return apiError('disabled', 503);
    const limited = await limitUser(rateLimiters.aivSuggest, auth.user.id);
    if (limited) return limited;

    const parsed = Body.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return apiError('invalidBody', 400);
    const site = await getOwnedSite(parsed.data.siteId, auth.user.id);
    if (!site) return apiError('notFound', 404);
    const url = siteUrlOf(site);
    if (!url) return apiError('invalidBody', 400);

    const { data: brand } = await auth.supabase
      .from('ai_brand_profiles')
      .select('brand_name')
      .eq('site_id', site.id)
      .maybeSingle();

    try {
      const scan = await scanSite(url);
      const prompts = await suggestPrompts(scan, parsed.data.language, brand?.brand_name ?? undefined);
      return NextResponse.json({ prompts });
    } catch (err) {
      if (err instanceof UnsafeUrlError) return apiError('invalidBody', 400);
      console.error('[aiv-suggest] failed', err instanceof Error ? err.message : err);
      return apiError('server', 502);
    }
  });
}
