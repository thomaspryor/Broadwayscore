-- BRO-10232: a show a reader adds by hand because neither our catalog nor the
-- wider one has it. PRIVATE: only its owner can read it. Do not merge this into
-- user_show_stubs, which anyone can read.
--
-- reviews.show_id and watchlist.show_id hold the 'own-<uuid>' id. Additive and
-- safe before the code that uses it. Rollback: roll back the code only. Keep the
-- table (diaries point at its rows) and the NOT LIKE lines in the two share
-- functions (without them, share links would show these private entries).
BEGIN;

CREATE TABLE IF NOT EXISTS public.user_own_shows (
  id TEXT PRIMARY KEY CHECK (id ~ '^own-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
  venue TEXT CHECK (char_length(venue) <= 200),
  city TEXT CHECK (char_length(city) <= 120),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_user_own_shows_user_at ON public.user_own_shows (user_id, created_at);

ALTER TABLE public.user_own_shows ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.user_own_shows FROM anon, authenticated;
GRANT SELECT, INSERT ON public.user_own_shows TO authenticated;
-- The id, owner and time never change.
GRANT UPDATE (title, venue, city) ON public.user_own_shows TO authenticated;

DROP POLICY IF EXISTS "read own added shows" ON public.user_own_shows;
CREATE POLICY "read own added shows" ON public.user_own_shows
  FOR SELECT TO authenticated USING ((SELECT auth.uid()) = user_id);
DROP POLICY IF EXISTS "add own shows" ON public.user_own_shows;
CREATE POLICY "add own shows" ON public.user_own_shows
  FOR INSERT TO authenticated WITH CHECK ((SELECT auth.uid()) = user_id);
DROP POLICY IF EXISTS "edit own added shows" ON public.user_own_shows;
CREATE POLICY "edit own added shows" ON public.user_own_shows
  FOR UPDATE TO authenticated USING ((SELECT auth.uid()) = user_id) WITH CHECK ((SELECT auth.uid()) = user_id);
-- The server sets the time, and one account adds at most 200 a day.
CREATE OR REPLACE FUNCTION public.guard_user_own_shows()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  NEW.created_at := now();
  IF (SELECT count(*) FROM public.user_own_shows s
       WHERE s.user_id = NEW.user_id AND s.created_at > now() - interval '24 hours') >= 200 THEN
    RAISE EXCEPTION 'rate_limit_exceeded: max 200 added shows per day' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.guard_user_own_shows() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS guard_user_own_shows ON public.user_own_shows;
CREATE TRIGGER guard_user_own_shows
  BEFORE INSERT ON public.user_own_shows
  FOR EACH ROW EXECUTE FUNCTION public.guard_user_own_shows();

-- Share links read reviews and watchlist straight from the database, so the
-- hand-added entries are left out here: a link holder never gets the id, date,
-- stars or note. Bodies are otherwise 20261004_diary_shares.sql and
-- 20261101_plan_shares_curtain_time.sql, unchanged.
CREATE OR REPLACE FUNCTION public.get_shared_diary(p_token TEXT)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET timezone = 'UTC'
AS $$
DECLARE
  v_share   public.diary_shares%ROWTYPE;
  v_entries JSONB;
  v_capped  BOOLEAN;
  c_cap     CONSTANT INTEGER := 1000;
BEGIN
  IF current_setting('transaction_read_only') = 'on' THEN
    RAISE EXCEPTION 'get_shared_diary must be called with POST'
      USING ERRCODE = '25006';
  END IF;

  IF p_token IS NULL OR p_token !~ '^[a-f0-9]{32}$' THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_share
    FROM public.diary_shares
   WHERE token = p_token
     AND enabled;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- One ordering, with id as the final tiebreaker so bulk imports (same
  -- created_at) keep a stable order and a stable set under the cap.
  SELECT coalesce(jsonb_agg(
           jsonb_build_object('show_id', r.show_id, 'date_seen', r.date_seen, 'rating', r.rating)
           -- The text key exists only when the owner shares notes.
           || CASE
                WHEN v_share.show_text AND btrim(coalesce(r.review_text, '')) <> ''
                THEN jsonb_build_object('text', left(btrim(r.review_text), 4000))
                ELSE '{}'::jsonb
              END
           ORDER BY r.date_seen DESC NULLS LAST, r.created_at DESC, r.id DESC), '[]'::jsonb)
    INTO v_entries
    FROM (
      SELECT * FROM public.reviews
       WHERE user_id = v_share.user_id
         AND show_id NOT LIKE 'own-________-____-____-____-____________'
         AND (date_seen IS NULL OR date_seen <= current_date)
       ORDER BY date_seen DESC NULLS LAST, created_at DESC, id DESC
       LIMIT c_cap
    ) r;

  v_capped := EXISTS (
    SELECT 1 FROM public.reviews
     WHERE user_id = v_share.user_id
       AND show_id NOT LIKE 'own-________-____-____-____-____________'
         AND (date_seen IS NULL OR date_seen <= current_date)
     OFFSET c_cap LIMIT 1
  );

  RETURN jsonb_build_object(
    'name', v_share.display_name,
    'showText', v_share.show_text,
    'capped', v_capped,
    'entries', v_entries
  );
END;
$$;
REVOKE ALL ON FUNCTION public.get_shared_diary(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_shared_diary(TEXT) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.get_shared_plans(p_token TEXT)
RETURNS JSONB
LANGUAGE plpgsql
-- VOLATILE does NOT stop a GET (see header); the read-only check below does.
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_share   public.plan_shares%ROWTYPE;
  v_entries JSONB;
BEGIN
  -- PostgREST GET = read-only transaction. Refuse it so the token only ever
  -- travels in a POST body. Checked before the token so a GET learns nothing.
  IF current_setting('transaction_read_only') = 'on' THEN
    RAISE EXCEPTION 'get_shared_plans must be called with POST'
      USING ERRCODE = '25006';
  END IF;

  IF p_token IS NULL OR p_token !~ '^[a-f0-9]{32}$' THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_share
    FROM public.plan_shares
   WHERE token = p_token
     AND enabled
     AND (show_booked OR show_unbooked);
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT coalesce(
           jsonb_agg(
             jsonb_build_object(
               'show_id', e.show_id,
               'planned_date', e.planned_date,
               'curtain_time', CASE WHEN e.planned_date IS NULL THEN NULL ELSE to_char(e.curtain_time, 'HH24:MI:SS') END,
               'logged', e.logged
             )
             ORDER BY e.created_at DESC
           ),
           '[]'::jsonb)
    INTO v_entries
    FROM (
      SELECT w.show_id, w.planned_date, w.curtain_time, w.created_at, l.logged
        FROM public.watchlist w
        CROSS JOIN LATERAL (
          SELECT w.planned_date IS NOT NULL AND EXISTS (
                   SELECT 1 FROM public.reviews r
                    WHERE r.user_id = w.user_id
                      AND r.show_id = w.show_id
                      AND (r.date_seen IS NULL OR r.date_seen >= w.planned_date)
                 ) AS logged
        ) l
       WHERE w.user_id = v_share.user_id
         AND w.show_id NOT LIKE 'own-________-____-____-____-____________'
         AND (
           -- want-to-see candidates
           (v_share.show_unbooked AND (w.planned_date IS NULL OR (l.logged AND w.planned_date < current_date - 2)))
           -- booked candidates (incl. the timezone slack)
           OR (v_share.show_booked AND w.planned_date >= current_date - 2)
           -- a logged row inside the slack window is want-to-see, not booked
           OR (v_share.show_unbooked AND l.logged AND w.planned_date >= current_date - 2)
         )
       ORDER BY (w.planned_date >= current_date - 2) DESC NULLS LAST, w.created_at DESC
       LIMIT 300
    ) e;

  RETURN jsonb_build_object(
    'name', v_share.display_name,
    'showBooked', v_share.show_booked,
    'showUnbooked', v_share.show_unbooked,
    'entries', v_entries
  );
END;
$$;
REVOKE ALL ON FUNCTION public.get_shared_plans(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_shared_plans(TEXT) TO anon, authenticated;
ALTER FUNCTION public.get_shared_plans(TEXT) SET timezone = 'UTC';

COMMIT;
