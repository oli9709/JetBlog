import 'server-only';
import { createHash, randomBytes } from 'crypto';

const TELEGRAM_API = 'https://api.telegram.org/bot';
export const LINK_TOKEN_TTL_MINUTES = 30;

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** 32 hex chars (128 bit) — fits Telegram's 64-char /start payload limit ([A-Za-z0-9_-]). */
export function createLinkToken(): { token: string; hash: string } {
  const token = randomBytes(16).toString('hex');
  return { token, hash: hashLinkToken(token) };
}

export function hashLinkToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function isValidLinkToken(token: string): boolean {
  return /^[a-f0-9]{32}$/.test(token);
}

export function botUsername(): string | null {
  const u = (process.env.TELEGRAM_BOT_USERNAME ?? '').trim().replace(/^@/, '');
  return /^[A-Za-z0-9_]{5,32}$/.test(u) ? u : null;
}

export async function sendTelegramMessage(chatId: string, html: string): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    console.warn('[aiv-telegram] TELEGRAM_BOT_TOKEN missing');
    return false;
  }
  try {
    const res = await fetch(`${TELEGRAM_API}${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      console.error('[aiv-telegram] sendMessage failed', res.status, (await res.text()).slice(0, 200));
      return false;
    }
    return true;
  } catch (err) {
    console.error('[aiv-telegram] sendMessage error', err instanceof Error ? err.message : err);
    return false;
  }
}
