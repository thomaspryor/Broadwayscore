// BRO-7171 owner challenge 2026-11-09: find the original url of reviews we
// only know from a quote, by trying free sources (not by rule).
// Run: node --test scripts/lib/gap-url-find.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const UF = require('./gap-url-find.js');

test('title tokens and slug score: whole words only, stop words dropped', () => {
  assert.deepEqual(UF.titleTokens('Julie'), ['julie']);
  assert.deepEqual(UF.titleTokens("The Curious Incident of the Dog in the Night-Time"), ['curious', 'incident', 'dog', 'night', 'time']);
  // the real Telegraph url found by the Wayback CDX scan (2026-11-09)
  assert.equal(UF.slugTitleScore('https://www.telegraph.co.uk/theatre/what-to-see/vanessa-kirby-crown-jewel-lacklustre-julie-national-theatre/', 'Julie'), 1);
  // "juliet" is not "julie"
  assert.equal(UF.slugTitleScore('https://www.telegraph.co.uk/theatre/what-to-see/juliet-shaftesbury-theatre-review-essentially-glorified-panto/', 'Julie'), 0);
});

test('date window: publishDate is tight, opening date wider, show-id year last', () => {
  assert.deepEqual(UF.dateWindow({ publishDate: '2018-06-08' }, null), { from: '20180604', to: '20180629', anchor: '20180608', anchorKind: 'publishDate' });
  assert.equal(UF.dateWindow({}, { openingDate: '2018-06-01' }).anchorKind, 'openingDate');
  assert.equal(UF.dateWindow({}, {}), null);
  assert.equal(UF.yearWindow('julie-west-end-2018').from, '20180101');
});

test('outlet profile and title-start dirs are learned from corpus urls', () => {
  const urls = [
    'https://www.telegraph.co.uk/theatre/what-to-see/nine-night-review-x/',
    'https://www.telegraph.co.uk/theatre/what-to-see/hamilton-review-y/',
    'https://www.telegraph.co.uk/culture/theatre/theatre-reviews/123/z.html',
    'https://web.archive.org/web/2018/https://www.telegraph.co.uk/theatre/a/',
  ];
  const p = UF.learnOutletProfile(urls);
  assert.deepEqual(p.hosts, ['telegraph.co.uk']);
  assert.deepEqual(p.prefixes, ['telegraph.co.uk/theatre', 'telegraph.co.uk/culture']);
  const dirs = UF.learnTitleStartDirs([{ url: urls[0], title: 'Nine Night' }, { url: urls[1], title: 'Hamilton' }]);
  assert.deepEqual(dirs, ['telegraph.co.uk/theatre/what-to-see/']);
});

test('aggregator outbound links: outlet hosts only, archive wrappers unwrapped, critic context kept', () => {
  const html = `<div><p>Dominic Cavendish, Telegraph</p><a href="https://www.telegraph.co.uk/theatre/what-to-see/julie-review/">Read</a>
    <a href="https://www.theguardian.com/stage/2018/jun/08/julie">Guardian</a>
    <a href="https://web.archive.org/web/20180609/https://www.telegraph.co.uk/theatre/what-to-see/julie-review/">dup</a></div>`;
  const links = UF.extractOutboundLinks(html, ['telegraph.co.uk']);
  assert.equal(links.length, 1);
  assert.match(links[0].context, /Cavendish/);
  const ranked = UF.rankCandidates([{ url: 'https://www.telegraph.co.uk/news/other/', context: '' }, links[0]], { title: 'Julie', criticName: 'Dominic Cavendish' });
  assert.equal(ranked[0].url, links[0].url);
});

test('CDX parsing drops amp/asset variants and urls whose slug does not name the show', () => {
  const txt = [
    'https://www.telegraph.co.uk/theatre/what-to-see/vanessa-kirby-crown-jewel-lacklustre-julie-national-theatre/ 20180608090700 200',
    'https://www.telegraph.co.uk/theatre/what-to-see/vanessa-kirby-crown-jewel-lacklustre-julie-national-theatre/amp/ 20180609080503 200',
    'https://www.telegraph.co.uk/theatre/what-to-see/juliet-stevenson-interview/ 20200729144856 200',
  ].join('\n');
  const c = UF.parseCdxCandidates(txt, 'Julie');
  assert.deepEqual(c.map((x) => x.url), ['https://www.telegraph.co.uk/theatre/what-to-see/vanessa-kirby-crown-jewel-lacklustre-julie-national-theatre/']);
});

test('index fetch retries 503 with backoff; a hard 404 is not retried', async () => {
  let n = 0;
  const deps = { fetchText: async () => { n++; if (n < 3) { const e = new Error('HTTP 503'); e.status = 503; throw e; } return 'ok'; } };
  assert.equal(await UF.fetchIndexWithRetry('q', deps, { tries: 3, baseMs: 0, sleep: async () => {} }), 'ok');
  assert.equal(n, 3);
  n = 0;
  const d404 = { fetchText: async () => { n++; const e = new Error('HTTP 404'); e.status = 404; throw e; } };
  await assert.rejects(UF.fetchIndexWithRetry('q', d404, { baseMs: 0, sleep: async () => {} }), /404/);
  assert.equal(n, 1);
});

