import 'server-only';
import { Type } from '@google/genai';
import { getGeminiClient, isGeminiConfigured } from '@/lib/API/Services/init/gemini';
import { computeCost } from './cost';
import { PROVIDER_TIMEOUT_MS } from './config';
import { withTimeout } from './providers/shared';
import type { ExtractedBusiness } from './types';

export { detectMentions, matchesAny, normalizeText, hostOf } from './match';

const EXTRACT_SCHEMA = {
  type: Type.OBJECT,
  required: ['businesses'],
  properties: {
    businesses: {
      type: Type.ARRAY,
      maxItems: '15',
      items: {
        type: Type.OBJECT,
        required: ['name'],
        properties: {
          name: { type: Type.STRING, maxLength: '120' },
          url: { type: Type.STRING, maxLength: '300', nullable: true },
        },
      },
    },
  },
};

const SYSTEM = `You extract which businesses, brands, services or products an AI assistant's answer recommends or lists.
Return them in the order they appear in the answer, most prominent first when ambiguous.
Use the names exactly as written in the answer. Include the website if the answer gives one, otherwise null.
Do not add anything that is not in the answer. If none are recommended, return an empty list.`;

export interface ExtractionResult {
  businesses: ExtractedBusiness[];
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
}

/**
 * Step 1 of detection: Gemini JSON-schema extraction of the ordered list of
 * recommended businesses. Returns an empty list (never throws) when Gemini is
 * unavailable; the deterministic matcher then falls back to free-text matching.
 */
export async function extractBusinesses(answerText: string): Promise<ExtractionResult> {
  const empty: ExtractionResult = { businesses: [], tokensIn: 0, tokensOut: 0, costUsd: 0 };
  const text = (answerText ?? '').trim();
  if (!text || !isGeminiConfigured()) return empty;

  try {
    const genai = getGeminiClient();
    const res = await withTimeout(
      genai.models.generateContent({
        model: process.env.AIV_EXTRACT_MODEL || 'gemini-2.5-flash-lite',
        contents: text.slice(0, 12_000),
        config: {
          systemInstruction: SYSTEM,
          temperature: 0,
          maxOutputTokens: 1024,
          responseMimeType: 'application/json',
          responseSchema: EXTRACT_SCHEMA,
          abortSignal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
        },
      }),
      PROVIDER_TIMEOUT_MS,
      'extract'
    );

    const tokensIn = res.usageMetadata?.promptTokenCount ?? 0;
    const tokensOut =
      (res.usageMetadata?.candidatesTokenCount ?? 0) + (res.usageMetadata?.thoughtsTokenCount ?? 0);
    const costUsd = computeCost('extract', tokensIn, tokensOut, 0);

    let parsed: unknown;
    try {
      parsed = JSON.parse((res.text ?? '').trim());
    } catch {
      return { ...empty, tokensIn, tokensOut, costUsd };
    }
    return { businesses: sanitizeBusinesses(parsed), tokensIn, tokensOut, costUsd };
  } catch (err) {
    console.warn('[aiv] extraction failed (non-fatal):', err instanceof Error ? err.message : err);
    return empty;
  }
}

export function sanitizeBusinesses(parsed: unknown): ExtractedBusiness[] {
  const list = (parsed as { businesses?: unknown })?.businesses;
  if (!Array.isArray(list)) return [];
  const out: ExtractedBusiness[] = [];
  for (const item of list.slice(0, 15)) {
    const name = typeof item?.name === 'string' ? item.name.trim().slice(0, 120) : '';
    if (!name) continue;
    const url = typeof item?.url === 'string' && item.url.trim() ? item.url.trim().slice(0, 300) : null;
    out.push({ name, url });
  }
  return out;
}
