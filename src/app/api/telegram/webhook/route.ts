/**
 * POST /api/telegram/webhook — Telegram bot updates.
 *
 * Handles `/start <token>` in a private chat: links that chat to the profile
 * that created the token (profiles.telegram_owner_chat_id) for AI Visibility
 * reports. Register with setWebhook(url, secret_token=TELEGRAM_WEBHOOK_SECRET);
 * every request must carry X-Telegram-Bot-Api-Secret-Token.
 *
 * Uses the service-role client: a secret-authenticated system endpoint like cron.
 */

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { tg } from '@/lib/ai-visibility/i18n';
import { aivServiceClient, safeEqual } from '@/lib/ai-visibility/server-auth';
import { escapeHtml, hashLinkToken, isValidLinkToken, sendTelegramMessage } from '@/lib/ai-visibility/telegram';

export const dynamic = 'force-dynamic';

const Update = z.object({
  message: z
    .object({
      text: z.string().max(4096).optional(),
      chat: z.object({ id: z.number(), type: z.string() }),
      from: z.object({ language_code: z.string().optional() }).optional(),
    })
    .optional(),
});

function langOf(code?: string) {
  const c = (code ?? '').slice(0, 2);
  return c === 'ru' || c === 'uz' ? c : 'en';
}

export async function POST(req: Request) {
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  const header = req.headers.get('x-telegram-bot-api-secret-token') ?? '';
  if (!secret || !safeEqual(header, secret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const parsed = Update.safeParse(await req.json().catch(() => null));
  const msg = parsed.success ? parsed.data.message : undefined;
  // Always 200 for well-authenticated updates so Telegram does not retry.
  if (!msg?.text || msg.chat.type !== 'private') return NextResponse.json({ ok: true });

  const match = msg.text.trim().match(/^\/start(?:@\w+)?(?:\s+(\S+))?$/);
  if (!match) return NextResponse.json({ ok: true });

  const chatId = String(msg.chat.id);
  const lang = langOf(msg.from?.language_code);
  const token = match[1] ?? '';

  if (!token) {
    await sendTelegramMessage(chatId, escapeHtml(tg(lang, 'startHelp')));
    return NextResponse.json({ ok: true });
  }
  if (!isValidLinkToken(token)) {
    await sendTelegramMessage(chatId, escapeHtml(tg(lang, 'linkInvalid')));
    return NextResponse.json({ ok: true });
  }

  try {
    const db = aivServiceClient();
    // Single-use claim: only an unused, unexpired token is consumed.
    const { data: claimed, error } = await db
      .from('aiv_telegram_link_tokens')
      .update({ used_at: new Date().toISOString() })
      .eq('token_hash', hashLinkToken(token))
      .is('used_at', null)
      .gt('expires_at', new Date().toISOString())
      .select('user_id')
      .maybeSingle();
    if (error) throw new Error(error.message);

    if (!claimed) {
      await sendTelegramMessage(chatId, escapeHtml(tg(lang, 'linkInvalid')));
      return NextResponse.json({ ok: true });
    }

    const { error: upErr } = await db
      .from('profiles')
      .update({ telegram_owner_chat_id: chatId })
      .eq('id', claimed.user_id as string);
    if (upErr) throw new Error(upErr.message);

    await sendTelegramMessage(chatId, escapeHtml(tg(lang, 'linked')));
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error('[telegram-webhook] link failed', err instanceof Error ? err.message : err);
    return NextResponse.json({ error: 'Server error' }, { status: 500 });
  }
}
