-- SQL tests for supabase/migrations/20261229c_user_own_shows.sql (BRO-10232).
-- Run after the plan and diary share migrations: it replaces their readers.
INSERT INTO auth.users (id) VALUES
  ('11111111-1111-1111-1111-111111111111'),
  ('22222222-2222-2222-2222-222222222222');
INSERT INTO public.profiles (id, display_name) VALUES
  ('11111111-1111-1111-1111-111111111111', 'A'),
  ('22222222-2222-2222-2222-222222222222', 'B');

SET ROLE authenticated;
SELECT t.as_user('11111111-1111-1111-1111-111111111111');
INSERT INTO public.user_own_shows (id, user_id, title, venue, created_at)
VALUES ('own-aaaaaaaa-0000-4000-8000-000000000001', '11111111-1111-1111-1111-111111111111', 'School Grease', 'Northwood High', '2001-01-01');
SELECT t.ok((SELECT count(*) FROM public.user_own_shows) = 1, 'the owner reads their show');
SELECT t.ok((SELECT created_at > now() - interval '1 minute' FROM public.user_own_shows), 'the server sets created_at');
SELECT t.fails($$INSERT INTO public.user_own_shows (id, user_id, title) VALUES ('wicked-2003', '11111111-1111-1111-1111-111111111111', 'X')$$, 'a catalog id is refused');
SELECT t.fails($$INSERT INTO public.user_own_shows (id, user_id, title) VALUES ('own-aaaaaaaa-0000-4000-8000-000000000002', '11111111-1111-1111-1111-111111111111', '   ')$$, 'a blank name is refused');
SELECT t.fails($$INSERT INTO public.user_own_shows (id, user_id, title) VALUES ('own-aaaaaaaa-0000-4000-8000-000000000002', '11111111-1111-1111-1111-111111111111', repeat('x', 201))$$, 'a long name is refused');
SELECT t.fails($$INSERT INTO public.user_own_shows (id, user_id, title) VALUES ('own-aaaaaaaa-0000-4000-8000-000000000002', '22222222-2222-2222-2222-222222222222', 'X')$$, 'adding for someone else is refused');
UPDATE public.user_own_shows SET title = 'Grease', city = 'Chicago';
SELECT t.ok((SELECT title = 'Grease' AND city = 'Chicago' FROM public.user_own_shows), 'the owner edits their show');
SELECT t.fails($$UPDATE public.user_own_shows SET user_id = '22222222-2222-2222-2222-222222222222'$$, 'the owner cannot hand it over');
SELECT t.fails($$UPDATE public.user_own_shows SET id = 'own-aaaaaaaa-0000-4000-8000-000000000009'$$, 'the id never changes');

SELECT t.as_user('22222222-2222-2222-2222-222222222222');
SELECT t.ok((SELECT count(*) FROM public.user_own_shows) = 0, 'another reader sees nothing');
UPDATE public.user_own_shows SET title = 'Hacked';
RESET ROLE;
SELECT t.ok((SELECT title FROM public.user_own_shows) = 'Grease', 'another reader changes nothing');
SET ROLE anon;
SELECT t.as_user(NULL);
SELECT t.fails($$SELECT * FROM public.user_own_shows$$, 'signed out cannot read added shows');
RESET ROLE;

-- Share links: the hand-added show never leaves.
INSERT INTO public.reviews (user_id, show_id, rating, date_seen, review_text) VALUES
  ('11111111-1111-1111-1111-111111111111', 'own-aaaaaaaa-0000-4000-8000-000000000001', 5, current_date - 3, 'My kid was Danny'),
  ('11111111-1111-1111-1111-111111111111', 'own-shakespeare-2019', 4, current_date - 4, NULL),
  ('11111111-1111-1111-1111-111111111111', 'wicked-2003', 4, current_date - 5, NULL);
INSERT INTO public.watchlist (user_id, show_id, planned_date) VALUES
  ('11111111-1111-1111-1111-111111111111', 'own-aaaaaaaa-0000-4000-8000-000000000001', current_date + 3),
  ('11111111-1111-1111-1111-111111111111', 'hamilton-2015', current_date + 4);
INSERT INTO public.diary_shares (user_id, display_name, show_text) VALUES ('11111111-1111-1111-1111-111111111111', 'A', true);
INSERT INTO public.plan_shares (user_id, display_name) VALUES ('11111111-1111-1111-1111-111111111111', 'A');
SELECT set_config('t.d', (SELECT token FROM public.diary_shares), false) \gset
SELECT set_config('t.p', (SELECT token FROM public.plan_shares), false) \gset
SET ROLE anon;
SELECT t.as_user(NULL);
SELECT t.ok(public.get_shared_diary(current_setting('t.d'))::text LIKE '%wicked-2003%'
        AND public.get_shared_diary(current_setting('t.d'))::text LIKE '%own-shakespeare-2019%', 'a shared diary still lists catalog shows');
SELECT t.ok(public.get_shared_diary(current_setting('t.d'))::text NOT LIKE '%own-aaaaaaaa%'
        AND public.get_shared_diary(current_setting('t.d'))::text NOT LIKE '%Danny%', 'a shared diary leaves out hand-added shows');
SELECT t.ok(public.get_shared_plans(current_setting('t.p'))::text LIKE '%hamilton-2015%', 'shared plans still list catalog shows');
SELECT t.ok(public.get_shared_plans(current_setting('t.p'))::text NOT LIKE '%own-aaaaaaaa%', 'shared plans leave out hand-added shows');
RESET ROLE;

-- The daily cap, and account deletion.
INSERT INTO public.user_own_shows (id, user_id, title)
SELECT 'own-bbbbbbbb-0000-4000-8000-' || lpad(n::text, 12, '0'), '22222222-2222-2222-2222-222222222222', 'S' || n FROM generate_series(1, 200) n;
SELECT t.fails($$INSERT INTO public.user_own_shows (id, user_id, title) VALUES ('own-bbbbbbbb-0000-4000-8000-000000000999', '22222222-2222-2222-2222-222222222222', 'X')$$, 'the 201st in a day is refused');
DELETE FROM public.profiles WHERE id = '11111111-1111-1111-1111-111111111111';
SELECT t.ok(NOT EXISTS (SELECT 1 FROM public.user_own_shows WHERE user_id = '11111111-1111-1111-1111-111111111111'), 'deleting the account deletes its shows');
