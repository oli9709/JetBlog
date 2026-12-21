import type { AivAddonT, AivLanguageT, AivProviderT } from '@/lib/types/supabase';

export type ProviderName = AivProviderT;
export type Lang = AivLanguageT;
export type Addon = AivAddonT;

export const ALL_PROVIDERS: readonly ProviderName[] = ['openai', 'gemini', 'anthropic', 'perplexity'] as const;

export interface AskResult {
  text: string;
  citedUrls: string[];
  model: string;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
}

export interface AIVisibilityProvider {
  readonly name: ProviderName;
  /** True when the provider's API key is present in env. */
  isConfigured(): boolean;
  ask(prompt: string, lang: Lang): Promise<AskResult>;
}

export interface ExtractedBusiness {
  name: string;
  url?: string | null;
}

export interface CompetitorHit {
  name: string;
  rank: number | null;
}

export interface DetectionResult {
  brandMentioned: boolean;
  brandRank: number | null;
  competitorHits: CompetitorHit[];
}
