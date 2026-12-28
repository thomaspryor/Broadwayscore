-- Limits on the tables and functions a visitor can write to (BRO-9799 follow-up).
-- Safe before or after the code that goes with it.
-- Rollback: first redeploy the previous theatr-screenshot-import function (the
-- new one calls the reserve function below), then drop the triggers and functions named here; re-run
-- 20261026b_money_signup_reject_junk.sql for money_scorecard_signup.

BEGIN;

-- 1. user_show_stubs: the id must belong to the production it names, the server
--    sets the time, text has a length, posters only come from the catalog's own
--    image host, and one account adds at most 200 a day.
CREATE OR REPLACE FUNCTION public.guard_user_show_stubs()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_suffix text := '-' || coalesce(NEW.category, '') || '-mz' || coalesce(NEW.mezz_prod_id, '');
BEGIN
  NEW.created_at := now();
  IF NEW.mezz_prod_id !~ '^[A-Za-z0-9]{1,40}$'
     OR NEW.category !~ '^[a-z-]{1,40}$'
     OR char_length(NEW.id) > 200
     OR char_length(NEW.id) <= char_length(v_suffix)
     OR right(NEW.id, char_length(v_suffix)) <> v_suffix
     OR left(NEW.id, char_length(NEW.id) - char_length(v_suffix)) !~ '^[a-z0-9-]+$' THEN
    RAISE EXCEPTION 'invalid show id' USING ERRCODE = 'check_violation';
  END IF;
  NEW.title := left(NEW.title, 300);
  NEW.venue := left(NEW.venue, 300);
  NEW.city := left(NEW.city, 200);
  IF NEW.poster_url IS NOT NULL
     AND (char_length(NEW.poster_url) > 1000 OR NEW.poster_url !~ '^https://([a-z0-9-]+\.)*theaterdiary\.com/') THEN
    NEW.poster_url := NULL;
  END IF;
  IF (SELECT count(*) FROM public.user_show_stubs s
       WHERE s.created_by = NEW.created_by AND s.created_at > now() - interval '24 hours') >= 200 THEN
    RAISE EXCEPTION 'rate_limit_exceeded: max 200 added shows per day' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.guard_user_show_stubs() FROM PUBLIC, anon, authenticated;
CREATE INDEX IF NOT EXISTS idx_user_show_stubs_created_by_at ON public.user_show_stubs (created_by, created_at);
DROP TRIGGER IF EXISTS guard_user_show_stubs ON public.user_show_stubs;
CREATE TRIGGER guard_user_show_stubs
  BEFORE INSERT ON public.user_show_stubs
  FOR EACH ROW EXECUTE FUNCTION public.guard_user_show_stubs();

-- 2. unmatched_imports: the nightly resolver owns the queue columns, so a new
--    row always starts at zero attempts, now. A big first import is a few
--    hundred rows; the 1000 a day is far above it. Past it the row is dropped
--    quietly (the insert is best-effort logging in the site and the app).
CREATE OR REPLACE FUNCTION public.guard_unmatched_imports()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  NEW.created_at := now();
  NEW.attempt_count := 0;
  NEW.resolved_at := NULL;
  NEW.resolved_show_id := NULL;
  NEW.last_attempted_at := NULL;
  NEW.source := left(NEW.source, 40);
  NEW.title := left(NEW.title, 300);
  NEW.venue := left(NEW.venue, 300);
  IF NEW.mezz_show_id !~ '^[A-Za-z0-9]{1,40}$' THEN
    NEW.mezz_show_id := NULL;
  END IF;
  IF (SELECT count(*) FROM public.unmatched_imports u
       WHERE u.user_id = NEW.user_id AND u.created_at > now() - interval '24 hours') >= 1000 THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.guard_unmatched_imports() FROM PUBLIC, anon, authenticated;
CREATE INDEX IF NOT EXISTS idx_unmatched_imports_user_at ON public.unmatched_imports (user_id, created_at);
DROP TRIGGER IF EXISTS guard_unmatched_imports ON public.unmatched_imports;
CREATE TRIGGER guard_unmatched_imports
  BEFORE INSERT ON public.unmatched_imports
  FOR EACH ROW EXECUTE FUNCTION public.guard_unmatched_imports();

-- 3. The call counters behind the import functions: only a live account counts.
--    A sign-in token outlives a deleted account by up to an hour, and the
--    functions refuse the call when this insert fails.
CREATE OR REPLACE FUNCTION public.require_live_account()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = NEW.user_id AND u.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'account not found' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.require_live_account() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS require_live_account ON public.mezzanine_search_log;
CREATE TRIGGER require_live_account BEFORE INSERT ON public.mezzanine_search_log
  FOR EACH ROW EXECUTE FUNCTION public.require_live_account();
DROP TRIGGER IF EXISTS require_live_account ON public.import_fetch_log;
CREATE TRIGGER require_live_account BEFORE INSERT ON public.import_fetch_log
  FOR EACH ROW EXECUTE FUNCTION public.require_live_account();
DROP TRIGGER IF EXISTS require_live_account ON public.theatr_screenshot_log;
CREATE TRIGGER require_live_account BEFORE INSERT ON public.theatr_screenshot_log
  FOR EACH ROW EXECUTE FUNCTION public.require_live_account();

