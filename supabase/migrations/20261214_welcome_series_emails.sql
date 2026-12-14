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
-- Re-runnable. ROLLBACK: DROP TABLE IF EXISTS public.welcome_series_emails;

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
