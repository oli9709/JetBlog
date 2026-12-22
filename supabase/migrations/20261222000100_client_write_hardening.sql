-- ============================================================
-- Client write hardening
--   1. profiles: clients may change only allowlisted columns
--   2. credit / worker functions: not callable by clients
--   3. subscriptions: RLS on, no client writes
-- Idempotent: safe to run more than once.
-- ============================================================

-- ── 1. profiles column guard ────────────────────────────────
-- "Users update own profile" restricts rows, not columns, so a user could set
-- role, credits_remaining, plan, is_suspended, ... on their own row.
-- An allowlist is used instead of a denylist, so new columns (and columns that
-- exist only in the live DB, e.g. is_admin) are protected by default.
--
-- PostgREST sets current_user to authenticated / anon for client requests.
-- service_role, postgres and SECURITY DEFINER functions owned by postgres
-- (reserve_credit, refund_credit, handle_new_user, aiv_create_run) pass through.
-- SECURITY INVOKER on purpose: with DEFINER, current_user would be the owner.
CREATE OR REPLACE FUNCTION public.protect_profile_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_allowed constant text[] := ARRAY[
    'display_name',
    'preferred_locale',
    'onboarding_completed',
    'onboarding_platform',
    'updated_at'
  ];
  v_new  jsonb;
  v_old  jsonb;
  v_cols text;
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- No client INSERT policy exists in the migrations. If the live DB has one,
    -- privileged columns still start at safe values. Unknown keys are ignored.
    RETURN jsonb_populate_record(NEW, jsonb_build_object(
      'role', 'user',
      'is_admin', false,
      'credits_remaining', 0,
      'plan', 'FREE',
      'is_suspended', false,
      'suspended_at', NULL,
      'suspended_by', NULL,
      'suspended_reason', NULL,
      'deactivated_at', NULL,
      'deleted_at', NULL,
      'stripe_customer_id', NULL,
      'subscription_id', NULL,
      'paypal_subscription_id', NULL,
      'subscription_status', NULL,
      'subscription_plan', NULL,
      'subscription_next_billing', NULL,
      'subscription_started_at', NULL
    ));
  END IF;

  v_new := to_jsonb(NEW) - v_allowed;
  v_old := to_jsonb(OLD) - v_allowed;

  IF v_new IS DISTINCT FROM v_old THEN
    SELECT string_agg(n.key, ', ' ORDER BY n.key) INTO v_cols
    FROM jsonb_each(v_new) n
    WHERE n.value IS DISTINCT FROM v_old -> n.key;

    RAISE EXCEPTION 'PROTECTED_COLUMN: profiles column(s) are read-only: %', v_cols
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS protect_profile_columns ON public.profiles;
CREATE TRIGGER protect_profile_columns
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.protect_profile_columns();

-- ── 2. Functions that clients must not call ─────────────────
-- Earlier migrations ran REVOKE ... FROM PUBLIC, but the default privileges in
-- 20230927195226_remote_schema.sql grant EXECUTE to anon and authenticated
-- directly, so those grants survived: any client could call
-- rpc('refund_credit', { p_user_id }) to mint credits, or drain another user
-- with reserve_credit.
REVOKE ALL ON FUNCTION public.reserve_credit(uuid)          FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.refund_credit(uuid)           FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_article_run(uuid, date) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.increment_retry_count(uuid)   FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.publish_articles()            FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.reserve_credit(uuid)          TO service_role;
GRANT EXECUTE ON FUNCTION public.refund_credit(uuid)           TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_article_run(uuid, date) TO service_role;
GRANT EXECUTE ON FUNCTION public.increment_retry_count(uuid)   TO service_role;
GRANT EXECUTE ON FUNCTION public.publish_articles()            TO service_role;

-- SECURITY DEFINER without a fixed search_path can be hijacked.
ALTER FUNCTION public.increment_retry_count(uuid) SET search_path = public;

-- ── 3. subscriptions ────────────────────────────────────────
-- Legacy Stripe table, not used by the PayPal flow and never written by the app.
-- In the repo schema it has no user_id, so 20260619000200_rls_gap_fix.sql fails
-- on it and RLS is never enabled; with the default grants any client could read
-- and write every row. A live DB with user_id has an owner UPDATE policy instead.
DO $$
BEGIN
  IF to_regclass('public.subscriptions') IS NOT NULL THEN
    ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS "Users update own subscription" ON public.subscriptions;
    REVOKE INSERT, UPDATE, DELETE ON public.subscriptions FROM anon, authenticated;
  END IF;
END $$;
