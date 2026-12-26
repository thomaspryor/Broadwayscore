-- Getting-started email series for new accounts (BRO-9316).
--
-- One row per account and step (welcome, note, day10, stop). The primary key
-- is the claim: scripts/send-welcome-series.js inserts the row with
-- ON CONFLICT DO NOTHING before calling Resend, so overlapping runs or a
-- re-run can never send a step twice; a failed send deletes the row and the
-- next run retries (Resend's Idempotency-Key covers a lost response).
--
-- status: sent | skipped (nothing worth sending, e.g. a day-10 with no news)
--         | missed (could not go out within its window) | stopped (the
--         reader chose to stop the series; step = 'stop').
-- path:   A-F, the account's path when the step was decided.
-- kind:   which version went out (A, A-early, question, scorecard, ...).
--
-- RLS on, no policies: only the service role (the cron job) reads or writes.
-- Re-runnable. To stop sending, set SERIES_SEND_FROM back to null; keep the
-- table (it remembers who already got which step). Full removal only after:
--   DROP FUNCTION IF EXISTS public.welcome_series_accounts(TIMESTAMPTZ);
--   DROP TABLE IF EXISTS public.welcome_series_emails;

CREATE TABLE IF NOT EXISTS public.welcome_series_emails (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  step TEXT NOT NULL CHECK (step IN ('welcome', 'note', 'day10', 'stop')),
  status TEXT NOT NULL CHECK (status IN ('sent', 'skipped', 'missed', 'stopped')),
  path TEXT CHECK (path IN ('A', 'B', 'C', 'D', 'E', 'F')),
  kind TEXT,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, step)
);

ALTER TABLE public.welcome_series_emails ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.welcome_series_emails FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.welcome_series_emails TO service_role;
CREATE INDEX IF NOT EXISTS welcome_series_emails_sent_at_idx ON public.welcome_series_emails (sent_at);

-- Accounts created at or after p_since with a confirmed address, oldest first.
-- The series sender reads this instead of paging the whole auth.users table.
-- display_name falls back to the OAuth metadata name, as welcome_email_candidates does.
CREATE OR REPLACE FUNCTION public.welcome_series_accounts(p_since TIMESTAMPTZ)
RETURNS TABLE (id UUID, email TEXT, display_name TEXT, created_at TIMESTAMPTZ)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT u.id,
         u.email::text,
         COALESCE(NULLIF(p.display_name, ''),
                  u.raw_user_meta_data->>'full_name',
                  u.raw_user_meta_data->>'name') AS display_name,
         u.created_at
    FROM auth.users u
    LEFT JOIN public.profiles p ON p.id = u.id
   WHERE u.created_at >= p_since
     AND COALESCE(u.email, '') <> ''
     AND u.email_confirmed_at IS NOT NULL
     AND u.deleted_at IS NULL
   ORDER BY u.created_at
   LIMIT 2000;
$$;

REVOKE ALL ON FUNCTION public.welcome_series_accounts(TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.welcome_series_accounts(TIMESTAMPTZ) TO service_role;
