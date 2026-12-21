import 'server-only';
import { z } from 'zod';
import { computeCost } from '../cost';
import { PROVIDER_TIMEOUT_MS } from '../config';
import type { AIVisibilityProvider, AskResult, Lang } from '../types';
import { cleanUrls, systemPromptFor, withTimeout } from './shared';

const ENDPOINT = 'https://api.perplexity.ai/chat/completions';

const ResponseSchema = z.object({
  model: z.string().optional(),
  choices: z.array(z.object({ message: z.object({ content: z.string().nullable().optional() }) })).min(1),
  citations: z.array(z.string()).optional(),
  search_results: z.array(z.object({ url: z.string() })).optional(),
  usage: z.object({ prompt_tokens: z.number().optional(), completion_tokens: z.number().optional() }).optional(),
});

/** Perplexity Sonar via its official chat completions API. */
export class PerplexityProvider implements AIVisibilityProvider {
  readonly name = 'perplexity' as const;

  isConfigured(): boolean {
    return !!process.env.PERPLEXITY_API_KEY;
  }

  async ask(prompt: string, lang: Lang): Promise<AskResult> {
    const model = process.env.AIV_PERPLEXITY_MODEL || 'sonar';
    const res = await withTimeout(
      fetch(ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.PERPLEXITY_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: systemPromptFor(lang) },
            { role: 'user', content: prompt },
          ],
        }),
        signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      }),
      PROVIDER_TIMEOUT_MS,
      'perplexity'
    );

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Perplexity ${res.status}: ${body.slice(0, 200)}`);
    }

    const parsed = ResponseSchema.safeParse(await res.json());
    if (!parsed.success) throw new Error('Perplexity: unexpected response shape');
    const data = parsed.data;

    const tokensIn = data.usage?.prompt_tokens ?? 0;
    const tokensOut = data.usage?.completion_tokens ?? 0;
    const urls = data.citations ?? data.search_results?.map((r) => r.url) ?? [];
    return {
      text: data.choices[0].message.content ?? '',
      citedUrls: cleanUrls(urls),
      model: data.model ?? model,
      tokensIn,
      tokensOut,
      costUsd: computeCost('perplexity', tokensIn, tokensOut, 1),
    };
  }
}
