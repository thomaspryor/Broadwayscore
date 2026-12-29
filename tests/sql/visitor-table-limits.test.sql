-- Limits on what a visitor can write (BRO-9877). Run by tests/unit/visitor-table-limits-sql.test.mjs.
INSERT INTO auth.users (id, deleted_at) VALUES
  ('00000000-0000-4000-8000-000000000001', NULL), ('00000000-0000-4000-8000-000000000002', NULL),
  ('00000000-0000-4000-8000-000000000003', now());

-- Added shows: the id must be the one that belongs to the production.
SELECT t.as_user('00000000-0000-4000-8000-000000000001');
SET ROLE authenticated;
INSERT INTO public.user_show_stubs (id, title, category, mezz_prod_id, created_by, poster_url, created_at) VALUES
  ('operation-mincemeat-west-end-mzAb12', 'Operation Mincemeat', 'west-end', 'Ab12', '00000000-0000-4000-8000-000000000001', 'https://www.theaterdiary.com/a.jpg', '2020-01-01'),
  ('other-off-broadway-mzCd34', repeat('x', 900), 'off-broadway', 'Cd34', '00000000-0000-4000-8000-000000000001', 'https://theaterdiary.com.evil.example/a.jpg', now());
SELECT t.fails($q$INSERT INTO public.user_show_stubs (id, title, category, mezz_prod_id, created_by) VALUES ('hamilton', 'x', 'west-end', 'Ab13', '00000000-0000-4000-8000-000000000001')$q$, 'a stub cannot take a catalogue id');
SELECT t.fails($q$INSERT INTO public.user_show_stubs (id, title, category, mezz_prod_id, created_by) VALUES ('a-west-end-mzZz99', 'x', 'west-end', 'Ab13', '00000000-0000-4000-8000-000000000001')$q$, 'a stub cannot name another production');
SELECT t.fails($q$INSERT INTO public.user_show_stubs (id, title, category, mezz_prod_id, created_by) VALUES ('a/../b-west-end-mzAb13', 'x', 'west-end', 'Ab13', '00000000-0000-4000-8000-000000000001')$q$, 'a stub id has slug characters only');
RESET ROLE;
SELECT t.ok((SELECT created_at > now() - interval '1 minute' AND poster_url IS NOT NULL FROM public.user_show_stubs WHERE mezz_prod_id = 'Ab12'), 'stub: server clock, catalogue poster kept');
SELECT t.ok((SELECT length(title) = 300 AND poster_url IS NULL FROM public.user_show_stubs WHERE mezz_prod_id = 'Cd34'), 'stub: long title cut, foreign poster dropped');
SET ROLE authenticated;
INSERT INTO public.user_show_stubs (id, title, category, mezz_prod_id, created_by)
  SELECT 's-west-end-mzN' || n, 's', 'west-end', 'N' || n, '00000000-0000-4000-8000-000000000001' FROM generate_series(1, 198) n;
SELECT t.fails($q$INSERT INTO public.user_show_stubs (id, title, category, mezz_prod_id, created_by) VALUES ('s-west-end-mzLast', 's', 'west-end', 'Last', '00000000-0000-4000-8000-000000000001')$q$, 'the 201st added show in a day is refused');

-- Unmatched imports: the queue columns belong to the nightly job.
INSERT INTO public.unmatched_imports (user_id, source, title, mezz_show_id, attempt_count, created_at, resolved_at)
  VALUES ('00000000-0000-4000-8000-000000000001', 'mezzanine', 'A', 'x,y', -9999, '2000-01-01', now());
RESET ROLE;
SELECT t.ok((SELECT attempt_count = 0 AND resolved_at IS NULL AND mezz_show_id IS NULL AND created_at > now() - interval '1 minute' FROM public.unmatched_imports), 'import row: queue columns reset');
SET ROLE authenticated;
INSERT INTO public.unmatched_imports (user_id, source, title) SELECT '00000000-0000-4000-8000-000000000001', 's', 'T' || n FROM generate_series(1, 1200) n;
RESET ROLE;
SELECT t.ok((SELECT count(*) = 1000 FROM public.unmatched_imports), 'import rows stop at 1000 a day, without an error');