test('WAYBACK_CDX: an index outage is an error (not "nothing found"), so it never counts as tried', async () => {
  const ctx = { review: { showId: 'julie-west-end-2018', outletId: 'telegraph', publishDate: '2018-06-08' }, show: null, title: 'Julie',
    profile: { hosts: ['telegraph.co.uk'], prefixes: ['telegraph.co.uk/theatre'] }, hosts: ['telegraph.co.uk'], titleDirs: [], priorCandidates: [{ url: 'https://www.telegraph.co.uk/theatre/what-to-see/vanessa-kirby-crown-jewel-lacklustre-julie-national-theatre/' }, { url: 'https://www.telegraph.co.uk/theatre/what-to-see/julie-review/' }] /* BRO-8827: in-budget Wayback = exact lookups of earlier methods' candidates */ };
  const down = { fetchText: async () => { const e = new Error('HTTP 503'); e.status = 503; throw e; }, indexBreaker: {}, indexRetry: { baseMs: 0, sleep: async () => {} } };
  const r = await UF.runMethod('WAYBACK_CDX', ctx, down);
  assert.equal(r.candidates.length, 0);
  assert.match(r.error, /503/);
  // the same scan answering finds the review
  const up = { fetchText: async () => 'https://www.telegraph.co.uk/theatre/what-to-see/vanessa-kirby-crown-jewel-lacklustre-julie-national-theatre/ 20180608090700 200\n', indexRetry: { baseMs: 0, sleep: async () => {} } };
  const r2 = await UF.runMethod('WAYBACK_CDX', ctx, up);
  assert.equal(r2.error, null);
  assert.equal(r2.candidates[0].url, 'https://www.telegraph.co.uk/theatre/what-to-see/vanessa-kirby-crown-jewel-lacklustre-julie-national-theatre/');
});

test('index circuit breaker: a 503-everywhere index costs at most 3 fetches per method per run, then index_down_this_run', async () => {
  const mk = (n) => ({ fetchText: async () => { n.c++; const e = new Error('HTTP 503'); e.status = 503; throw e; }, indexBreaker: {}, indexRetry: { baseMs: 0, sleep: async () => {} } });
  const ctx = { review: { showId: 'julie-west-end-2018', outletId: 'telegraph', publishDate: '2018-06-08' }, show: null, title: 'Julie',
    profile: { hosts: ['telegraph.co.uk'], prefixes: ['telegraph.co.uk/theatre'] }, hosts: ['telegraph.co.uk'], titleDirs: [], priorCandidates: [{ url: 'https://www.telegraph.co.uk/theatre/what-to-see/vanessa-kirby-crown-jewel-lacklustre-julie-national-theatre/' }] /* BRO-8827: in-budget Wayback = exact lookups of earlier methods' candidates */ };
  const n = { c: 0 }; const deps = mk(n);
  const r1 = await UF.runMethod('WAYBACK_CDX', ctx, deps);
  const after1 = n.c;
  assert.ok(after1 <= UF.INDEX_BREAKER_LIMIT, `fetches ${after1}`);
  assert.match(r1.error, /503|index_down_this_run/);
  const r2 = await UF.runMethod('WAYBACK_CDX', ctx, deps);
  assert.ok(n.c <= UF.INDEX_BREAKER_LIMIT, `fetches ${n.c}`);
  assert.match(r2.error, /^\[index_down_this_run\] WAYBACK_CDX /); // the review whose fetch opens the breaker carries the real failure (BRO-8542)
  // later gaps in the same run make no further fetches for that method
  const after2 = n.c;
  const r3 = await UF.runMethod('WAYBACK_CDX', ctx, deps);
  assert.equal(n.c, after2);
  assert.equal(r3.error, 'index_down_this_run');
  // a success resets the count
  const b = {}; let fail = true;
  const d2 = { fetchText: async () => { if (fail) { const e = new Error('HTTP 503'); e.status = 503; throw e; } return 'ok'; }, indexBreaker: b };
  await assert.rejects(UF.fetchIndexWithRetry('q', d2, { tries: 2, baseMs: 0, sleep: async () => {}, method: 'COMMON_CRAWL' }));
  fail = false;
  assert.equal(await UF.fetchIndexWithRetry('q', d2, { baseMs: 0, sleep: async () => {}, method: 'COMMON_CRAWL' }), 'ok');
  assert.equal(b.COMMON_CRAWL, 0);
});

