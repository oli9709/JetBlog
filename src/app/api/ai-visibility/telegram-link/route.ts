import 'server-only';
import { NextRequest, NextResponse } from 'next/server';
import { withRateLimit } from '@/lib/withRateLimit';
import { rateLimiters } from '@/lib/ratelimit';
import { apiError, getAuthedUser, limitUser } from '@/lib/ai-visibility/api';
import { botUsername, createLinkToken, LINK_TOKEN_TTL_MINUTES } from '@/lib/ai-visibility/telegram';

/**
 * POST /api/ai-visibility/telegram-link → { url, expiresAt }
 * Deep link t.me/<bot>?start=<token>. Only the token's SHA-256 is stored
 * (RLS: users may insert short-lived tokens for themselves only).
 */
export async function POST(req: NextRequest) {
  return withRateLimit(req, rateLimiters.aivTelegramLink, async () => {
    const auth = await getAuthedUser();
    if (!auth) return apiError('unauthorized', 401);
    const limited = await limitUser(rateLimiters.aivTelegramLink, auth.user.id);
    if (limited) return limited;

    const bot = botUsername();
    if (!bot || !process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_WEBHOOK_SECRET) {
      return apiError('telegramNotConfigured', 503);
    }

    const { token, hash } = createLinkToken();
    const expiresAt = new Date(Date.now() + LINK_TOKEN_TTL_MINUTES * 60_000).toISOString();
    const { error } = await auth.supabase
      .from('aiv_telegram_link_tokens')
      .insert({ token_hash: hash, user_id: auth.user.id, expires_at: expiresAt });
    if (error) {
      console.error('[aiv-telegram-link] insert failed', error.message);
      return apiError('server', 500);
    }
    return NextResponse.json({ url: `https://t.me/${bot}?start=${token}`, expiresAt });
  });
}
