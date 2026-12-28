-- BRO-9790: one-off data cleanup, approved by the owner on 2026-12-22.
-- verify-schema: skip
--
-- Removes the 23 extra copies of ratings that were saved twice by a retry or a
-- repeated import. A row goes only when another row of the same reader matches
-- it on every field the reader can set, and the copies were created within 15
-- minutes of each other. Rows whose notes differ are kept: they may be real
-- repeat visits. The app-side fix is src/lib/review-save.ts.
--
-- All or nothing: any count other than 23, or a photo on a row to be removed,
-- aborts the transaction. The removed rows are kept in ops_backup, which the
-- API roles cannot read, and follow the account if the reader deletes it.
-- Undo: insert the rows of ops_backup.reviews_dupes_20261223 into public.reviews.
BEGIN;

LOCK TABLE public.reviews IN SHARE ROW EXCLUSIVE MODE;

CREATE SCHEMA IF NOT EXISTS ops_backup;
REVOKE ALL ON SCHEMA ops_backup FROM PUBLIC, anon, authenticated;

CREATE TABLE ops_backup.reviews_dupes_20261223 (LIKE public.reviews);
ALTER TABLE ops_backup.reviews_dupes_20261223 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ops_backup.reviews_dupes_20261223 FROM PUBLIC, anon, authenticated;
ALTER TABLE ops_backup.reviews_dupes_20261223
  ADD FOREIGN KEY (user_id) REFERENCES auth.users (id) ON DELETE CASCADE;

INSERT INTO ops_backup.reviews_dupes_20261223
SELECT r.* FROM public.reviews r
WHERE r.id IN (
  SELECT id FROM (
    SELECT v.id,
      row_number() OVER (g ORDER BY v.created_at, v.id) AS copy_no,
      max(v.created_at) OVER g - min(v.created_at) OVER g AS span
    FROM public.reviews v
    JOIN auth.users u ON u.id = v.user_id
    WHERE u.email NOT ILIKE '%@broadwayscorecard.com'
      AND v.created_at < '2026-12-23T00:00:00Z'
    WINDOW g AS (PARTITION BY v.user_id, v.show_id, v.date_seen, v.rating,
      coalesce(v.review_text, ''), v.time_slot, v.curtain_time,
      coalesce(v.seat, ''), v.visibility)
  ) d
  WHERE d.copy_no > 1 AND d.span <= interval '15 minutes'
);

DO $$
DECLARE
  n integer;
BEGIN
  SELECT count(*) INTO n FROM ops_backup.reviews_dupes_20261223;
  IF n <> 23 THEN
    RAISE EXCEPTION 'expected 23 duplicate rows, found %', n;
  END IF;
  IF EXISTS (SELECT 1 FROM public.user_review_photos p
             JOIN ops_backup.reviews_dupes_20261223 b ON b.id = p.review_id) THEN
    RAISE EXCEPTION 'a row to be removed has a photo';
  END IF;
  DELETE FROM public.reviews
  WHERE id IN (SELECT id FROM ops_backup.reviews_dupes_20261223);
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 23 THEN
    RAISE EXCEPTION 'expected to delete 23 rows, deleted %', n;
  END IF;
END $$;

COMMIT;