test('url-find progress: union of live rows, errors and paid skips do not count; eligibility cools down', () => {
  const all = Object.fromEntries(UF.METHODS.map((m) => [m, 'no_candidates']));
  const row = (methods, ts, outcome = 'no_evidence') => ({ strategy: 'URL_FIND', outcome, ts, runId: 'r', detail: { policy: UF.URL_FIND_POLICY, refusalPolicy: UF.REFUSAL_POLICY, serpPolicy: UF.SERP_POLICY, methods } });
  // a row written under older evidence rules (no policy) never counts as done
  assert.equal(UF.urlFindProgress([{ strategy: 'URL_FIND', outcome: 'no_evidence', ts: '2026-11-09T01:00:00Z', detail: { methods: Object.fromEntries(UF.METHODS.map((m) => [m, 'no_candidates'])) } }]).missing.length, UF.METHODS.length);
  const now = Date.parse('2026-11-10T12:00:00Z');
  assert.deepEqual(UF.urlFindProgress([row({ ...all, SERP: 'skipped_paid' }, '2026-11-09T01:00:00Z')]).missing, ['SERP']);
  assert.deepEqual(UF.urlFindProgress([row({ ...all, SERP: 'skipped_paid' }, '2026-11-09T01:00:00Z'), row({ SERP: 'candidates_refused' }, '2026-11-10T01:00:00Z')]).missing, []);
  assert.deepEqual(UF.urlFindProgress([row({ ...all, WAYBACK_CDX: 'error' }, '2026-11-09T01:00:00Z')]).missing, ['WAYBACK_CDX']);
  // a non-evidence row (every method errored) carries nothing
  assert.equal(UF.urlFindProgress([row(all, '2026-11-09T01:00:00Z', 'non_evidence')]).missing.length, UF.METHODS.length);
  assert.equal(UF.urlFindEligibility([row({ AGG_LINK: 'no_candidates' }, '2026-11-10T06:00:00Z')], { nowMs: now }).reason, 'url_find_cooldown');
  assert.equal(UF.urlFindEligibility([row({ AGG_LINK: 'no_candidates' }, '2026-11-09T06:00:00Z')], { nowMs: now }).ok, true);
  // BRO-8739: one complete pass is not exhausted: K=2 clean passes are (3 until owner decision 2026-12-08) (gap-route-exhaustion), else gap-terminal can never close it
  assert.equal(UF.urlFindEligibility([row(all, '2026-11-09T06:00:00Z')], { nowMs: now }).ok, true);
  assert.equal(UF.urlFindEligibility([row(all, '2026-11-08T06:00:00Z'), row(all, '2026-11-09T06:00:00Z')], { nowMs: now }).ok, true);
  const clean = (ts) => ({ ...row(all, ts), reason: 'url_not_found' }); // gap-route-exhaustion cleanAttempt
  assert.equal(UF.urlFindEligibility([clean('2026-11-09T06:00:00Z')], { nowMs: now }).ok, true);
  assert.equal(UF.urlFindEligibility([clean('2026-11-08T06:00:00Z'), clean('2026-11-09T06:00:00Z')], { nowMs: now }).reason, 'url_find_exhausted');
  // ...and a ceiling: passes that never count as clean (SERP refusal under an untrusted policy) stop after URL_FIND_MAX_COMPLETE_PASSES
  const untrusted = (ts) => ({ ...row({ ...all, SERP: 'candidates_refused' }, ts), detail: { policy: UF.URL_FIND_POLICY, refusalPolicy: -1, serpPolicy: UF.SERP_POLICY, methods: { ...all, SERP: 'candidates_refused' } } });
  const many = Array.from({ length: UF.URL_FIND_MAX_COMPLETE_PASSES }, (_, i) => untrusted(`2026-11-0${i + 1}T06:00:00Z`));
  assert.equal(UF.urlFindDone(many.slice(0, -1)), false);
  assert.equal(UF.urlFindDone(many), true);
  // ship-check P1: a later night that FOUND a link undoes the method's earlier "nothing found"
  const later = row({ WAYBACK_CDX: 'found_unreadable' }, '2026-11-10T01:00:00Z', 'non_evidence');
  assert.deepEqual(UF.urlFindProgress([row(all, '2026-11-09T01:00:00Z'), later]).missing, ['WAYBACK_CDX']);
  // ...and an error on a later night undoes nothing
  assert.deepEqual(UF.urlFindProgress([row(all, '2026-11-09T01:00:00Z'), row({ WAYBACK_CDX: 'error' }, '2026-11-10T01:00:00Z')]).missing, []);
  // a found-but-unreadable link waits a week, not a night (0 = manual override)
  const unread = { ...row({ AGG_LINK: 'found_unreadable' }, '2026-11-07T06:00:00Z', 'non_evidence'), detail: { methods: { AGG_LINK: 'found_unreadable' }, foundUnreadable: [{ url: 'u', code: 'paywall' }] } };
  assert.equal(UF.urlFindEligibility([unread], { nowMs: now }).reason, 'url_find_unreadable_cooldown');
  assert.equal(UF.urlFindEligibility([unread], { nowMs: now, cooldownH: 0 }).ok, true);
  assert.equal(UF.urlFindEligibility([unread], { nowMs: now + 7 * 86400000 }).ok, true);
});

