-- ============================================================
-- AI Visibility (GEO) — Phase 1 tracker (2026-12-22)
--
-- Tables:  ai_brand_profiles, ai_prompts, ai_visibility_runs, ai_answers,
--          aiv_telegram_link_tokens
-- View:    ai_visibility_scores (security_invoker)
-- Columns: profiles.aiv_addon, profiles.telegram_owner_chat_id,
--          profiles.aiv_demo_used_at  (protected: users cannot change them)
-- RPCs:    aiv_create_run, aiv_record_answer, aiv_user_month_cost
-- Cron:    aiv-answer-retention (nulls answer_text older than 180 days)
-- ============================================================

-- ── 1. profiles: add-on columns ─────────────────────────────────────────────

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS telegram_owner_chat_id text,
  ADD COLUMN IF NOT EXISTS aiv_addon text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS aiv_demo_used_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'profiles_aiv_addon_check'
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_aiv_addon_check
      CHECK (aiv_addon IN ('none', 'standard', 'agency'));
  END IF;
END $$;

-- The existing "Users update own profile" policy does not restrict columns, so a
-- user could otherwise set aiv_addon = 'agency' on their own row. This trigger
-- rejects changes to the protected columns when the statement runs as a client
-- role (PostgREST sets current_user to authenticated / anon). service_role,
-- postgres and SECURITY DEFINER functions (owned by postgres) are unaffected.
CREATE OR REPLACE FUNCTION public.aiv_protect_profile_columns()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.aiv_addon := 'none';
    NEW.telegram_owner_chat_id := NULL;
    NEW.aiv_demo_used_at := NULL;
    RETURN NEW;
  END IF;

  IF NEW.aiv_addon IS DISTINCT FROM OLD.aiv_addon
     OR NEW.telegram_owner_chat_id IS DISTINCT FROM OLD.telegram_owner_chat_id
     OR NEW.aiv_demo_used_at IS DISTINCT FROM OLD.aiv_demo_used_at THEN
    RAISE EXCEPTION 'AIV_PROTECTED_COLUMN: aiv_addon, telegram_owner_chat_id and aiv_demo_used_at are read-only'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS aiv_protect_profile_columns ON public.profiles;
CREATE TRIGGER aiv_protect_profile_columns
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.aiv_protect_profile_columns();

-- Prompt limit per add-on (demo = 3). Kept in SQL so RLS writes cannot bypass it.
CREATE OR REPLACE FUNCTION public.aiv_prompt_limit(p_addon text)
RETURNS integer
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE p_addon WHEN 'agency' THEN 50 WHEN 'standard' THEN 20 ELSE 3 END;
$$;

