-- Fantasy entry insert rules (BRO-5424). Run by tests/unit/fantasy-entries-sql.test.mjs
-- after every migration that touches fantasy_entries, in filename order.

-- The draft route's insert (no RETURNING) works for the server.
SET ROLE service_role;
INSERT INTO public.fantasy_entries (email, picks, total_cost, season)
  VALUES ('ok@example.com', '["wanted-2022","evita-2027"]', 57, '2026-2027');
RESET ROLE;
SELECT t.ok((SELECT count(*) FROM public.fantasy_entries WHERE email = 'ok@example.com') = 1,
  'the server insert (the draft route) succeeds');

-- Backdating is ignored: created_at is the server clock.
SET ROLE service_role;
INSERT INTO public.fantasy_entries (email, picks, total_cost, season, created_at)
  VALUES ('backdate@example.com', '["wanted-2022"]', 23, '2026-2027', '2026-09-30T12:00:00Z');
RESET ROLE;
SELECT t.ok((SELECT created_at > now() - interval '1 minute' FROM public.fantasy_entries WHERE email = 'backdate@example.com'),
  'a client-supplied created_at is replaced with now()');

-- Row shapes that would crash the leaderboard or exceed the roster are refused.
SET ROLE service_role;
SELECT t.fails($$INSERT INTO public.fantasy_entries (email, picks, total_cost, season) VALUES ('obj@example.com', '[{"x":1}]', 0, '2026-2027')$$,
  'an object pick is refused');
SELECT t.fails($$INSERT INTO public.fantasy_entries (email, picks, total_cost, season) VALUES ('nest@example.com', '[["a"]]', 0, '2026-2027')$$,
  'a nested-array pick is refused');
SELECT t.fails($$INSERT INTO public.fantasy_entries (email, picks, total_cost, season) VALUES ('nine@example.com', '["a","b","c","d","e","f","g","h","i"]', 0, '2026-2027')$$,
  'nine picks are refused');
SELECT t.fails($$INSERT INTO public.fantasy_entries (email, picks, total_cost, season) VALUES ('none@example.com', '[]', 0, '2026-2027')$$,
  'zero picks are refused');
SELECT t.fails($$INSERT INTO public.fantasy_entries (email, picks, total_cost, season) VALUES ('not-an-email', '["a"]', 0, '2026-2027')$$,
  'a malformed email is still refused');
RESET ROLE;

SET ROLE service_role;
SELECT t.ok((SELECT count(*) FROM public.fantasy_entries_public) = 2, 'the server reads both entries through the masked view');
SELECT t.ok((SELECT count(*) FROM public.find_fantasy_entry_by_email('ok@example.com', '2026-2027')) = 1, 'the server finds an entry by email');
INSERT INTO public.fantasy_leagues (code, name, created_by, created_at)
  SELECT 'aaaaa' || n, 'League ' || n, 'creator@example.com', '2020-01-01' FROM generate_series(1, 5) n;
SELECT t.ok((SELECT count(*) FROM (SELECT code, name, created_at FROM public.fantasy_leagues WHERE code = 'aaaaa1') s) = 1,
  'the server reads a league by its invite code');
SELECT t.ok((SELECT min(created_at) > now() - interval '1 minute' FROM public.fantasy_leagues), 'a league cannot be backdated');
SELECT t.fails($q$INSERT INTO public.fantasy_leagues (code, name, created_by) VALUES ('bbbbbb', 'League 6', 'creator@example.com')$q$,
  'the five-a-day league cap still fires for the server');
RESET ROLE;

-- The public key and a signed-in reader get nothing, whichever way they ask.
CREATE FUNCTION t.fantasy_closed(who TEXT) RETURNS VOID LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM t.fails($q$SELECT 1 FROM public.fantasy_entries$q$, who || ' cannot read entries');
  PERFORM t.fails($q$SELECT 1 FROM public.fantasy_entries_public$q$, who || ' cannot read the masked view');
  PERFORM t.fails($q$SELECT * FROM public.fantasy_entries_masked()$q$, who || ' cannot call the masked list');
  PERFORM t.fails($q$SELECT * FROM public.find_fantasy_entry_by_email('ok@example.com', '2026-2027')$q$, who || ' cannot look up an email');
  PERFORM t.fails($q$SELECT code FROM public.fantasy_leagues$q$, who || ' cannot list leagues');
  PERFORM t.fails($q$SELECT created_by FROM public.fantasy_leagues$q$, who || ' cannot read created_by');
  PERFORM t.fails($q$INSERT INTO public.fantasy_leagues (code, name, created_by) VALUES ('cccccc', 'League X', 'x@example.com')$q$, who || ' cannot add a league');
  PERFORM t.fails($q$INSERT INTO public.fantasy_entries (email, picks, total_cost, season) VALUES ('anon@example.com', '["a"]', 0, '2026-2027')$q$, who || ' cannot add an entry');
END $f$;
GRANT EXECUTE ON FUNCTION t.fantasy_closed(TEXT) TO anon, authenticated;
SET ROLE anon;
SELECT t.fantasy_closed('anon');
RESET ROLE;
SET ROLE authenticated;
SELECT t.fantasy_closed('authenticated');
RESET ROLE;
SELECT t.ok(true, 'all assertions passed');