-- 4. Screenshot import: check and log in one step under a lock, so calls sent
--    at the same moment see each other. Refused calls leave no row.
CREATE OR REPLACE FUNCTION public.reserve_theatr_screenshot_call(
  p_user_id uuid, p_image_count integer, p_user_hourly integer, p_user_daily integer, p_all_daily integer)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('reserve_theatr_screenshot_call'));
  IF NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_user_id AND u.deleted_at IS NULL) THEN
    RETURN 'unauthorized';
  END IF;
  IF (SELECT count(*) FROM public.theatr_screenshot_log
       WHERE user_id = p_user_id AND created_at > now() - interval '1 hour') >= p_user_hourly
     OR (SELECT count(*) FROM public.theatr_screenshot_log
       WHERE user_id = p_user_id AND created_at > now() - interval '24 hours') >= p_user_daily THEN
    RETURN 'rate_limited';
  END IF;
  IF (SELECT count(*) FROM public.theatr_screenshot_log
       WHERE created_at > now() - interval '24 hours') >= p_all_daily THEN
    RETURN 'busy';
  END IF;
  INSERT INTO public.theatr_screenshot_log (user_id, image_count) VALUES (p_user_id, p_image_count);
  RETURN 'ok';
END;
$function$;
REVOKE ALL ON FUNCTION public.reserve_theatr_screenshot_call(uuid, integer, integer, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_theatr_screenshot_call(uuid, integer, integer, integer, integer) TO service_role;

-- 5. money_scorecard_signup: when the all-visitors brake trips, say so. It used
--    to answer "stored", so the browser dropped the address; an error (HTTP 503)
--    keeps it in the browser's own retry list (src/lib/money-gate.ts). The body
--    is otherwise 20261026b_money_signup_reject_junk.sql, unchanged.
CREATE OR REPLACE FUNCTION public.money_scorecard_signup(p_email TEXT, p_role TEXT, p_page TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_email TEXT := lower(btrim(coalesce(p_email, '')));
  v_role TEXT := nullif(lower(btrim(coalesce(p_role, ''))), '');
  v_page TEXT := left(nullif(btrim(coalesce(p_page, '')), ''), 200);
  v_local TEXT;
  v_domain TEXT;
  v_disposable TEXT[] := ARRAY['10minutemail.com', '10minutemail.net', '20minutemail.com', 'discard.email', 'dispostable.com', 'emailondeck.com', 'fakeinbox.com', 'getairmail.com', 'getnada.com', 'guerrillamail.biz', 'guerrillamail.com', 'guerrillamail.de', 'guerrillamail.net', 'guerrillamail.org', 'guerrillamailblock.com', 'grr.la', 'harakirimail.com', 'inboxbear.com', 'mail.tm', 'maildrop.cc', 'mailinator.com', 'mailinator.net', 'mailnesia.com', 'mailnull.com', 'mintemail.com', 'moakt.com', 'mohmal.com', 'mytemp.email', 'sharklasers.com', 'spam4.me', 'spamgourmet.com', 'temp-mail.io', 'temp-mail.org', 'tempail.com', 'tempinbox.com', 'tempmail.com', 'tempmail.net', 'tempmailo.com', 'throwawaymail.com', 'trashmail.com', 'trashmail.de', 'trashmail.net', 'yopmail.com', 'yopmail.fr', 'yopmail.net', 'zetmail.com'];
  v_junk TEXT[] := ARRAY['abc', 'abc123', 'abcd', 'asd', 'asdf', 'asdfg', 'asdfgh', 'asdfghjkl', 'email', 'example', 'fake', 'foo', 'foobar', 'noemail', 'none', 'noone', 'nobody', 'qwe', 'qwer', 'qwerty', 'qwertyuiop', 'sample', 'test', 'test1', 'test123', 'tester', 'testing', 'testtest', 'xxx', 'xyz', 'zzz', '123', '1234', '12345', '123456'];
BEGIN
  IF length(v_email) > 254 OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RAISE EXCEPTION 'invalid email' USING ERRCODE = '22023';
  END IF;
  v_local := split_part(split_part(v_email, '@', 1), '+', 1);
  v_domain := regexp_replace(substring(v_email from '@([^@]*)$'), '\.$', '');
  -- Disposable domain (or a subdomain of one).
  IF EXISTS (SELECT 1 FROM unnest(v_disposable) d WHERE v_domain = d OR v_domain LIKE '%.' || d) THEN
    RAISE EXCEPTION 'invalid email' USING ERRCODE = '22023';
  END IF;
  -- Junk local part: a listed placeholder, or one character repeated 3+ times (a@, aaa@).
  IF v_local = ANY (v_junk) OR v_local ~ '^(.)(\1\1+)?$' THEN
    RAISE EXCEPTION 'invalid email' USING ERRCODE = '22023';
  END IF;
  IF v_role IS NOT NULL AND v_role NOT IN ('producer', 'investor', 'industry', 'press', 'fan') THEN
    v_role := NULL;
  END IF;
  -- Abuse cap: 60 new rows a minute (see 20261025_money_scorecard_signups.sql).
  IF NOT EXISTS (SELECT 1 FROM public.money_scorecard_signups WHERE email = v_email)
     AND (SELECT count(*) FROM public.money_scorecard_signups
          WHERE created_at > now() - interval '1 minute') >= 60 THEN
    RAISE EXCEPTION 'sign-ups are busy, try again' USING ERRCODE = '53400';
  END IF;

  INSERT INTO public.money_scorecard_signups (email, role, first_page)
  VALUES (v_email, v_role, v_page)
  ON CONFLICT (email) DO UPDATE
    SET last_seen_at = now(),
        signup_count = public.money_scorecard_signups.signup_count + 1,
        role = coalesce(public.money_scorecard_signups.role, EXCLUDED.role);
  RETURN TRUE;
END;
$$;
REVOKE ALL ON FUNCTION public.money_scorecard_signup(TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.money_scorecard_signup(TEXT, TEXT, TEXT) TO anon, authenticated;

COMMIT;