-- ── 2. ai_brand_profiles ────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.ai_brand_profiles (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id     uuid NOT NULL UNIQUE REFERENCES public.sites(id) ON DELETE CASCADE,
  brand_name  text NOT NULL CHECK (char_length(brand_name) BETWEEN 1 AND 100),
  aliases     text[] NOT NULL DEFAULT '{}' CHECK (cardinality(aliases) <= 10),
  competitors jsonb NOT NULL DEFAULT '[]'::jsonb
              CHECK (jsonb_typeof(competitors) = 'array' AND jsonb_array_length(competitors) <= 5),
  is_enabled  boolean NOT NULL DEFAULT true,
  report_day  smallint NOT NULL DEFAULT 1 CHECK (report_day BETWEEN 0 AND 6), -- 0 = Sunday (UTC)
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- ── 3. ai_prompts ───────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.ai_prompts (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id    uuid NOT NULL REFERENCES public.sites(id) ON DELETE CASCADE,
  prompt     text NOT NULL CHECK (char_length(btrim(prompt)) BETWEEN 3 AND 300),
  language   text NOT NULL DEFAULT 'uz' CHECK (language IN ('uz', 'ru', 'en')),
  is_active  boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_prompts_site_active_idx
  ON public.ai_prompts (site_id) WHERE is_active;

CREATE OR REPLACE FUNCTION public.aiv_enforce_prompt_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id uuid;
  v_addon   text;
  v_count   integer;
BEGIN
  IF NOT NEW.is_active THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.is_active AND OLD.site_id = NEW.site_id THEN
    RETURN NEW; -- no change in the active count
  END IF;

  SELECT s.user_id INTO v_user_id FROM public.sites s WHERE s.id = NEW.site_id;
  IF v_user_id IS NULL THEN
    RETURN NEW; -- FK will reject
  END IF;

  -- Serialise concurrent inserts per user so the limit cannot be raced.
  PERFORM pg_advisory_xact_lock(hashtext('aiv_prompts:' || v_user_id::text));

  SELECT p.aiv_addon INTO v_addon FROM public.profiles p WHERE p.id = v_user_id;

  SELECT count(*) INTO v_count
  FROM public.ai_prompts ap
  JOIN public.sites s ON s.id = ap.site_id
  WHERE s.user_id = v_user_id AND ap.is_active AND ap.id <> NEW.id;

  IF v_count >= public.aiv_prompt_limit(coalesce(v_addon, 'none')) THEN
    RAISE EXCEPTION 'AIV_PROMPT_LIMIT' USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS aiv_enforce_prompt_limit ON public.ai_prompts;
CREATE TRIGGER aiv_enforce_prompt_limit
  BEFORE INSERT OR UPDATE ON public.ai_prompts
  FOR EACH ROW EXECUTE FUNCTION public.aiv_enforce_prompt_limit();

-- ── 4. ai_visibility_runs ───────────────────────────────────────────────────
-- run_week: the date the run belongs to. Weekly (cron) runs use the scheduled
-- day; manual and demo runs use the request day, so UNIQUE(site_id, run_week)
-- also gives "at most one run per site per day".

CREATE TABLE IF NOT EXISTS public.ai_visibility_runs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id      uuid NOT NULL REFERENCES public.sites(id) ON DELETE CASCADE,
  run_week     date NOT NULL,
  source       text NOT NULL DEFAULT 'cron' CHECK (source IN ('cron', 'manual', 'demo')),
  status       text NOT NULL DEFAULT 'queued'
               CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  providers    text[] NOT NULL DEFAULT '{}',
  samples      smallint NOT NULL DEFAULT 1 CHECK (samples BETWEEN 1 AND 5),
  prompt_ids   uuid[] NOT NULL DEFAULT '{}',
  calls_total  integer NOT NULL DEFAULT 0 CHECK (calls_total >= 0),
  calls_done   integer NOT NULL DEFAULT 0 CHECK (calls_done >= 0),
  calls_failed integer NOT NULL DEFAULT 0 CHECK (calls_failed >= 0),
  cost_usd     numeric(12, 6) NOT NULL DEFAULT 0,
  is_demo      boolean NOT NULL DEFAULT false,
  error        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  started_at   timestamptz,
  completed_at timestamptz,
  report_sent_at timestamptz,
  CONSTRAINT ai_visibility_runs_site_week_unique UNIQUE (site_id, run_week)
);

CREATE INDEX IF NOT EXISTS ai_visibility_runs_site_idx
  ON public.ai_visibility_runs (site_id, run_week DESC);
CREATE INDEX IF NOT EXISTS ai_visibility_runs_open_idx
  ON public.ai_visibility_runs (status) WHERE status IN ('queued', 'running');

-- ── 5. ai_answers ───────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.ai_answers (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id          uuid NOT NULL REFERENCES public.ai_visibility_runs(id) ON DELETE CASCADE,
  prompt_id       uuid NOT NULL REFERENCES public.ai_prompts(id) ON DELETE CASCADE,
  provider        text NOT NULL CHECK (provider IN ('openai', 'gemini', 'anthropic', 'perplexity')),
  model           text,
  sample_index    smallint NOT NULL DEFAULT 0,
  answer_text     text,
  cited_urls      text[] NOT NULL DEFAULT '{}',
  brand_mentioned boolean NOT NULL DEFAULT false,
  brand_rank      integer,
  competitor_hits jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(competitor_hits) = 'array'),
  extracted       jsonb,
  tokens_in       integer NOT NULL DEFAULT 0,
  tokens_out      integer NOT NULL DEFAULT 0,
  cost_usd        numeric(12, 6) NOT NULL DEFAULT 0,
  latency_ms      integer,
  error           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_answers_unique_call UNIQUE (run_id, prompt_id, provider, sample_index)
);