// BRO-7171 coordinator 2026-11-10: the read-only method probe (gap-url-find.js)
// wrote its per-method results only to an --out file, so a 30-file probe left
// no trace in the attempts ledger. Each probed review now gets one
// URL_FIND_PROBE row: non_evidence (never a cooldown, never terminal evidence)
// carrying the per-method status.
test('probeLedgerRow: one non_evidence URL_FIND_PROBE row with per-method status', async () => {
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const UFL = req('./gap-url-find.js');
  const L = req('./gap-recovery-ledger.js');
  assert.equal(typeof UFL.probeLedgerRow, 'function');
  const rec = { reviewKey: 's-2014/express-uk--x.json', outletId: 'express-uk', methods: {
    AGG_LINK: { found: 0, tried: ['4 archived aggregator page(s)'], error: null, verified: null, candidates: [] },
    WAYBACK_CDX: { found: 0, tried: ['q'], error: 'CDX HTTP 503', verified: null, candidates: [] },
    SERP: { found: 2, tried: ['discoverCorrectUrl'], error: null, verified: 'https://e.co/r', candidates: [{ url: 'https://e.co/r', ok: true, code: 'accepted' }] },
    SLUG_GUESS: { found: 3, tried: ['t'], error: null, verified: null, candidates: [{ url: 'https://e.co/a', ok: false, code: 'identity' }] },
    OUTLET_SITEMAP: { found: 0, tried: ['no sitemap adapter for outlet'], error: null, verified: null, candidates: [] },
  } };
  const row = UFL.probeLedgerRow(rec, { runId: 'probe-1' });
  assert.equal(row.strategy, 'URL_FIND_PROBE');
  assert.equal(row.outcome, 'non_evidence');
  assert.equal(row.reason, 'probe:verified');
  assert.equal(row.url, 'https://e.co/r');
  assert.deepEqual(row.detail.methods, { AGG_LINK: 'no_candidates', WAYBACK_CDX: 'error', SERP: 'verified', SLUG_GUESS: 'candidates_refused', OUTLET_SITEMAP: 'not_applicable' });
  assert.ok(L.makeRow(row));
  const none = UFL.probeLedgerRow({ reviewKey: 'k/a.json', methods: { AGG_LINK: rec.methods.AGG_LINK } }, {});
  assert.equal(none.reason, 'probe:none');
  // A probe row never changes URL_FIND eligibility.
  const st = L.strategyState(L.indexRows([L.makeRow(row)]), row.reviewKey, 'URL_FIND');
  assert.equal(st.evidenceAttempts + st.nonEvidence, 0);
});

// BRO-7171 item (c): ~360 rows wait for URL_FIND at 12 a night, taken in the
// global candidate order (recency, show date, cost) with no regard to outlet
// tier. Now: recent shows first, then highest-tier outlet, then newest show;
// the first N get every method (paid SERP / Bright Data stay inside their own
// caps), the next M run the free methods only, after the rest of the night's work.
test('planUrlFindWork: priority recent > tier > newest; paid slots keep their places, free-only slots go last', async () => {
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const UFL = req('./gap-url-find.js');
  assert.equal(typeof UFL.planUrlFindWork, 'function');
  const tiers = { nytimes: 1, telegraph: 1, 'express-uk': 3, blog: 4 };
  const tierOf = (id) => tiers[id] || 5;
  const uf = (k, outletId, recency, showDate) => ({ reviewKey: k, outletId, recency, showDate, strategy: 'URL_FIND' });
  const work = [
    { reviewKey: 'r1', strategy: 'REFETCH_FREE' },
    uf('blog-recent', 'blog', 'recent', '2026-01-01'),
    { reviewKey: 'r2', strategy: 'ARCHIVE' },
    uf('nyt-recent-old', 'nytimes', 'recent', '2025-01-01'),
    uf('tel-historic', 'telegraph', 'historic', '2018-01-01'),
    uf('express-historic', 'express-uk', 'historic', '2019-01-01'),
    uf('nyt-recent-new', 'nytimes', 'recent', '2026-02-01'),
    { reviewKey: 'r3', strategy: 'REFETCH_FREE' },
    uf('blog-historic', 'blog', 'historic', '2020-01-01'),
  ];
  const out = UFL.planUrlFindWork(work, { paidSlots: 2, freeSlots: 2, tierOf });
  assert.deepEqual(out.map((c) => c.reviewKey), ['r1', 'nyt-recent-new', 'r2', 'nyt-recent-old', 'r3', 'blog-recent', 'tel-historic']);
  assert.deepEqual(out.filter((c) => c.strategy === 'URL_FIND').map((c) => c.urlFindFreeOnly === true), [false, false, true, true]);
  assert.equal(out.skippedUrlFind, 2);
  // input order of non-URL_FIND work is untouched and the input is not mutated
  assert.equal(work[1].urlFindFreeOnly, undefined);
  // zero free slots = the old behaviour (cap only)
  assert.equal(UFL.planUrlFindWork(work, { paidSlots: 2, freeSlots: 0, tierOf }).filter((c) => c.strategy === 'URL_FIND').length, 2);
});

