-- Followable critics (BRO-9678): user_follows accepts critic:<slug> keys, and
-- follow_events carries the review's score for the alert text. Additive: every
-- existing key still passes, and existing rows keep score NULL.
--
-- Rollback: first revert scripts/write-follow-events.js (it sends score on every row), then (after DELETE FROM public.user_follows WHERE key LIKE 'critic:%', and
-- DELETE FROM public.follow_events WHERE show_id = '__baseline__:critic', so a retry starts seeded):
--   ALTER TABLE public.user_follows DROP CONSTRAINT user_follows_key_check;
--   ALTER TABLE public.user_follows ADD CONSTRAINT user_follows_key_check
--     CHECK (key ~ '^(tag|theater|person):[a-z0-9-]{1,120}$');
--   ALTER TABLE public.follow_events DROP COLUMN IF EXISTS score;

ALTER TABLE public.user_follows DROP CONSTRAINT IF EXISTS user_follows_key_check;
ALTER TABLE public.user_follows ADD CONSTRAINT user_follows_key_check
  CHECK (key ~ '^(tag|theater|person|critic):[a-z0-9-]{1,120}$');

ALTER TABLE public.follow_events ADD COLUMN IF NOT EXISTS score SMALLINT;
