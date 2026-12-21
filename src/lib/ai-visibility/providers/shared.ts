import { PROVIDER_TIMEOUT_MS } from '../config';
import type { Lang } from '../types';

const LANG_INSTRUCTION: Record<Lang, string> = {
  uz: "Javobni o'zbek tilida (lotin yozuvida) bering.",
  ru: 'Отвечай на русском языке.',
  en: 'Answer in English.',
};

/**
 * Neutral system prompt: we want the answer a normal user would get, so the
 * brand being measured is never mentioned here.
 */
export function systemPromptFor(lang: Lang): string {
  return `${LANG_INSTRUCTION[lang]} If you recommend specific businesses, services or products, name them clearly and include their websites when known.`;
}

export async function withTimeout<T>(p: Promise<T>, ms = PROVIDER_TIMEOUT_MS, label = 'provider'): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Keep only http(s) URLs, de-duplicated, capped. */
export function cleanUrls(urls: Array<string | null | undefined>, max = 30): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const u of urls) {
    if (!u || typeof u !== 'string') continue;
    let parsed: URL;
    try {
      parsed = new URL(u.trim());
    } catch {
      continue;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    const s = parsed.toString().slice(0, 2000);
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
}
