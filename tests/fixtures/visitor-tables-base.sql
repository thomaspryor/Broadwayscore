-- Tables 20261224b_visitor_table_limits.sql puts limits on, as production has them
-- (20260713, 20260714, 20260714e, 20260714f, 20261004b, 20261025 migrations).
CREATE TABLE IF NOT EXISTS public.user_show_stubs (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, venue TEXT, city TEXT, category TEXT NOT NULL, opening_date DATE,
  poster_url TEXT, mezz_prod_id TEXT NOT NULL, created_by UUID NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
ALTER TABLE public.user_show_stubs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "insert own show stub" ON public.user_show_stubs;
CREATE POLICY "insert own show stub" ON public.user_show_stubs FOR INSERT TO authenticated WITH CHECK (auth.uid() = created_by);
CREATE TABLE IF NOT EXISTS public.unmatched_imports (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, user_id UUID NOT NULL, source TEXT NOT NULL, title TEXT NOT NULL,
  venue TEXT, date_seen DATE, mezz_show_id TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), resolved_at TIMESTAMPTZ,
  resolved_show_id TEXT, last_attempted_at TIMESTAMPTZ, attempt_count INTEGER NOT NULL DEFAULT 0);
ALTER TABLE public.unmatched_imports ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "insert own unmatched imports" ON public.unmatched_imports;
CREATE POLICY "insert own unmatched imports" ON public.unmatched_imports FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);
CREATE TABLE IF NOT EXISTS public.theatr_screenshot_log (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, user_id UUID NOT NULL, image_count INTEGER NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS public.import_fetch_log (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, user_id UUID NOT NULL, slug TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS public.mezzanine_search_log (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, user_id UUID NOT NULL, query TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS public.money_scorecard_signups (
  email TEXT PRIMARY KEY, role TEXT, first_page TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(), signup_count INTEGER NOT NULL DEFAULT 1);
ALTER TABLE public.money_scorecard_signups ENABLE ROW LEVEL SECURITY;
