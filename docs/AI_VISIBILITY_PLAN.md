# AI Visibility (GEO) — implementation spec

Source of truth for the feature. Full write-up with diagrams: https://claude.ai/artifact/U9Qi5kBEJrRkqENnM5gpDt

Goal: measure, then improve, how often ChatGPT / Gemini / Claude / Perplexity recommend a customer's business when people ask them questions. Sold as a separate add-on.

## Ground rules
- Work on branch `feature/ai-visibility`. Commit after each task. Never push. No `Co-Authored-By` or other Claude attribution in commit messages.
- Reuse existing patterns: adapter factory (`src/lib/adapters/`), cron dispatcher → QStash → worker (`src/app/api/cron/route.ts`, `src/app/api/cron/site/route.ts`), Gemini JSON mode (`src/app/api/brand-voice/scan/route.ts`, `src/lib/API/Services/init/gemini.ts`), `withRateLimit` + `rateLimiters`, `GetSiteById(siteId, userId)` ownership check, service-role client only in cron/workers.
- Only official provider APIs. No scraping of consumer apps.
- No real API calls in tests: mock providers. No secrets in code; all keys from env.
- i18n: every user-facing string in `src/messages/{uz,ru,en}.json`.
- Must pass: `npx tsc --noEmit`, `npm run lint`, `npx jest` (for new tests).

## Decisions
| Topic | Decision |
|---|---|
| Phase 0 | Leaked Supabase service-role key must be rotated by the repo owner before deploy. Code work may proceed; nothing ships before rotation. |
| Providers | Adapters for all 4. Enabled via `AIV_PROVIDERS` (default `openai,gemini`). |
| Samples | `AIV_SAMPLES` default 2. |
| Pricing | Add-on: `standard` $29/mo (20 prompts), `agency` $79/mo (50 prompts). Every plan: free demo, 3 prompts, 1 run, 2 providers, 1 sample. Stored in `profiles.aiv_addon` ('none' \| 'standard' \| 'agency'). PayPal plan wiring for the add-on is out of scope; admin can set `aiv_addon` manually. |
| Telegram report | To owner's private chat: `profiles.telegram_owner_chat_id`, linked via `t.me/<bot>?start=<token>` deep link (token table or signed token). |
| Kill switch | `AIV_ENABLED` env flag; per-user monthly cost cap `AIV_USER_MONTHLY_COST_CAP_USD` (default 15). |

## Phase 1 — Tracker MVP

### Database (one migration `supabase/migrations/20261222000000_ai_visibility.sql`)
- `ai_brand_profiles`: `site_id` unique FK sites, `brand_name`, `aliases text[]`, `competitors jsonb` (`[{name, aliases[]}]`, max 5), `is_enabled bool`, `report_day smallint`, timestamps.
- `ai_prompts`: `id`, `site_id`, `prompt text` (≤ 300 chars), `language` ('uz'|'ru'|'en'), `is_active`, `created_at`.
- `ai_visibility_runs`: `id`, `site_id`, `run_week date`, `status` (queued|running|completed|failed), `calls_total`, `calls_done`, `calls_failed`, `cost_usd numeric`, `started_at`, `completed_at`, `is_demo bool`; UNIQUE(`site_id`, `run_week`).
- `ai_answers`: `id`, `run_id`, `prompt_id`, `provider`, `model`, `sample_index`, `answer_text`, `cited_urls text[]`, `brand_mentioned bool`, `brand_rank int`, `competitor_hits jsonb`, `extracted jsonb`, `tokens_in`, `tokens_out`, `cost_usd`, `latency_ms`, `error`, `created_at`; UNIQUE(`run_id`, `prompt_id`, `provider`, `sample_index`).
- `profiles`: add `telegram_owner_chat_id text`, `aiv_addon text default 'none'` with check constraint.
- View `ai_visibility_scores` (security_invoker): by run/provider/prompt → `mention_rate`, `avg_rank`, per-competitor share of voice. Failed answers (error not null) excluded.
- RLS: owner reads all four via `sites.user_id = auth.uid()`; owner writes `ai_brand_profiles`, `ai_prompts`; only service_role writes runs/answers. Users must NOT be able to change `aiv_addon` themselves (check existing profiles policies; protect the column).
- Retention: pg_cron job nulls `answer_text` older than 180 days (follow `20260517000700_cron.sql` style).
- Update `supabase/types.ts` / `src/lib/types/supabase.ts`.

### Backend (`src/lib/ai-visibility/`)
- `providers/{openai,gemini,anthropic,perplexity}.ts` implementing:
  `ask(prompt, lang) → { text, citedUrls, model, tokensIn, tokensOut, costUsd }`, web search enabled (OpenAI Responses API web search tool; Gemini Google Search grounding; Anthropic Messages web search tool; Perplexity Sonar via fetch). Model names from env (`AIV_OPENAI_MODEL`, …). Timeout 60 s each. `providers/index.ts` factory reads `AIV_PROVIDERS`.