// Second-opinion P2 (2026-11-10): a failed BROWSER_SESSION that falls back to
// URL_FIND ran it paid-capable and uncounted, ahead of the planned top N.
test('fallbackUrlFindSlot: a fallback-reached URL_FIND takes a paid slot only while one is left; the driver uses it', async () => {
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const UFL = req('./gap-url-find.js');
  assert.equal(typeof UFL.fallbackUrlFindSlot, 'function');
  assert.deepEqual(UFL.fallbackUrlFindSlot({ plannedStrategy: 'BROWSER_SESSION', freeOnly: undefined, paidUsed: 12, paidMax: 12 }), { freeOnly: true, paidUsed: 12 });
  assert.deepEqual(UFL.fallbackUrlFindSlot({ plannedStrategy: 'BROWSER_SESSION', freeOnly: undefined, paidUsed: 3, paidMax: 12 }), { freeOnly: false, paidUsed: 4 });
  // planned URL_FIND was counted at the top of the loop: not counted twice
  assert.deepEqual(UFL.fallbackUrlFindSlot({ plannedStrategy: 'URL_FIND', freeOnly: false, paidUsed: 5, paidMax: 12 }), { freeOnly: false, paidUsed: 5 });
  assert.deepEqual(UFL.fallbackUrlFindSlot({ plannedStrategy: 'URL_FIND', freeOnly: true, paidUsed: 12, paidMax: 12 }), { freeOnly: true, paidUsed: 12 });
  const fs = req('fs');
  const driver = fs.readFileSync(new URL('../gap-recovery-driver.js', import.meta.url), 'utf8');
  assert.ok(driver.includes('fallbackUrlFindSlot('), 'driver must route URL_FIND through fallbackUrlFindSlot');
  assert.ok(!driver.includes('freeOnly: c.urlFindFreeOnly === true'), 'freeOnly must come from the slot, not the plan alone');
  // a run refused by the lock never publishes
  const lockAt = driver.indexOf("takeRunLock(OPTS.reconcile");
  const setAt = driver.indexOf('RUN_LEDGER = ledgerPath');
  assert.ok(lockAt > 0 && setAt > lockAt, 'RUN_LEDGER is set only after the run lock is held');
});

test('BRO-7962: a walled link the logged-in browser proves dead is refused, not left unreadable (real Telegraph slug guess, 2026-11-21)', () => {
  const url = 'https://www.telegraph.co.uk/theatre/tickets/london/evening-all-afternoon/';
  const methods = Object.fromEntries(UF.METHODS.map((m) => [m, 'no_candidates']));
  methods.SLUG_GUESS = 'found_unreadable';
  const got = { ok: false, outcome: 'no_evidence', reason: 'url_found_unreadable', methods, refusedCandidates: [], foundUnreadable: [{ url, code: 'bot_challenge', method: 'SLUG_GUESS' }], methodsIfWalledRefused: { SLUG_GUESS: 'candidates_refused' } };
  const walled = got.foundUnreadable[0];
  const dead = UF.applyWalledBrowserResult(got, walled, { ok: false, outcome: 'no_evidence', reason: 'url_not_found_404' });
  assert.deepEqual(dead.refusedCandidates, [url]);
  assert.deepEqual(dead.foundUnreadable, []);
  assert.equal(dead.methods.SLUG_GUESS, 'candidates_refused');
  assert.equal(dead.reason, 'url_not_found_all_methods');
  assert.equal(dead.walledBrowser.reason, 'url_not_found_404');
  // A lost login is not evidence about the link: it stays waiting.
  const lost = UF.applyWalledBrowserResult(got, walled, { ok: false, outcome: 'auth_failed', reason: 'logged_out' });
  assert.deepEqual(lost.foundUnreadable, got.foundUnreadable);
  assert.equal(lost.reason, 'url_found_unreadable');
  assert.deepEqual(lost.refusedCandidates, []);
  // and the refused link is trusted next night
  const row = { strategy: 'URL_FIND', outcome: dead.outcome, detail: { refusalPolicy: UF.REFUSAL_POLICY, refusedCandidates: dead.refusedCandidates } };
  assert.ok(UF.refusedUrlsFromRows([row]).has(url));
});

// ---- BRO-8000: Internet Archive CDX refuses without auth -------------------
const AUTH_BODY = '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 3.2 Final//EN">\n<title>403 Forbidden</title>\n<h1>Forbidden</h1>\n<p>This type of CDX query requires authorization.</p>\n';
const ctx8000 = { review: { showId: 'julie-west-end-2018', outletId: 'telegraph', publishDate: '2018-06-08' }, show: null, title: 'Julie',
  profile: { hosts: ['telegraph.co.uk'], prefixes: ['telegraph.co.uk/theatre'] }, hosts: ['telegraph.co.uk'], titleDirs: [],
  priorCandidates: [{ url: 'https://www.telegraph.co.uk/theatre/what-to-see/julie-review/' }, { url: 'https://www.telegraph.co.uk/theatre/what-to-see/julie-review-2/' }] }; // BRO-8827: in-budget Wayback = exact lookups

test('BRO-8000: default fetchText turns the IA 403-auth body into a typed archive_auth_required error', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(AUTH_BODY, { status: 403 });
  try {
    await assert.rejects(UF.defaultDeps().fetchText('https://web.archive.org/cdx/search/cdx?url=x'), (e) => e.kind === 'archive_auth_required' && e.status === 403);
    // a plain 403 from some other host stays an ordinary HTTP error
    await assert.rejects(UF.defaultDeps().fetchText('https://example.com/x'), (e) => !e.kind && /HTTP 403/.test(e.message));
  } finally { globalThis.fetch = realFetch; }
});