-- Call counters: a deleted account does not count.
SELECT t.fails($q$INSERT INTO public.import_fetch_log (user_id, slug) VALUES ('00000000-0000-4000-8000-000000000003', 'a')$q$, 'a deleted account cannot log an import fetch');
SELECT t.fails($q$INSERT INTO public.mezzanine_search_log (user_id, query) VALUES ('00000000-0000-4000-8000-00000000000f', 'a')$q$, 'an unknown account cannot log a search');
INSERT INTO public.import_fetch_log (user_id, slug) VALUES ('00000000-0000-4000-8000-000000000001', 'a');

-- Screenshot calls: 2 an hour, 3 a day, 3 for everyone here.
SET ROLE service_role;
SELECT t.ok(public.reserve_theatr_screenshot_call('00000000-0000-4000-8000-000000000001', 6, 2, 3, 3) = 'ok', 'screenshot call 1');
SELECT t.ok(public.reserve_theatr_screenshot_call('00000000-0000-4000-8000-000000000001', 6, 2, 3, 3) = 'ok', 'screenshot call 2');
SELECT t.ok(public.reserve_theatr_screenshot_call('00000000-0000-4000-8000-000000000001', 6, 2, 3, 3) = 'rate_limited', 'screenshot call 3 is over the hourly limit');
SELECT t.ok(public.reserve_theatr_screenshot_call('00000000-0000-4000-8000-000000000002', 1, 2, 3, 3) = 'ok', 'another account still gets a call');
SELECT t.ok(public.reserve_theatr_screenshot_call('00000000-0000-4000-8000-000000000002', 1, 2, 3, 3) = 'busy', 'the all-visitors limit answers busy');
SELECT t.ok(public.reserve_theatr_screenshot_call('00000000-0000-4000-8000-000000000003', 1, 2, 3, 3) = 'unauthorized', 'a deleted account gets nothing');
RESET ROLE;
SELECT t.ok((SELECT count(*) = 3 FROM public.theatr_screenshot_log), 'refused calls leave no row');
-- Playbill scans count on their own (BRO-10205): Theatr is at every limit here, and neither blocks the other.
SET ROLE service_role;
SELECT t.ok(public.reserve_photo_read_call('00000000-0000-4000-8000-000000000001', 1, 1, 3, 2, 'playbill') = 'ok', 'a Playbill scan works after the Theatr limit');
SELECT t.ok(public.reserve_photo_read_call('00000000-0000-4000-8000-000000000001', 1, 1, 3, 2, 'playbill') = 'rate_limited', 'Playbill scans have an hourly limit');
SELECT t.ok(public.reserve_theatr_screenshot_call('00000000-0000-4000-8000-000000000001', 6, 3, 3, 4) = 'ok', 'a Playbill scan does not use up a Theatr call');
SELECT t.fails($q$SELECT public.reserve_photo_read_call('00000000-0000-4000-8000-000000000001', 1, 9, 9, 9, 'other')$q$, 'an unknown kind is refused');
RESET ROLE;
SET ROLE authenticated;
SELECT t.fails($q$SELECT public.reserve_photo_read_call('00000000-0000-4000-8000-000000000001', 1, 9, 9, 9, 'playbill')$q$, 'a visitor cannot call the photo reservation');
RESET ROLE;
-- Deleting an account moves its recent rows to the zero id; that update must pass.
UPDATE public.theatr_screenshot_log SET user_id = '00000000-0000-0000-0000-000000000000' WHERE user_id = '00000000-0000-4000-8000-000000000002';
SET ROLE authenticated;
SELECT t.fails($q$SELECT public.reserve_theatr_screenshot_call('00000000-0000-4000-8000-000000000001', 6, 2, 3, 3)$q$, 'a visitor cannot call the reservation');
RESET ROLE;

-- Money sign-up: over the brake the caller hears about it.
SET ROLE anon;
SELECT count(public.money_scorecard_signup('reader' || n || '@real.example', 'fan', 'biz')) FROM generate_series(1, 60) n;
SELECT t.fails($q$SELECT public.money_scorecard_signup('late@real.example', 'fan', 'biz')$q$, 'sign-up 61 in a minute is refused, not reported as stored');
SELECT t.ok(public.money_scorecard_signup('reader1@real.example', 'fan', 'biz'), 'a returning address still passes');
RESET ROLE;
SELECT t.ok(true, 'visitor limits: all assertions passed');