- `detect.ts`: (1) Gemini JSON-schema extraction of the ordered list of recommended businesses `[{name, url?}]`; (2) deterministic matcher vs brand/competitor aliases + site domain. Normalization: lowercase, apostrophe variants (ʻ ' ’ ` ‘), Uzbek Latin↔Cyrillic transliteration, strip common Uzbek/Russian suffixes, domain match. Output `brand_mentioned`, `brand_rank`, `competitor_hits`. Pure matcher must be unit-tested heavily (≥ 30 cases incl. Uzbek suffixes like "Smile Dentga", "Klinikamizni", Cyrillic).
- `cost.ts`: per-provider price table from env/config; cap enforcement.
- Cron: `src/app/api/cron/ai-visibility/route.ts` (dispatcher, CRON_SECRET, creates run rows idempotently, one QStash message per active prompt `{run_id, prompt_id}`, direct-HTTP fallback like existing dispatcher) and `src/app/api/cron/ai-visibility/prompt/route.ts` (worker, QStash signature or Bearer fallback, `maxDuration = 300`, enabled providers × samples with concurrency 4, skip already-stored answers, record errors without failing the run, increment `calls_done` atomically via RPC, last one marks run completed and triggers report).
- Telegram: `src/lib/ai-visibility/report.ts` builds the weekly summary (mention rate, delta vs last week, top competitor, top cited domains) and sends to `telegram_owner_chat_id`. Bot `/start <token>` handler linking chat id to profile (find existing telegram webhook handling, extend it or add `src/app/api/telegram/webhook/route.ts`; verify Telegram secret token header).
- API routes (all `withRateLimit` + ownership check + add-on limit checks):
  - `GET/PUT /api/ai-visibility/brand`
  - `GET/POST/DELETE /api/ai-visibility/prompts` (limit by add-on)
  - `POST /api/ai-visibility/prompts/suggest` (10 suggestions from the site scan; reuse brand-scan logic)
  - `GET /api/ai-visibility/report?siteId&weeks=12`
  - `POST /api/ai-visibility/run-now` (add-on owners, 1/day; demo run once for everyone)
  - `POST /api/ai-visibility/telegram-link` (returns deep link)
- Admin: list runs with status and cost; global kill switch respected.

### Frontend
- `src/app/[locale]/dashboard/ai-visibility/page.tsx`, nav entry in `src/lib/config/dashboard.ts`.
- Sections: setup card (brand, aliases, competitors, prompt suggestions), headline mention rate + weekly delta, per-provider rates, 12-week Recharts trend (brand + competitors), prompts table (click → answers + cited sources), top 10 cited domains, Telegram connect button, empty state ("first check on Monday" + run-now/demo button).
- Use existing UI kit (`src/components/ui/*`). Note in UI that results are a sampled measurement.

### Phase 1 done when
Migration applies cleanly (`supabase db reset` if the CLI works locally; otherwise SQL reviewed), tsc/lint/jest pass, matcher tests pass, dispatcher+worker covered by tests with mocked providers and Supabase.

## Phase 2 — AI-ready content & technical audit
- Generator mode "AI-ready": answer-first intro, FAQ section, comparison table, concrete facts (price, address, hours from brand profile), JSON-LD (`FAQPage`, `LocalBusiness`/`Organization`) injected on publish where the adapter supports it (WordPress: in content as `<script type="application/ld+json">`; others: skip or field map). Toggle per site.
- Audit endpoint `POST /api/ai-visibility/audit`: fetch site homepage + robots.txt (+ `llms.txt` presence), check AI crawlers not blocked (GPTBot, OAI-SearchBot, ChatGPT-User, PerplexityBot, ClaudeBot, Claude-SearchBot, Google-Extended), schema.org presence, NAP consistency vs brand profile, title/meta. SSRF-safe fetch (block private IPs, redirects limited, size/time limits). Results stored (`ai_site_audits`) and shown as a checklist with fixes.
- Never generate mass variants of the same page.

## Phase 3 — Source recommendations
- Aggregate `cited_urls` by domain per site; classify domains (directory/maps, review site, listicle/media, forum, competitor site, own site) via a small rules table + Gemini fallback.
- Recommendations: "competitors are cited from X but you are not there" → actionable list (Google Business Profile, Yandex Maps, 2GIS, industry directories, media). Track status (todo/done) per recommendation in `ai_source_recommendations`.
- Shown as a section on the AI Visibility page and in the weekly Telegram report (top 3).

## Phase D — Design bug fixes and upgrade (whole app)
User request: fix existing design bugs and upgrade the design, staying consistent with the current look (Tailwind + Radix kit in `src/components/ui`, `src/styles/globals.css`, `tailwind.config.ts`, ThemeProvider dark/light, fonts in `src/styles/fonts.ts`).
1. Audit first, list findings in `docs/DESIGN_AUDIT.md` (page · bug · severity · fix): marketing (landing, pricing, FAQ, docs, blog, terms/privacy), auth pages, dashboard (main, connections, keywords, content, brand-voice, settings/*, onboarding), admin. Check: mobile 375 px and tablet 768 px layout, overflow with long uz/ru strings, dark mode contrast and missing dark styles, focus states and keyboard access, inconsistent spacing/radius/colors vs tokens, broken/missing empty, loading and error states, hard-coded strings not in i18n.
2. Fix the bugs, smallest change each, one commit per area.
3. Upgrade: extract repeated ad-hoc styles into tokens/components where it removes inconsistency; polish dashboard cards, tables, forms and the content/generation flow; the new AI Visibility page uses the same components. No new design language, no new UI library.
4. Verify in a browser with the dev server (dummy env values are fine for marketing/auth pages; for dashboard pages use a local mock or screenshots of components) and keep before/after screenshots in `docs/design-screens/`.