test('BRO-8000: WAYBACK_CDX auth refusal is a blocked route: typed, one query, never "no capture"', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response(AUTH_BODY, { status: 403 }); };
  try {
    const r = await UF.runMethod('WAYBACK_CDX', ctx8000, { ...UF.defaultDeps(), indexBreaker: {}, indexRetry: { baseMs: 0, sleep: async () => {} } });
    assert.equal(r.blocked, 'archive_auth_required');
    assert.equal(r.error, 'archive_auth_required');
    assert.equal(r.candidates.length, 0);
    assert.equal(calls, 1, 'the refusal stops the remaining queries');
    assert.equal(UF.probeMethodStatus ? UF.probeMethodStatus({ blocked: r.blocked, error: r.error, found: 0, tried: r.tried }) : 'archive_auth_required', 'archive_auth_required');
  } finally { globalThis.fetch = realFetch; }
  assert.ok(!UF.METHOD_DONE.has('archive_auth_required'), 'a blocked route never counts as a method that ran');
});

test('BRO-8000: urlFindMethodErrorRates flags a method erroring on >50% of a day\'s runs', () => {
  const now = Date.parse('2026-11-21T12:00:00Z');
  const row = (st, i, m = 'WAYBACK_CDX') => ({ strategy: 'URL_FIND', ts: `2026-11-21T0${i}:00:00Z`, detail: { methods: { [m]: st, SERP: 'no_candidates' }, methodErrors: st === 'archive_auth_required' ? { [m]: 'archive_auth_required' } : {} } });
  const bad = [0, 1, 2, 3, 4, 5].map((i) => row('archive_auth_required', i));
  const out = UF.urlFindMethodErrorRates(bad, { nowMs: now });
  assert.equal(out.length, 1);
  assert.equal(out[0].method, 'WAYBACK_CDX');
  assert.equal(out[0].lastError, 'archive_auth_required');
  // healthy, too few runs, and stale rows do not alert
  assert.deepEqual(UF.urlFindMethodErrorRates([0, 1, 2, 3, 4, 5].map((i) => row('no_candidates', i)), { nowMs: now }), []);
  assert.deepEqual(UF.urlFindMethodErrorRates(bad.slice(0, 3), { nowMs: now }), []);
  assert.deepEqual(UF.urlFindMethodErrorRates(bad, { nowMs: now + 3 * 86400000 }), []);
});

test('BRO-8000: 5+ typed blocks in a day alert even when under 50% of all lookups (the 403 is per publisher)', () => {
  const now = Date.parse('2026-11-21T12:00:00Z');
  const rows = [];
  for (let i = 0; i < 20; i++) rows.push({ strategy: 'URL_FIND', ts: '2026-11-21T01:00:00Z', detail: { methods: { WAYBACK_CDX: i < 6 ? 'archive_auth_required' : 'no_candidates' } } });
  const out = UF.urlFindMethodErrorRates(rows, { nowMs: now });
  assert.equal(out.length, 1);
  assert.equal(out[0].blocked, 6);
});

test('BRO-8000: a 200 upstream_error envelope from the archive is also the typed block; partial failures still count for the alert', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{"error":{"code":"upstream_error","message":"query failed with status_code=403"}}', { status: 200 });
  try {
    await assert.rejects(UF.defaultDeps().fetchText('https://archive.org/wayback/available?url=x'), (e) => e.kind === 'archive_auth_required');
  } finally { globalThis.fetch = realFetch; }
  const now = Date.parse('2026-11-21T12:00:00Z');
  const rows = [0, 1, 2, 3, 4, 5].map((i) => ({ strategy: 'URL_FIND', ts: `2026-11-21T0${i}:00:00Z`, detail: { methods: { WAYBACK_CDX: 'found_unreadable' }, methodErrors: { WAYBACK_CDX: 'archive_auth_required' } } }));
  assert.equal(UF.urlFindMethodErrorRates(rows, { nowMs: now }).length, 1);
});

