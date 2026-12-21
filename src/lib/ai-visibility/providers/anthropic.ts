import 'server-only';
import Anthropic from '@anthropic-ai/sdk';
import { computeCost } from '../cost';
import { PROVIDER_TIMEOUT_MS } from '../config';
import type { AIVisibilityProvider, AskResult, Lang } from '../types';
import { cleanUrls, systemPromptFor, withTimeout } from './shared';

/** Anthropic Messages API with the server-side web search tool. */
export class AnthropicProvider implements AIVisibilityProvider {
  readonly name = 'anthropic' as const;

  isConfigured(): boolean {
    return !!process.env.ANTHROPIC_API_KEY;
  }

  async ask(prompt: string, lang: Lang): Promise<AskResult> {
    const model = process.env.AIV_ANTHROPIC_MODEL || 'claude-haiku-5-5';
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, timeout: PROVIDER_TIMEOUT_MS, maxRetries: 1 });

    const res = await withTimeout(
      client.messages.create({
        model,
        max_tokens: 1500,
        system: systemPromptFor(lang),
        messages: [{ role: 'user', content: prompt }],
        tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }],
      }),
      PROVIDER_TIMEOUT_MS,
      'anthropic'
    );

    const texts: string[] = [];
    const cited: string[] = [];
    const results: string[] = [];
    for (const block of res.content) {
      if (block.type === 'text') {
        texts.push(block.text);
        for (const c of block.citations ?? []) {
          if (c.type === 'web_search_result_location') cited.push(c.url);
        }
      } else if (block.type === 'web_search_tool_result' && Array.isArray(block.content)) {
        for (const r of block.content) results.push(r.url);
      }
    }

    const tokensIn = res.usage.input_tokens ?? 0;
    const tokensOut = res.usage.output_tokens ?? 0;
    const searches = res.usage.server_tool_use?.web_search_requests ?? 0;
    return {
      text: texts.join('').trim(),
      citedUrls: cleanUrls(cited.length ? cited : results),
      model: res.model ?? model,
      tokensIn,
      tokensOut,
      costUsd: computeCost('anthropic', tokensIn, tokensOut, searches),
    };
  }
}