CREATE INDEX IF NOT EXISTS ai_answers_run_idx ON public.ai_answers (run_id);
CREATE INDEX IF NOT EXISTS ai_answers_created_idx
  ON public.ai_answers (created_at) WHERE answer_text IS NOT NULL;

-- ── 6. Telegram deep-link tokens (only the SHA-256 hash is stored) ──────────

CREATE TABLE IF NOT EXISTS public.aiv_telegram_link_tokens (
  token_hash text PRIMARY KEY CHECK (char_length(token_hash) = 64),
  user_id    uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ── 7. RLS ──────────────────────────────────────────────────────────────────

ALTER TABLE public.ai_brand_profiles        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_prompts               ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_visibility_runs       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_answers               ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.aiv_telegram_link_tokens ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Owner manages ai_brand_profiles" ON public.ai_brand_profiles;
CREATE POLICY "Owner manages ai_brand_profiles"
  ON public.ai_brand_profiles FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.sites s WHERE s.id = site_id AND s.user_id = auth.uid()))
  WITH CHECK (EXISTS (SELECT 1 FROM public.sites s WHERE s.id = site_id AND s.user_id = auth.uid()));

DROP POLICY IF EXISTS "Owner manages ai_prompts" ON public.ai_prompts;
CREATE POLICY "Owner manages ai_prompts"
  ON public.ai_prompts FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.sites s WHERE s.id = site_id AND s.user_id = auth.uid()))
  WITH CHECK (EXISTS (SELECT 1 FROM public.sites s WHERE s.id = site_id AND s.user_id = auth.uid()));

DROP POLICY IF EXISTS "Owner reads ai_visibility_runs" ON public.ai_visibility_runs;
CREATE POLICY "Owner reads ai_visibility_runs"
  ON public.ai_visibility_runs FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.sites s WHERE s.id = site_id AND s.user_id = auth.uid()));

DROP POLICY IF EXISTS "Owner reads ai_answers" ON public.ai_answers;
CREATE POLICY "Owner reads ai_answers"
  ON public.ai_answers FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.ai_visibility_runs r
    JOIN public.sites s ON s.id = r.site_id
    WHERE r.id = run_id AND s.user_id = auth.uid()
  ));

-- Users may create link tokens for themselves only, short-lived. No read access.
DROP POLICY IF EXISTS "Owner creates telegram link token" ON public.aiv_telegram_link_tokens;
CREATE POLICY "Owner creates telegram link token"
  ON public.aiv_telegram_link_tokens FOR INSERT TO authenticated
  WITH CHECK (user_id = auth.uid() AND used_at IS NULL AND expires_at <= now() + interval '1 hour');

-- service_role bypasses RLS; explicit policies kept for parity with older tables.
DROP POLICY IF EXISTS "Service role manages ai_visibility_runs" ON public.ai_visibility_runs;
CREATE POLICY "Service role manages ai_visibility_runs"
  ON public.ai_visibility_runs FOR ALL TO service_role USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "Service role manages ai_answers" ON public.ai_answers;
CREATE POLICY "Service role manages ai_answers"
  ON public.ai_answers FOR ALL TO service_role USING (true) WITH CHECK (true);

-- Client roles: no write grants on runs/answers at all (defence in depth).
REVOKE INSERT, UPDATE, DELETE ON public.ai_visibility_runs FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.ai_answers FROM anon, authenticated;
REVOKE ALL ON public.aiv_telegram_link_tokens FROM anon;
REVOKE SELECT, UPDATE, DELETE ON public.aiv_telegram_link_tokens FROM authenticated;
REVOKE ALL ON public.ai_brand_profiles, public.ai_prompts FROM anon;

