-- Moving a diary entry to the page that now covers it (BRO-10189). Run by tests/unit/diary-refiles-sql.test.mjs.
\set u '00000000-0000-4000-8000-000000000001'
\set v '00000000-0000-4000-8000-000000000002'
INSERT INTO auth.users (id) VALUES (:'u'), (:'v');
INSERT INTO public.profiles (id) VALUES (:'u'), (:'v');
INSERT INTO public.reviews (id, user_id, show_id, rating, review_text, date_seen) VALUES
  ('10000000-0000-4000-8000-000000000001', :'u', 'copy', 4.5, 'my note', '2022-09-25'),
  ('10000000-0000-4000-8000-000000000002', :'v', 'copy', 3, NULL, '2022-09-26'),
  ('10000000-0000-4000-8000-000000000003', :'v', 'page', 3, NULL, '2022-09-26'),
  ('10000000-0000-4000-8000-000000000004', :'v', 'copy', 2, NULL, '2022-10-01');
INSERT INTO public.watchlist (id, user_id, show_id) VALUES
  ('20000000-0000-4000-8000-000000000001', :'u', 'copy'), ('20000000-0000-4000-8000-000000000002', :'v', 'copy'), ('20000000-0000-4000-8000-000000000003', :'v', 'page');
INSERT INTO public.list_items (id, list_id, show_id) VALUES ('30000000-0000-4000-8000-000000000001', :'u', 'copy');

SET ROLE service_role;
SELECT t.ok(public.refile_diary_entry('b1', 'reviews', '10000000-0000-4000-8000-000000000001', 'copy', 'page', 'same-run', '2021-01-01') = 'gone', 'not if the visit date changed since the page was chosen');
SELECT t.ok(public.refile_diary_entry('b1', 'reviews', '10000000-0000-4000-8000-000000000001', 'copy', 'page', 'same-run', '2022-09-25') = 'moved', 'a visit moves');
SELECT t.ok((SELECT show_id = 'page' AND rating = 4.5 AND review_text = 'my note' AND date_seen = '2022-09-25' FROM public.reviews WHERE id = '10000000-0000-4000-8000-000000000001'), 'rating, note and date untouched');
SELECT t.ok(public.refile_diary_entry('b1', 'reviews', '10000000-0000-4000-8000-000000000002', 'copy', 'page', 'same-run', '2022-09-26') = 'has-page-already', 'the same visit is not doubled');
SELECT t.ok(public.refile_diary_entry('b1', 'reviews', '10000000-0000-4000-8000-000000000004', 'copy', 'page', 'same-run', '2022-10-01') = 'moved', 'a second visit on another day moves');
SELECT t.ok(public.refile_diary_entry('b1', 'reviews', '10000000-0000-4000-8000-000000000009', 'copy', 'page', 'same-run', '2022-10-01') = 'gone', 'a deleted entry');
SELECT t.ok(public.refile_diary_entry('b1', 'watchlist', '20000000-0000-4000-8000-000000000001', 'copy', 'page', 'same-run') = 'moved', 'a wish-list row moves');
SELECT t.ok(public.refile_diary_entry('b1', 'watchlist', '20000000-0000-4000-8000-000000000002', 'copy', 'page', 'same-run') = 'has-page-already', 'a wish-list row is not doubled');
SELECT t.ok(public.refile_diary_entry('b1', 'list_items', '30000000-0000-4000-8000-000000000001', 'copy', 'page', 'same-run') = 'moved', 'a list row moves');
SELECT t.fails($q$SELECT public.refile_diary_entry('b1', 'profiles', '30000000-0000-4000-8000-000000000001', 'copy', 'page', 'x')$q$, 'no other table');
SELECT t.ok((SELECT count(*) = 4 FROM public.diary_refiles), 'one record per move, none for the rest');

-- The reader puts it back: it stays put.
UPDATE public.reviews SET show_id = 'copy' WHERE id = '10000000-0000-4000-8000-000000000004';
SELECT t.ok(public.refile_diary_entry('b2', 'reviews', '10000000-0000-4000-8000-000000000004', 'copy', 'page', 'same-run', '2022-10-01') = 'moved-before', 'never moved twice');

-- Undo leaves what the reader changed.
INSERT INTO public.watchlist (user_id, show_id) VALUES (:'u', 'copy');
SELECT t.ok(public.undo_diary_refiles('b1') = 2, 'undo puts back what it can; one clash does not stop the rest');
SELECT t.ok((SELECT show_id = 'copy' FROM public.reviews WHERE id = '10000000-0000-4000-8000-000000000001'), 'undone');
SELECT t.ok(public.refile_diary_entry('b3', 'reviews', '10000000-0000-4000-8000-000000000001', 'copy', 'page', 'same-run', '2022-09-25') = 'moved-before', 'an undo outlasts the next nightly run');
RESET ROLE;

-- Readers cannot see or call any of it.
SET ROLE authenticated;
SELECT t.fails('SELECT * FROM public.diary_refiles', 'readers cannot read the record');
SELECT t.fails($q$SELECT public.refile_diary_entry('b', 'reviews', '10000000-0000-4000-8000-000000000001', 'page', 'x', 'x')$q$, 'readers cannot move entries');
SELECT t.fails($q$SELECT public.undo_diary_refiles('b1')$q$, 'readers cannot undo');
RESET ROLE;
SELECT t.ok(true, 'diary refiles: all assertions passed');
