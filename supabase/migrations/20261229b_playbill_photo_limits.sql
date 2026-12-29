-- Playbill photo scans get their own limits (BRO-10205). They run in the
-- theatr-screenshot-import function and log to the same table, but a person
-- scanning a drawer of Playbills must not use up their Theatr import, or
-- everyone's. Each row says which kind it was, and each kind counts alone.
--
-- Apply before the code that goes with it, which calls reserve_photo_read_call.
-- The function the previous code calls keeps working and counts Theatr calls only.
-- Rollback: redeploy the previous theatr-screenshot-import and leave the database as it
-- is. The older limit query counts every row, so Playbill scans would use up Theatr's.

BEGIN;

ALTER TABLE public.theatr_screenshot_log ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'theatr';

CREATE OR REPLACE FUNCTION public.reserve_photo_read_call(
  p_user_id uuid, p_image_count integer, p_user_hourly integer, p_user_daily integer, p_all_daily integer, p_kind text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('theatr', 'playbill') THEN
    RAISE EXCEPTION 'unknown kind' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('reserve_theatr_screenshot_call'));
  IF NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_user_id AND u.deleted_at IS NULL) THEN
    RETURN 'unauthorized';
  END IF;
  IF (SELECT count(*) FROM public.theatr_screenshot_log
       WHERE kind = p_kind AND user_id = p_user_id AND created_at > now() - interval '1 hour') >= p_user_hourly
     OR (SELECT count(*) FROM public.theatr_screenshot_log
       WHERE kind = p_kind AND user_id = p_user_id AND created_at > now() - interval '24 hours') >= p_user_daily THEN
    RETURN 'rate_limited';
  END IF;
  IF (SELECT count(*) FROM public.theatr_screenshot_log
       WHERE kind = p_kind AND created_at > now() - interval '24 hours') >= p_all_daily THEN
    RETURN 'busy';
  END IF;
  INSERT INTO public.theatr_screenshot_log (user_id, image_count, kind) VALUES (p_user_id, p_image_count, p_kind);
  RETURN 'ok';
END;
$function$;
REVOKE ALL ON FUNCTION public.reserve_photo_read_call(uuid, integer, integer, integer, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_photo_read_call(uuid, integer, integer, integer, integer, text) TO service_role;

CREATE OR REPLACE FUNCTION public.reserve_theatr_screenshot_call(
  p_user_id uuid, p_image_count integer, p_user_hourly integer, p_user_daily integer, p_all_daily integer)
RETURNS text
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT public.reserve_photo_read_call(p_user_id, p_image_count, p_user_hourly, p_user_daily, p_all_daily, 'theatr');
$function$;
REVOKE ALL ON FUNCTION public.reserve_theatr_screenshot_call(uuid, integer, integer, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_theatr_screenshot_call(uuid, integer, integer, integer, integer) TO service_role;

COMMIT;
