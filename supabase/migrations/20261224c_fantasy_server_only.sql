-- The fantasy league tables are read and written by our own server only.
-- APPLY AFTER the site code that uses the service key is live
-- (src/lib/supabase-server.ts getServiceSupabaseClient): before that, the old
-- routes still need the grants removed here.
--
-- Do not grant any of this back to anon or authenticated: the public key is in
-- every page. tests/unit/fantasy-server-only.test.mjs fails if a later
-- migration does.
-- Rollback: roll the site code back only after this. GRANT INSERT on the two
-- tables, SELECT on fantasy_entries_public, SELECT (id, code, name, created_at)
-- on fantasy_leagues (never the whole table: created_by is an email address)
-- and EXECUTE on the two functions, to anon and authenticated; re-create the two INSERT
-- policies (20261016_fantasy_entries_insert_hardening.sql,
-- 20260422_security_advisor_fixes.sql) and "Anon can read leagues".

BEGIN;

REVOKE ALL ON public.fantasy_entries, public.fantasy_entries_public, public.fantasy_leagues FROM PUBLIC, anon, authenticated;
-- Column grants survive a table-level revoke only when made separately; name them.
REVOKE SELECT (id, code, name, created_at) ON public.fantasy_leagues FROM anon, authenticated;
REVOKE ALL ON FUNCTION public.fantasy_entries_masked() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.find_fantasy_entry_by_email(text, text) FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.fantasy_entries, public.fantasy_leagues TO service_role;
GRANT SELECT ON public.fantasy_entries_public TO service_role;
GRANT EXECUTE ON FUNCTION public.fantasy_entries_masked() TO service_role;
GRANT EXECUTE ON FUNCTION public.find_fantasy_entry_by_email(text, text) TO service_role;

DROP POLICY IF EXISTS "Anon can insert fantasy entries" ON public.fantasy_entries;
DROP POLICY IF EXISTS "Anon can insert leagues" ON public.fantasy_leagues;
DROP POLICY IF EXISTS "Anon can read leagues" ON public.fantasy_leagues;

-- What the dropped INSERT policy checked, now for every writer.
ALTER TABLE public.fantasy_entries DROP CONSTRAINT IF EXISTS fantasy_entries_shape;
ALTER TABLE public.fantasy_entries ADD CONSTRAINT fantasy_entries_shape CHECK (
  email ~* '^[^\s@]+@[^\s@]+\.[^\s@]+$' AND char_length(email) <= 254
  AND jsonb_typeof(picks) = 'array'
  AND jsonb_array_length(picks) BETWEEN 1 AND 8
  AND NOT jsonb_path_exists(picks, 'strict $[*] ? (@.type() != "string")')
  AND total_cost >= 0
  AND char_length(season) BETWEEN 4 AND 30
  AND char_length(coalesce(team_name, '')) <= 50
  AND char_length(coalesce(league_name, '')) <= 50
) NOT VALID;

-- Leagues: the server sets the time, as fantasy_entries already does.
CREATE OR REPLACE FUNCTION public.fantasy_leagues_force_created_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
BEGIN
  NEW.created_at := now();
  RETURN NEW;
END;
$function$;
DROP TRIGGER IF EXISTS fantasy_leagues_force_created_at ON public.fantasy_leagues;
CREATE TRIGGER fantasy_leagues_force_created_at
  BEFORE INSERT ON public.fantasy_leagues
  FOR EACH ROW EXECUTE FUNCTION public.fantasy_leagues_force_created_at();

COMMIT;
