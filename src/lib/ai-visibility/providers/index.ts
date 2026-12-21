import 'server-only';
import { enabledProviderNames } from '../config';
import type { AIVisibilityProvider, ProviderName } from '../types';
import { AnthropicProvider } from './anthropic';
import { GeminiProvider } from './gemini';
import { OpenAIProvider } from './openai';
import { PerplexityProvider } from './perplexity';

/** Adapter factory (mirrors src/lib/adapters/index.ts). */
export function getProvider(name: ProviderName): AIVisibilityProvider {
  switch (name) {
    case 'openai':
      return new OpenAIProvider();
    case 'gemini':
      return new GeminiProvider();
    case 'anthropic':
      return new AnthropicProvider();
    case 'perplexity':
      return new PerplexityProvider();
    default: {
      const _exhaustive: never = name;
      throw new Error(`Unknown AI Visibility provider: ${String(_exhaustive)}`);
    }
  }
}

/** Providers listed in AIV_PROVIDERS that also have an API key configured. */
export function getEnabledProviders(): AIVisibilityProvider[] {
  return enabledProviderNames()
    .map(getProvider)
    .filter((p) => p.isConfigured());
}
