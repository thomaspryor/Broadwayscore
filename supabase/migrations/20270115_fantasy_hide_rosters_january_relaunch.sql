-- Fantasy League January 2027 relaunch (BRO-9358). APPLY ON LAUNCH MORNING ONLY,
-- with the land that moves src/config/fantasy-season.json to the January dates
-- (apply-migration.yml, manual). Applied early, it would hide the six October
-- teams' rosters and remove them from the season before anyone has been told.
--
-- 1. Rosters stay hidden until the new draft deadline (Sun Feb 14 2027,
--    11:59pm ET = 2027-02-15T04:59:59Z). Same functions as
--    20261019_fantasy_hide_rosters_until_draft_closes.sql with only the date
--    changed. THE DEADLINE MUST EQUAL draftDeadline IN fantasy-season.json;
--    tests/unit/fantasy-roster-privacy.test.ts checks the newest
--    hide_rosters migration against it.
-- 2. The six teams drafted on Oct 30-31 2026, the one day the game was public,
--    move to season '2026-2027-october'. The owner chose to retire them and
--    invite those players to draft again; the (email, season) unique key
--    (fantasy_entries_email_season_key) would otherwise refuse their new team.
--    The leaderboard already ignores entries created before draftOpens.
--
-- Rollback: re-run 20261019_fantasy_hide_rosters_until_draft_closes.sql, THEN
--   20261224c_fantasy_server_only.sql (the October file grants the public key
--   access again; the second one closes it), and
--   UPDATE public.fantasy_entries SET season = '2026-2027' WHERE season = '2026-2027-october';

CREATE OR REPLACE FUNCTION public.fantasy_entries_masked()
RETURNS TABLE (
  id                          uuid,
  display_email               text,
  team_name                   text,
  league_name                 text,
  picks                       jsonb,
  total_cost                  integer,
  picks_prices_snapshot       jsonb,
  price_version_at_submission text,
  season                      text,
  created_at                  timestamptz
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT id,
         public.mask_email(email) AS display_email,
         team_name,
         league_name,
         CASE WHEN now() > timestamptz '2027-02-15T04:59:59Z' THEN picks
              WHEN jsonb_typeof(picks) = 'array'
                THEN (SELECT COALESCE(jsonb_agg('hidden'::text), '[]'::jsonb) FROM jsonb_array_elements(picks))
              ELSE '[]'::jsonb END AS picks,
         CASE WHEN now() > timestamptz '2027-02-15T04:59:59Z' THEN total_cost ELSE NULL END AS total_cost,
         CASE WHEN now() > timestamptz '2027-02-15T04:59:59Z' THEN picks_prices_snapshot ELSE NULL END AS picks_prices_snapshot,
         price_version_at_submission,
         season,
         created_at
    FROM public.fantasy_entries
$function$;

CREATE OR REPLACE FUNCTION public.find_fantasy_entry_by_email(p_email text, p_season text)
RETURNS TABLE (
  id                          uuid,
  display_email               text,
  team_name                   text,
  league_name                 text,
  picks                       jsonb,
  total_cost                  integer,
  picks_prices_snapshot       jsonb,
  price_version_at_submission text,
  season                      text,
  created_at                  timestamptz
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT id,
         public.mask_email(email) AS display_email,
         team_name,
         league_name,
         CASE WHEN now() > timestamptz '2027-02-15T04:59:59Z' THEN picks
              WHEN jsonb_typeof(picks) = 'array'
                THEN (SELECT COALESCE(jsonb_agg('hidden'::text), '[]'::jsonb) FROM jsonb_array_elements(picks))
              ELSE '[]'::jsonb END AS picks,
         CASE WHEN now() > timestamptz '2027-02-15T04:59:59Z' THEN total_cost ELSE NULL END AS total_cost,
         CASE WHEN now() > timestamptz '2027-02-15T04:59:59Z' THEN picks_prices_snapshot ELSE NULL END AS picks_prices_snapshot,
         price_version_at_submission,
         season,
         created_at
    FROM public.fantasy_entries
   WHERE lower(email) = lower(p_email)
     AND season = p_season
   LIMIT 1
$function$;

-- Server only since 20261224c_fantasy_server_only.sql. CREATE OR REPLACE keeps
-- the closed grants; repeated here so this file never reopens them.
REVOKE ALL ON FUNCTION public.fantasy_entries_masked() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.find_fantasy_entry_by_email(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fantasy_entries_masked() TO service_role;
GRANT EXECUTE ON FUNCTION public.find_fantasy_entry_by_email(text, text) TO service_role;

UPDATE public.fantasy_entries
   SET season = '2026-2027-october'
 WHERE season = '2026-2027'
   AND created_at < '2027-01-15T05:00:00Z'::timestamptz;
