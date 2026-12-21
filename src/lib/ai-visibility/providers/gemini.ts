import 'server-only';
import { getGeminiClient, isGeminiConfigured } from '@/lib/API/Services/init/gemini';
import { computeCost } from '../cost';
import { PROVIDER_TIMEOUT_MS } from '../config';
import type { AIVisibilityProvider, AskResult, Lang } from '../types';
import { cleanUrls, systemPromptFor, withTimeout } from './shared';

const DOMAIN_RE = /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i;

/**
 * Grounding chunk URIs are often vertexaisearch redirect links; the source
 * domain is then in `title`. Prefer the real domain so domain stats work.
 */
export function groundingUrl(uri?: string, title?: string): string | undefined {
  if (uri && !/vertexaisearch\.cloud\.google\.com/i.test(uri)) return uri;
  const t = (title ?? '').trim().toLowerCase();
  if (DOMAIN_RE.test(t)) return `https://${t}/`;
  return uri;
}

/** Gemini with Google Search grounding. */
export class GeminiProvider implements AIVisibilityProvider {
  readonly name = 'gemini' as const;

  isConfigured(): boolean {
    return isGeminiConfigured();
  }

  async ask(prompt: string, lang: Lang): Promise<AskResult> {
    const model = process.env.AIV_GEMINI_MODEL || 'gemini-2.5-flash';
    const genai = getGeminiClient();

    const res = await withTimeout(
      genai.models.generateContent({
        model,
        contents: prompt,
        config: {
          systemInstruction: systemPromptFor(lang),
          tools: [{ googleSearch: {} }],
          abortSignal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
        },
      }),
      PROVIDER_TIMEOUT_MS,
      'gemini'
    );

    const chunks = res.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
    const urls = chunks.map((c) => groundingUrl(c.web?.uri, c.web?.title));

    const tokensIn = res.usageMetadata?.promptTokenCount ?? 0;
    const tokensOut =
      (res.usageMetadata?.candidatesTokenCount ?? 0) + (res.usageMetadata?.thoughtsTokenCount ?? 0);
    return {
      text: res.text ?? '',
      citedUrls: cleanUrls(urls),
      model: res.modelVersion ?? model,
      tokensIn,
      tokensOut,
      costUsd: computeCost('gemini', tokensIn, tokensOut, 1),
    };
  }
}
