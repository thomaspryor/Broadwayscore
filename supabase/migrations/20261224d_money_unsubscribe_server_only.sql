-- APPLY AFTER the site code that calls this with the service key is live
-- (src/app/api/unsubscribe/route.ts).
-- Rollback: GRANT EXECUTE ... TO anon, authenticated.
-- The unsubscribe route now calls this with the service key after it has
-- checked the link, so the public key no longer needs it.
REVOKE ALL ON FUNCTION public.money_scorecard_unsubscribe(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.money_scorecard_unsubscribe(text) TO service_role;