test('BRO-8000: the nightly row / digest path stays dependency-free (no gap-url-find, scraper, playwright)', () => {
  for (const f of ['url-find-method-health.js', 'gap-recovery-nightly.js']) {
    const src = require('node:fs').readFileSync(new URL(`./${f}`, import.meta.url), 'utf8');
    assert.ok(!/require\(['"]\.\/gap-url-find['"]\)/.test(src), `${f} must not require gap-url-find`);
  }
  assert.ok(UF.METHOD_DONE.size === 3 && [...UF.METHOD_DONE].every((m) => ['no_candidates', 'not_applicable', 'candidates_refused'].includes(m)), 'url-find-method-health mirrors METHOD_DONE');
});

test('urlFindSerpYield + recommendUrlFindBudget: spend more only on a proven yield and a big backlog (BRO-8529)', () => {
  const UFm = require('./gap-url-find.js');
  const now = Date.parse('2026-11-30T00:00:00Z');
  const row = (serp, outcome = 'no_evidence', foundBy = null, ts = '2026-11-29T00:00:00Z') => ({ ts, strategy: 'URL_FIND', outcome, detail: { methods: { SERP: serp }, foundBy } });
  const rows = [
    row('found', 'pending_push', 'SERP'), row('found', 'recovered', null), // landing row: not a second accept
    row('no_candidates'), row('found_unreadable'), row('skipped_paid'), row('not_applicable'),
    row('found', 'pending_push', 'SERP', '2026-10-01T00:00:00Z'), // outside 14 days
    { ts: '2026-11-29T00:00:00Z', strategy: 'ARCHIVE', outcome: 'pending_push', detail: {} },
  ];
  const y = UFm.urlFindSerpYield(rows, { nowMs: now });
  assert.deepEqual({ ran: y.ran, accepted: y.accepted, foundUnreadable: y.foundUnreadable }, { ran: 3, accepted: 1, foundUnreadable: 1 }); // BRO-8631: the recovered landing row is not a search
  const rec = (backlog, ran, yld) => UFm.recommendUrlFindBudget({ backlog, serpYield: { ran, yield: yld } });
  assert.equal(rec(3000, 900, 0.038).multiplier, 1); // today's measured 3.8%
  assert.equal(rec(3000, 10, 0.5).multiplier, 1);    // tiny sample
  assert.equal(rec(100, 900, 0.5).multiplier, 1);    // small backlog
  assert.equal(rec(null, 900, 0.5).multiplier, 1);
  const up = rec(3000, 100, 0.12);
  assert.deepEqual([up.multiplier, up.slots, up.serpInvocations, up.serpQueries], [2, 24, 30, 120]); // hard max 2x
});

// BRO-8740: 2026-12-04 probe from the Mac: the SAME tiny CDX query answered 200, 503 "Temporarily
// Offline" (5s) and 504 (60s) on back-to-back tries; Common Crawl alternated 502/504/answer. The old
// rules (2 tries, a 504 never retried, breaker open after 3 failed tries for 10+ min) turned that into
// ~82% of reviews errored. A flaky-but-up index must answer every query and never open the breaker.
const httpErr = (s) => { const e = new Error(`HTTP ${s}`); e.status = s; return e; };
const flakyIndex = (pattern) => {
  let i = 0; const deps = { indexBreaker: {}, calls: 0 };
  deps.fetchText = async () => { deps.calls++; const p = pattern[i++ % pattern.length]; if (p === 'ok') return ''; throw httpErr(p); };
  return deps;
};
const noWait = { baseMs: 0, sleep: async () => {}, now: () => 0 };

test('BRO-8740: a randomly load-shedding index (503/504/502 between answers) answers every query, breaker stays shut', async () => {
  for (const [method, pattern] of [['WAYBACK_CDX', [503, 504, 503, 'ok', 504, 'ok', 503, 503, 'ok']], ['COMMON_CRAWL', [504, 502, 'ok', 502, 504, 503, 'ok']]]) {
    const deps = flakyIndex(pattern);
    for (let q = 0; q < 60; q++) {
      await UF.fetchIndexWithRetry('q', deps, { ...noWait, method });
      assert.equal(UF.indexBreakerOpen(method, { breaker: deps.indexBreaker, now: () => 0 }), false, `${method} query ${q}`);
    }
  }
});

test('BRO-8740: a 504 is retried once (a random cut, not always a heavy scan), never more', async () => {
  const deps = flakyIndex([504, 'ok']);
  assert.equal(await UF.fetchIndexWithRetry('q', deps, { ...noWait, method: 'WAYBACK_CDX' }), '');
  assert.equal(deps.calls, 2);
  const dead = flakyIndex([504]);
  await assert.rejects(UF.fetchIndexWithRetry('q', dead, { ...noWait, method: 'WAYBACK_CDX' }), /HTTP 504/);
  assert.equal(dead.calls, UF.HEAVY_TRIES);
});

test('BRO-8740: a dead index still opens the breaker within two queries', async () => {
  const deps = flakyIndex([503]);
  await assert.rejects(UF.fetchIndexWithRetry('q', deps, { ...noWait, method: 'COMMON_CRAWL' }), (e) => !e.indexDown);
  await assert.rejects(UF.fetchIndexWithRetry('q', deps, { ...noWait, method: 'COMMON_CRAWL' }), (e) => e.indexDown === true);
  assert.equal(deps.calls, UF.INDEX_BREAKER_LIMIT);
  assert.ok(UF.INDEX_TRIES * 2 >= UF.INDEX_BREAKER_LIMIT);
});

test('BRO-8740: a review over the flaky index gets a clean Wayback answer (runMethod, real query builder)', async () => {
  const deps = { ...flakyIndex([503, 504, 'ok']), indexRetry: noWait };
  const ctx = { review: { showId: 'julie-west-end-2018', outletId: 'telegraph', publishDate: '2018-06-08' }, show: null, title: 'Julie',
    profile: { hosts: ['telegraph.co.uk'], prefixes: ['telegraph.co.uk/theatre', 'telegraph.co.uk/culture'] }, hosts: ['telegraph.co.uk'], titleDirs: [], priorCandidates: [{ url: 'https://www.telegraph.co.uk/theatre/what-to-see/vanessa-kirby-crown-jewel-lacklustre-julie-national-theatre/' }, { url: 'https://www.telegraph.co.uk/theatre/what-to-see/julie-review/' }] /* BRO-8827: in-budget Wayback = exact lookups of earlier methods' candidates */ };
  for (let i = 0; i < 10; i++) {
    const r = await UF.runMethod('WAYBACK_CDX', ctx, deps);
    assert.equal(r.error, null, `review ${i}: ${r.error}`);
    assert.ok(r.tried.length >= 2);
  }
});

test('BRO-8740: no retry backoff sleeps past the method budget (the query fails now, no wasted sleep)', async () => {
  UF.resetIndexPacing(); const deps = flakyIndex([503]); const slept = [];
  const budget = { deadlineMs: Date.now() + 12000 };
  await assert.rejects(UF.fetchIndexWithRetry('q', deps, { baseMs: 5000, sleep: async (ms) => { slept.push(ms); }, method: 'WAYBACK_CDX', budget }), /HTTP 503/);
  // 5s backoff fits the 12s budget, the 20s one does not
  assert.deepEqual(slept.filter((ms) => ms >= 5000), [5000]);
  assert.equal(deps.calls, 2);
});

test('BRO-8740: a caller mid-retry when another opens the breaker stops, and does not double the cool-down', async () => {
  UF.resetIndexPacing();
  let t = 0; const breaker = {};
  let release; const gate = new Promise((r) => { release = r; });
  // caller A: first try fails, then it sleeps its backoff until B has opened the breaker
  const depsA = { indexBreaker: breaker, calls: 0, fetchText: async () => { depsA.calls++; throw httpErr(503); } };
  const a = UF.fetchIndexWithRetry('q', depsA, { baseMs: 1, sleep: () => gate, method: 'COMMON_CRAWL', now: () => t, cooldownMs: 100 });
  await new Promise((r) => setImmediate(r));
  const depsB = { indexBreaker: breaker, fetchText: async () => { throw httpErr(503); } };
  const opt = { ...noWait, now: () => t, method: 'COMMON_CRAWL', cooldownMs: 100 };
  while (!UF.indexBreakerOpen('COMMON_CRAWL', { breaker, now: () => t })) await UF.fetchIndexWithRetry('q', depsB, opt).catch(() => {});
  const openUntil = breaker['COMMON_CRAWL:openUntil']; const cool = breaker['COMMON_CRAWL:cooldownMs'];
  release();
  await assert.rejects(a, (e) => e.indexDown === true);
  assert.equal(depsA.calls, 1, 'no further tries once the breaker is open');
  assert.equal(breaker['COMMON_CRAWL:openUntil'], openUntil);
  assert.equal(breaker['COMMON_CRAWL:cooldownMs'], cool);
});

// BRO-9328: a refused high-priority Wayback CDX lookup asked through the proxy that IA answers 403 with an EMPTY body (an
// excluded site, womanaroundtown.com) is the same answer as the direct bare 403 ("HTTP 403", status 403), not rate_limited.
test('BRO-9328: default fetchText reads a relayed bare CDX 403 as HTTP 403, not rate_limited', async () => {
  const { mkdtempSync } = require('node:fs'); const { tmpdir } = require('node:os'); const path = require('node:path');
  const RL = require('./archive-rate-limiter.js'); const SC = require('./scraper.js');
  const realRL = RL.rateLimitedFetch; const realSB = SC.fetchWithScrapingBee;
  const saved = { dir: process.env.ARCHIVE_RATE_DIR, cap: process.env.ARCHIVE_PROXY_DAILY_CAP };
  process.env.ARCHIVE_RATE_DIR = mkdtempSync(path.join(tmpdir(), 'uf9328-')); process.env.ARCHIVE_PROXY_DAILY_CAP = '5';
  let asked = 0;
  RL.rateLimitedFetch = async () => { throw RL.rateLimitedError('web.archive.org', 'queue, 300s to wait', { waitTooLong: true }); };
  SC.fetchWithScrapingBee = async () => { asked++; return { content: '', status: 403, targetBody: '' }; };
  try {
    await assert.rejects(UF.defaultDeps().fetchText('https://web.archive.org/cdx/search/cdx?url=www.womanaroundtown.com/x&output=json'),
      (e) => e.status === 403 && /^HTTP 403$/.test(e.message) && !e.rateLimited && !e.proxyTried);
    assert.equal(asked, 1);
    // a relayed 403 WITH a body is still a proxy miss: the original rate_limited error stands
    SC.fetchWithScrapingBee = async () => ({ content: '', status: 403, targetBody: 'Forbidden' });
    await assert.rejects(UF.defaultDeps().fetchText('https://web.archive.org/cdx/search/cdx?url=y&output=json'), (e) => e.rateLimited === true && e.proxyTried === true);
  } finally {
    RL.rateLimitedFetch = realRL; SC.fetchWithScrapingBee = realSB;
    for (const [k, v] of [['ARCHIVE_RATE_DIR', saved.dir], ['ARCHIVE_PROXY_DAILY_CAP', saved.cap]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});
