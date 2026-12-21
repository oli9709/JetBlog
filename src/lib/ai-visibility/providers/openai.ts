import 'server-only';
import OpenAI from 'openai';
import { computeCost } from '../cost';
import { PROVIDER_TIMEOUT_MS } from '../config';
import type { AIVisibilityProvider, AskResult, Lang } from '../types';
import { cleanUrls, systemPromptFor, withTimeout } from './shared';

/** OpenAI Responses API with the built-in web_search tool. */
export class OpenAIProvider implements AIVisibilityProvider {
  readonly name = 'openai' as const;

  isConfigured(): boolean {
    return !!process.env.OPENAI_API_KEY;
  }

  async ask(prompt: string, lang: Lang): Promise<AskResult> {
    const model = process.env.AIV_OPENAI_MODEL || 'gpt-4.1-mini';
    const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: PROVIDER_TIMEOUT_MS, maxRetries: 1 });

    const res = await withTimeout(
      client.responses.create({
        model,
        instructions: systemPromptFor(lang),
        input: prompt,
        tools: [{ type: 'web_search' }],
      }),
      PROVIDER_TIMEOUT_MS,
      'openai'
    );

    const urls: string[] = [];
    let searches = 0;
    for (const item of res.output ?? []) {
      if (item.type === 'web_search_call') searches += 1;
      if (item.type !== 'message') continue;
      for (const part of item.content) {
        if (part.type !== 'output_text') continue;
        for (const a of part.annotations ?? []) {
          if (a.type === 'url_citation') urls.push(a.url);
        }
      }
    }

    const tokensIn = res.usage?.input_tokens ?? 0;
    const tokensOut = res.usage?.output_tokens ?? 0;
    return {
      text: res.output_text ?? '',
      citedUrls: cleanUrls(urls),
      model: res.model ?? model,
      tokensIn,
      tokensOut,
      costUsd: computeCost('openai', tokensIn, tokensOut, Math.max(1, searches)),
    };
  }
}
