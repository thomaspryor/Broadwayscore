-- BRO-9799: created_by is for the server-side daily cap only. Column-level
-- grants keep it out of anon/authenticated reads (same shape as
-- 20261014_user_show_stubs_hide_created_by.sql). Inserts are unaffected
-- (return=minimal), and enforce_fantasy_leagues_rate_limit is SECURITY DEFINER.
-- Safe before or after the route change: the old route ignores a failed cap read and the trigger still caps.
-- Rollback: GRANT SELECT ON fantasy_leagues TO anon, authenticated;
REVOKE SELECT ON fantasy_leagues FROM anon, authenticated;
GRANT SELECT (id, code, name, created_at) ON fantasy_leagues TO anon, authenticated;
-- NOTE: a column added to this table later is invisible to anon/authenticated until granted here.
