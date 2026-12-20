-- Followable collections with push alerts (BRO-9678).
--
-- 1. user_follows: what a signed-in person follows in the iOS app, one row per
--    (user, key). Keys: tag:nyt-pick, theater:<b-|ob-slug>, person:<cast-slug>
--    (scripts/lib/follow-membership.js isFollowKey; app lib/follows.ts). Owner-only
--    RLS like watchlist, so follows sync across a person's devices. Deleted with
--    the account (ON DELETE CASCADE). At most 300 per person.
--
-- 2. follow_events: newly seen memberships, written once a day by
--    scripts/write-follow-events.js (detect-show-events.yml). The unique
--    (key, show_id) is the diff, as in show_events: a pair already recorded is
--    never recorded again. seeded = recorded but never pushed (first run, closed
--    shows, venue fixes, renamed slugs, brakes). key 'site' rows only mark which
--    shows the site has seen. Service role only. The app sender
--    (BroadwayScorecard-app scripts/send-notifications.ts, type follows) reads
--    rows from the last 3 days and dedupes per user in push_alert_log.
--
-- Rollback:
--   DROP TABLE IF EXISTS public.follow_events;
--   DROP TRIGGER IF EXISTS user_follows_cap ON public.user_follows;
--   DROP FUNCTION IF EXISTS public.user_follows_cap();
--   DROP TABLE IF EXISTS public.user_follows;

CREATE TABLE IF NOT EXISTS public.user_follows (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  key TEXT NOT NULL CHECK (key ~ '^(tag|theater|person):[a-z0-9-]{1,120}$'),
  label TEXT CHECK (label IS NULL OR char_length(label) <= 200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);

CREATE INDEX IF NOT EXISTS user_follows_key_idx ON public.user_follows (key);

ALTER TABLE public.user_follows ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.user_follows FROM anon, authenticated;
GRANT SELECT, INSERT, DELETE ON public.user_follows TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_follows TO service_role;

DROP POLICY IF EXISTS "Users can read own follows" ON public.user_follows;
CREATE POLICY "Users can read own follows" ON public.user_follows
  FOR SELECT TO authenticated USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can insert own follows" ON public.user_follows;
CREATE POLICY "Users can insert own follows" ON public.user_follows
  FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can delete own follows" ON public.user_follows;
CREATE POLICY "Users can delete own follows" ON public.user_follows
  FOR DELETE TO authenticated USING (auth.uid() = user_id);

CREATE OR REPLACE FUNCTION public.user_follows_cap()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF (SELECT count(*) FROM public.user_follows WHERE user_id = NEW.user_id) >= 300 THEN
    RAISE EXCEPTION 'follow limit reached (300)' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS user_follows_cap ON public.user_follows;
CREATE TRIGGER user_follows_cap BEFORE INSERT ON public.user_follows
  FOR EACH ROW EXECUTE FUNCTION public.user_follows_cap();

CREATE TABLE IF NOT EXISTS public.follow_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  key TEXT NOT NULL,
  show_id TEXT NOT NULL,
  label TEXT,
  show_title TEXT,
  credit TEXT,
  detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  seeded BOOLEAN NOT NULL DEFAULT false,
  CONSTRAINT follow_events_key_show_key UNIQUE (key, show_id)
);

CREATE INDEX IF NOT EXISTS follow_events_detected_at_idx ON public.follow_events (detected_at);

ALTER TABLE public.follow_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.follow_events FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.follow_events TO service_role;
