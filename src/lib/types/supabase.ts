import { Session, User } from '@supabase/supabase-js';
import { AuthError } from '@supabase/supabase-js';

export type ProfileT = {
  id: string;
  display_name?: string | null;
  credits_remaining?: number;
  plan?: 'FREE' | 'STARTER' | 'PRO' | 'AGENCY';
  stripe_customer_id?: string | null;
  subscription_id?: string | null;
  onboarding_completed?: boolean;
  /** AI Visibility add-on. Read-only for users (DB trigger); set by admin/billing. */
  aiv_addon?: AivAddonT;
  /** Owner's private Telegram chat for AI Visibility reports. Set only via bot /start linking. */
  telegram_owner_chat_id?: string | null;
  aiv_demo_used_at?: string | null;
};

// ── AI Visibility (GEO) ─────────────────────────────────────────────────────

export type AivAddonT = 'none' | 'standard' | 'agency';
export type AivProviderT = 'openai' | 'gemini' | 'anthropic' | 'perplexity';
export type AivLanguageT = 'uz' | 'ru' | 'en';

export type AiCompetitorT = { name: string; aliases: string[] };

export type AiBrandProfileT = {
  id: string;
  site_id: string;
  brand_name: string;
  aliases: string[];
  competitors: AiCompetitorT[];
  is_enabled: boolean;
  report_day: number; // 0 = Sunday (UTC)
  created_at: string;
  updated_at: string;
};

export type AiPromptT = {
  id: string;
  site_id: string;
  prompt: string;
  language: AivLanguageT;
  is_active: boolean;
  created_at: string;
};

export type AiVisibilityRunT = {
  id: string;
  site_id: string;
  run_week: string;
  source: 'cron' | 'manual' | 'demo';
  status: 'queued' | 'running' | 'completed' | 'failed';
  providers: AivProviderT[];
  samples: number;
  prompt_ids: string[];
  calls_total: number;
  calls_done: number;
  calls_failed: number;
  cost_usd: number;
  is_demo: boolean;
  error?: string | null;
  created_at: string;
  started_at?: string | null;
  completed_at?: string | null;
  report_sent_at?: string | null;
};

export type AiCompetitorHitT = { name: string; rank: number | null };
export type AiExtractedBusinessT = { name: string; url?: string | null };

export type AiAnswerT = {
  id: string;
  run_id: string;
  prompt_id: string;
  provider: AivProviderT;
  model: string | null;
  sample_index: number;
  answer_text: string | null;
  cited_urls: string[];
  brand_mentioned: boolean;
  brand_rank: number | null;
  competitor_hits: AiCompetitorHitT[];
  extracted: { businesses: AiExtractedBusinessT[] } | null;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
  latency_ms: number | null;
  error: string | null;
  created_at: string;
};

export type AiVisibilityScoreT = {
  run_id: string;
  site_id: string;
  run_week: string;
  is_demo: boolean;
  provider: AivProviderT;
  prompt_id: string;
  answers: number;
  mention_rate: number;
  avg_rank: number | null;
  competitor_share: Record<string, number>;
};

export type SubscriptionT = {
  created_at: string | Date | null;
  id: string;
  period_ends_at: string | null;
  period_starts_at: string | null;
  price_id: string;
  status: string;
};

export type PlatformType = 'wordpress' | 'ghost' | 'webhook' | 'webflow';

export type WordPressAdapterConfig = Record<string, never>;
export type GhostAdapterConfig = { apiUrl: string; adminApiKey: string };
export type WebhookAdapterConfig = { endpointUrl: string; secretKey: string };

/**
 * Webflow CMS adapter config
 *
 * adapter_config shape (stored encrypted where noted):
 * {
 *   apiToken:       string   — Webflow Site API Token (AES-256-GCM encrypted)
 *   siteId:         string   — Webflow site ID (from /v2/sites)
 *   collectionId:   string   — CMS Collection ID
 *   collectionSlug: string   — collection URL slug (e.g. 'blog-posts'), for URL construction
 *   siteDomain:     string   — primary domain (e.g. 'example.webflow.io'), for URL construction
 *   fieldMap: {
 *     body:     string   — slug of the RichText field that holds article HTML (REQUIRED)
 *     title?:   string   — slug of a custom PlainText/RichText field for the article title (optional;
 *                          `name` system field is always set from article.title regardless)
 *     summary?: string   — slug of a PlainText field for the SEO meta description
 *     image?:   string   — slug of an Image field for the featured image
 *   }
 * }
 */
export type WebflowFieldMap = {
  body: string;
  title?: string;
  summary?: string;
  image?: string;
};

export type WebflowAdapterConfig = {
  apiToken: string;        // encrypted AES-256-GCM
  siteId: string;
  collectionId: string;
  collectionSlug: string;
  siteDomain: string;
  fieldMap: WebflowFieldMap;
};

export type AdapterConfig =
  | WordPressAdapterConfig
  | GhostAdapterConfig
  | WebhookAdapterConfig
  | WebflowAdapterConfig;

export type SiteT = {
  id: string;
  user_id: string;
  url: string;
  wp_username: string;
  wp_password?: string;       // Shifrlangan (AES-256-GCM) — faqat WordPress uchun
  platform_type: PlatformType;
  adapter_config: AdapterConfig;
  brand_voice: {
    voice_description?: string;
    tone?: string;
    target_audience?: string;
    rules?: string[];
  };
  publish_days: string[];
  publish_time: string;
  is_active: boolean;
  telegram_chat_id?: string | null;
  public_url?: string | null;
  indexnow_key?: string | null;
  default_language?: 'uz' | 'en' | 'ru';
  created_at: string;
};

export type KeywordT = {
  id: string;
  site_id: string;
  keyword: string;
  language: 'uz' | 'ru' | 'en';
  search_volume: number;
  difficulty: number;
  status: 'pending' | 'approved' | 'rejected' | 'completed';
  approved_by_user: boolean;
  article_id?: string | null;
  created_at: string;
};

export type ArticleT = {
  id: string;
  site_id: string;
  keyword_id: string;
  title: string;
  content: string;
  seo_title?: string | null;
  seo_description?: string | null;
  tags?: string[];
  featured_image_url?: string | null;
  wp_post_id?: number | null;
  status: 'draft' | 'scheduled' | 'published' | 'error' | 'queued' | 'generating' | 'imaging' | 'publishing' | 'failed';
  scheduled_for?: string | null;
  published_at?: string | null;
  ai_tokens_used: number;
  error_message?: string | null;
  generation_error?: string | null;
  generation_started_at?: string | null;
  generation_completed_at?: string | null;
  published_url?: string | null;
  created_at: string;
};

export type TSupabaseUserSession =
  | {
      user: User;
      session: Session;
    }
  | {
      user: null;
      session: null;
    };

export interface SupabaseAuthErrorProps {
  error: AuthError;
  data: TSupabaseUserSession;
  email: string;
}

export interface SupbaseAuthError {
  isError: boolean;
}