-- ── 8. Scores view ──────────────────────────────────────────────────────────
-- One row per run × provider × prompt. Failed answers (error IS NOT NULL) are
-- excluded. competitor_share = { "<competitor name>": share of answers 0..1 }.

CREATE OR REPLACE VIEW public.ai_visibility_scores
WITH (security_invoker = true) AS
WITH ok AS (
  SELECT a.id, a.run_id, a.prompt_id, a.provider, a.brand_mentioned, a.brand_rank,
         a.competitor_hits, r.site_id, r.run_week, r.is_demo
  FROM public.ai_answers a
  JOIN public.ai_visibility_runs r ON r.id = a.run_id
  WHERE a.error IS NULL
),
base AS (
  SELECT run_id, site_id, run_week, is_demo, provider, prompt_id,
         count(*)::integer                                              AS answers,
         round(avg(CASE WHEN brand_mentioned THEN 1 ELSE 0 END)::numeric, 4) AS mention_rate,
         round(avg(brand_rank) FILTER (WHERE brand_rank IS NOT NULL)::numeric, 2) AS avg_rank
  FROM ok
  GROUP BY run_id, site_id, run_week, is_demo, provider, prompt_id
),
comp AS (
  SELECT ok.run_id, ok.provider, ok.prompt_id, h.value->>'name' AS name,
         count(DISTINCT ok.id) AS hits
  FROM ok
  CROSS JOIN LATERAL jsonb_array_elements(ok.competitor_hits) AS h(value)
  WHERE h.value ? 'name'
  GROUP BY ok.run_id, ok.provider, ok.prompt_id, h.value->>'name'
)
SELECT b.run_id, b.site_id, b.run_week, b.is_demo, b.provider, b.prompt_id,
       b.answers, b.mention_rate, b.avg_rank,
       coalesce((
         SELECT jsonb_object_agg(c.name, round(c.hits::numeric / b.answers, 4))
         FROM comp c
         WHERE c.run_id = b.run_id AND c.provider = b.provider AND c.prompt_id = b.prompt_id
       ), '{}'::jsonb) AS competitor_share
FROM base b;

GRANT SELECT ON public.ai_visibility_scores TO authenticated, service_role;
REVOKE ALL ON public.ai_visibility_scores FROM anon;

-- ── 9. RPC: aiv_create_run ──────────────────────────────────────────────────
-- Creates a run idempotently. Callable by:
--   * service_role (cron dispatcher): any trigger, run date as given.
--   * authenticated (run-now route): only for own site; trigger 'manual'
--     (add-on owners) or 'demo' (once per user). Run date forced to today.
-- Returns jsonb: { status, run_id?, prompt_ids? }
--   status ∈ created | exists | no_brand | no_prompts | not_allowed | demo_used

CREATE OR REPLACE FUNCTION public.aiv_create_run(
  p_site_id   uuid,
  p_trigger   text,
  p_run_date  date,
  p_providers text[],
  p_samples   integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_is_service boolean := coalesce(auth.role(), '') = 'service_role';
  v_user_id    uuid;
  v_addon      text;
  v_demo_used  timestamptz;
  v_providers  text[];
  v_samples    integer;
  v_prompt_ids uuid[];
  v_limit      integer;
  v_run_date   date;
  v_run_id     uuid;
BEGIN
  IF p_trigger NOT IN ('cron', 'manual', 'demo') THEN
    RETURN jsonb_build_object('status', 'not_allowed');
  END IF;

  SELECT s.user_id INTO v_user_id FROM public.sites s WHERE s.id = p_site_id;
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('status', 'not_allowed');
  END IF;

  IF NOT v_is_service THEN
    IF auth.uid() IS NULL OR auth.uid() <> v_user_id OR p_trigger = 'cron' THEN
      RETURN jsonb_build_object('status', 'not_allowed');
    END IF;
    v_run_date := (now() AT TIME ZONE 'utc')::date;
  ELSE
    v_run_date := coalesce(p_run_date, (now() AT TIME ZONE 'utc')::date);
  END IF;

  -- Lock the owner's profile row: serialises demo claims and run creation.
  SELECT p.aiv_addon, p.aiv_demo_used_at INTO v_addon, v_demo_used
  FROM public.profiles p WHERE p.id = v_user_id FOR UPDATE;
  v_addon := coalesce(v_addon, 'none');

  IF NOT EXISTS (SELECT 1 FROM public.ai_brand_profiles b WHERE b.site_id = p_site_id) THEN
    RETURN jsonb_build_object('status', 'no_brand');
  END IF;

  -- Only known providers, de-duplicated, caller order kept.
  SELECT coalesce(array_agg(t.x ORDER BY t.ord), '{}') INTO v_providers
  FROM (
    SELECT u.x, min(u.ord) AS ord
    FROM unnest(coalesce(p_providers, '{}'::text[])) WITH ORDINALITY AS u(x, ord)
    WHERE u.x IN ('openai', 'gemini', 'anthropic', 'perplexity')
    GROUP BY u.x
  ) t;
  v_samples := greatest(1, least(coalesce(p_samples, 1), 3));

  IF p_trigger = 'demo' THEN
    IF v_demo_used IS NOT NULL THEN
      RETURN jsonb_build_object('status', 'demo_used');
    END IF;
    v_providers := v_providers[1:2];
    v_samples := 1;
    v_limit := 3;
  ELSE
    IF v_addon NOT IN ('standard', 'agency') THEN
      RETURN jsonb_build_object('status', 'not_allowed');
    END IF;
    v_limit := public.aiv_prompt_limit(v_addon);
  END IF;

  IF cardinality(v_providers) = 0 THEN
    RETURN jsonb_build_object('status', 'not_allowed');
  END IF;

  SELECT coalesce(array_agg(id ORDER BY created_at), '{}') INTO v_prompt_ids
  FROM (
    SELECT ap.id, ap.created_at FROM public.ai_prompts ap
    WHERE ap.site_id = p_site_id AND ap.is_active
    ORDER BY ap.created_at
    LIMIT v_limit
  ) q;

  IF cardinality(v_prompt_ids) = 0 THEN
    RETURN jsonb_build_object('status', 'no_prompts');
  END IF;

  INSERT INTO public.ai_visibility_runs
    (site_id, run_week, source, status, providers, samples, prompt_ids, calls_total, is_demo)
  VALUES
    (p_site_id, v_run_date, p_trigger, 'queued', v_providers, v_samples, v_prompt_ids,
     cardinality(v_prompt_ids) * cardinality(v_providers) * v_samples, p_trigger = 'demo')
  ON CONFLICT (site_id, run_week) DO NOTHING
  RETURNING id INTO v_run_id;

  IF v_run_id IS NULL THEN
    RETURN jsonb_build_object('status', 'exists');
  END IF;

  IF p_trigger = 'demo' THEN
    UPDATE public.profiles SET aiv_demo_used_at = now() WHERE id = v_user_id;
  END IF;

  RETURN jsonb_build_object('status', 'created', 'run_id', v_run_id, 'prompt_ids', to_jsonb(v_prompt_ids));
END;
$$;

REVOKE ALL ON FUNCTION public.aiv_create_run(uuid, text, date, text[], integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.aiv_create_run(uuid, text, date, text[], integer) TO authenticated, service_role;

-- ── 10. RPC: aiv_record_answer (service_role only) ──────────────────────────
-- Inserts one answer (idempotent on the unique call key) and, only if the row
-- was new, atomically increments the run counters. Exactly one caller sees
-- completed_now = true: the one whose increment reaches calls_total.

CREATE OR REPLACE FUNCTION public.aiv_record_answer(p_answer jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id        uuid;
  v_run_id    uuid := (p_answer->>'run_id')::uuid;
  v_failed    boolean := (p_answer->>'error') IS NOT NULL;
  v_cost      numeric := coalesce((p_answer->>'cost_usd')::numeric, 0);
  v_status    text;
  v_done      integer;
  v_total     integer;
BEGIN
  INSERT INTO public.ai_answers (
    run_id, prompt_id, provider, model, sample_index, answer_text, cited_urls,
    brand_mentioned, brand_rank, competitor_hits, extracted, tokens_in, tokens_out,
    cost_usd, latency_ms, error
  )
  SELECT r.run_id, r.prompt_id, r.provider, r.model, coalesce(r.sample_index, 0), r.answer_text,
         coalesce(r.cited_urls, '{}'), coalesce(r.brand_mentioned, false), r.brand_rank,
         coalesce(r.competitor_hits, '[]'::jsonb), r.extracted, coalesce(r.tokens_in, 0),
         coalesce(r.tokens_out, 0), coalesce(r.cost_usd, 0), r.latency_ms, r.error
  FROM jsonb_populate_record(NULL::public.ai_answers, p_answer) AS r
  ON CONFLICT ON CONSTRAINT ai_answers_unique_call DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NULL THEN
    RETURN jsonb_build_object('inserted', false, 'completed_now', false);
  END IF;

  UPDATE public.ai_visibility_runs
  SET calls_done   = calls_done + 1,
      calls_failed = calls_failed + CASE WHEN v_failed THEN 1 ELSE 0 END,
      cost_usd     = cost_usd + v_cost,
      started_at   = coalesce(started_at, now()),
      status       = CASE WHEN calls_done + 1 >= calls_total THEN 'completed' ELSE 'running' END,
      completed_at = CASE WHEN calls_done + 1 >= calls_total THEN now() ELSE completed_at END
  WHERE id = v_run_id AND status IN ('queued', 'running')
  RETURNING status, calls_done, calls_total INTO v_status, v_done, v_total;

  RETURN jsonb_build_object(
    'inserted', true,
    'completed_now', coalesce(v_status = 'completed', false),
    'calls_done', v_done,
    'calls_total', v_total
  );
END;
$$;

REVOKE ALL ON FUNCTION public.aiv_record_answer(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.aiv_record_answer(jsonb) TO service_role;

-- ── 11. RPC: aiv_user_month_cost (service_role only) ────────────────────────

CREATE OR REPLACE FUNCTION public.aiv_user_month_cost(p_user_id uuid)
RETURNS numeric
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT coalesce(sum(r.cost_usd), 0)
  FROM public.ai_visibility_runs r
  JOIN public.sites s ON s.id = r.site_id
  WHERE s.user_id = p_user_id
    AND r.created_at >= date_trunc('month', now() AT TIME ZONE 'utc') AT TIME ZONE 'utc';
$$;

REVOKE ALL ON FUNCTION public.aiv_user_month_cost(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.aiv_user_month_cost(uuid) TO service_role;

-- ── 12. Retention: null answer_text after 180 days (pg_cron) ────────────────

CREATE OR REPLACE FUNCTION public.aiv_apply_retention()
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  UPDATE public.ai_answers
  SET answer_text = NULL
  WHERE answer_text IS NOT NULL AND created_at < now() - interval '180 days';
  DELETE FROM public.aiv_telegram_link_tokens WHERE expires_at < now() - interval '1 day';
$$;

REVOKE ALL ON FUNCTION public.aiv_apply_retention() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'cron') THEN
    BEGIN
      PERFORM cron.unschedule('aiv-answer-retention');
    EXCEPTION WHEN OTHERS THEN NULL;
    END;
    PERFORM cron.schedule(
      'aiv-answer-retention',
      '30 4 * * *',                         -- daily 04:30 UTC
      'SELECT public.aiv_apply_retention()'
    );
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'pg_cron aiv-answer-retention could not be scheduled: %', SQLERRM;
END $$;
