// BRO-8542: the index breaker cools down and retries (it used to disable a
// method for the whole night after three slow archive.org answers: 510/510
// WAYBACK_CDX lookups errored 2026-11-30), and a partial run is not a failed run.
// Run: node --test scripts/lib/gap-url-find-breaker.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// urlFind reads shows.json (urlFindEnvironment): a fixture, never live data (BRO-8107)
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([{ id: 'julie-west-end-2018', title: 'Julie' }]));
const UF = require('./gap-url-find.js');
const { urlFindMethodErrorRates } = require('./url-find-method-health.js');

const sleep = async () => {};
const timeoutErr = () => { const e = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; return e; };

test('breaker opens after the limit, fails fast during the cool-down, then probes once and closes on an answer', async () => {
  let t = 1_000_000; const now = () => t;
  let calls = 0; let up = false;
  const deps = { indexBreaker: {}, fetchText: async () => { calls++; if (up) return 'ok'; throw timeoutErr(); } };
  const opts = { baseMs: 0, sleep, method: 'WAYBACK_CDX', now };
  // a timeout is a too-heavy query: half weight, so twice as many failed tries open the breaker
  const heavyLimit = UF.INDEX_BREAKER_LIMIT / UF.HEAVY_FAILURE_WEIGHT;
  // BRO-8740: and it is tried HEAVY_TRIES times per query (was once)
  const queries = heavyLimit / UF.HEAVY_TRIES;
  for (let i = 0; i < queries - 1; i++) await assert.rejects(UF.fetchIndexWithRetry('q', deps, opts), (e) => !e.indexDown);
  await assert.rejects(UF.fetchIndexWithRetry('q', deps, opts), (e) => e.indexDown === true);
  assert.equal(calls, heavyLimit);
  // open: no fetch
  await assert.rejects(UF.fetchIndexWithRetry('q', deps, opts), (e) => e.indexDown === true);
  assert.equal(calls, heavyLimit);
  // still open just before the cool-down ends
  t += UF.INDEX_BREAKER_COOLDOWN_MS - 1;
  await assert.rejects(UF.fetchIndexWithRetry('q', deps, opts), (e) => e.indexDown === true);
  assert.equal(calls, heavyLimit);
  // cool-down over and the archive answers: the probe runs and the breaker closes
  t += 2; up = true;
  assert.equal(await UF.fetchIndexWithRetry('q', deps, opts), 'ok');
  assert.equal(deps.indexBreaker.WAYBACK_CDX, 0);
  assert.equal(await UF.fetchIndexWithRetry('q', deps, opts), 'ok');
});

test('the probe slot is reserved: an overlapping caller during the probe fails fast', async () => {
  let t = 0; let calls = 0; let release;
  const b = { WAYBACK_CDX: UF.INDEX_BREAKER_LIMIT, 'WAYBACK_CDX:openUntil': 10, 'WAYBACK_CDX:cooldownMs': 10 };
  const deps = { indexBreaker: b, fetchText: () => { calls++; return new Promise((r) => { release = r; }); } };
  t = 10;
  const opts = { baseMs: 0, sleep, method: 'WAYBACK_CDX', now: () => t };
  const probe = UF.fetchIndexWithRetry('q', deps, opts);
  await new Promise((r) => setImmediate(r));
  await assert.rejects(UF.fetchIndexWithRetry('q', deps, opts), (e) => e.indexDown === true);
  assert.equal(calls, 1);
  release('ok'); assert.equal(await probe, 'ok');
  assert.equal(b.WAYBACK_CDX, 0);
});

test('a failed probe reopens the breaker for twice as long, capped', async () => {
  let t = 0; const now = () => t;
  let calls = 0;
  const deps = { indexBreaker: {}, fetchText: async () => { calls++; const e = new Error('HTTP 503'); e.status = 503; throw e; } };
  const opts = { baseMs: 0, sleep, method: 'COMMON_CRAWL', now, cooldownMs: 100, maxCooldownMs: 300 };
  // BRO-8740: INDEX_TRIES tries a query; the breaker trips on the LIMIT-th failed try
  const q1 = Math.floor((UF.INDEX_BREAKER_LIMIT - 1) / UF.INDEX_TRIES);
  for (let i = 0; i < q1; i++) await assert.rejects(UF.fetchIndexWithRetry('q', deps, opts), (e) => !e.indexDown);
  await assert.rejects(UF.fetchIndexWithRetry('q', deps, opts), (e) => e.indexDown === true);
  assert.equal(calls, UF.INDEX_BREAKER_LIMIT);
  const base = calls;
  assert.equal(deps.indexBreaker['COMMON_CRAWL:openUntil'], 100);
  t = 100; // probe: exactly one fetch, fails, reopens for 200
  await assert.rejects(UF.fetchIndexWithRetry('q', deps, opts), (e) => e.indexDown === true);
  assert.equal(calls, base + 1);
  assert.equal(deps.indexBreaker['COMMON_CRAWL:openUntil'], 300);
  t = 300; await assert.rejects(UF.fetchIndexWithRetry('q', deps, opts));
  assert.equal(deps.indexBreaker['COMMON_CRAWL:openUntil'], 600); // capped at 300
  t = 600; await assert.rejects(UF.fetchIndexWithRetry('q', deps, opts));
  assert.equal(deps.indexBreaker['COMMON_CRAWL:openUntil'], 900);
  assert.equal(calls, base + 3);
});

test('a night of slow archive answers: later reviews still get Wayback after the cool-down (2026-11-30 replay)', async () => {
  // 6 slow answers (enough to open the breaker), then the archive recovers. Before BRO-8542 every later review read index_down_this_run.
  let t = 0; const now = () => t; let n = 0;
  const hits = 'https://www.telegraph.co.uk/theatre/what-to-see/julie-review/ 20180608090700 200\n';
  const deps = { indexBreaker: {}, indexRetry: { baseMs: 0, sleep, now }, fetchText: async () => { n++; if (n <= 6) throw timeoutErr(); return hits; } };
  const ctx = { review: { showId: 'julie-west-end-2018', outletId: 'telegraph', publishDate: '2018-06-08' }, show: null, title: 'Julie',
    profile: { hosts: ['telegraph.co.uk'], prefixes: ['telegraph.co.uk/theatre'] }, hosts: ['telegraph.co.uk'], titleDirs: [] };
  const errors = [];
  for (let i = 0; i < 14; i++) { const r = await UF.runMethod('WAYBACK_CDX', ctx, deps); errors.push(r.error); t += 3 * 60000; }
  assert.equal(errors.filter((e) => e === null).length >= 2, true, JSON.stringify(errors));
  assert.equal(errors[errors.length - 1], null);
});

test('date-path outlets get year/month prefixes, not a host-wide scan', () => {
  const variety = UF.learnOutletProfile(['https://variety.com/2024/legit/reviews/a/', 'https://variety.com/2023/legit/reviews/b/']);
  assert.equal(variety.datePath, 'y');
  const qs = UF.waybackQueries({ profile: variety, title: 'Cabaret', window: { from: '20241210', to: '20250210', anchor: '20241226' } });
  assert.deepEqual(qs.map((q) => new URL(q).searchParams.get('url')), ['variety.com/2024/', 'variety.com/2025/']);
  const post = { hosts: ['nypost.com'], prefixes: [], datePath: 'ym' };
  const urls = (profile, window) => UF.waybackQueries({ profile, title: 'Cabaret', window }).map((q) => new URL(q).searchParams.get('url'));
  // a publishDate-tight window: month prefixes
  assert.deepEqual(urls(post, { from: '20240417', to: '20240512', anchor: '20240421' }), ['nypost.com/2024/04/', 'nypost.com/2024/05/']);
  // a wider window is covered whole by year prefixes, never a truncated set of months (the review would be written off unsearched)
  assert.deepEqual(urls(post, { from: '20240327', to: '20240710', anchor: '20240421' }), ['nypost.com/2024/']);
  // a show-id-year window (Jan Y to Jun Y+1) covers both years
  assert.deepEqual(urls(post, { from: '20240101', to: '20250630', anchor: '20240101' }), ['nypost.com/2024/', 'nypost.com/2025/']);
  // every host gets its prefixes, not just the first
  assert.deepEqual(urls({ ...post, hosts: ['nypost.com', 'pagesix.com'] }, { from: '20241220', to: '20250115', anchor: '20241225' }),
    ['nypost.com/2024/12/', 'nypost.com/2025/01/', 'pagesix.com/2024/12/', 'pagesix.com/2025/01/']);
  // a mixed outlet (a third of its urls undated) keeps the host-wide scan
  const mixed = UF.learnOutletProfile(['https://nypost.com/2024/04/01/a/', 'https://nypost.com/2023/03/01/b/', 'https://nypost.com/theater/c/']);
  assert.equal(mixed.datePath, undefined);
  // section prefixes still win
  assert.equal(new URL(UF.waybackQueries({ profile: { ...post, prefixes: ['nypost.com/theater'] }, title: 'Cabaret', window: { from: '20240327', to: '20240610', anchor: '20240421' } })[0]).searchParams.get('url'), 'nypost.com/theater/');
});

test('a 504 is retried HEAVY_TRIES times (not INDEX_TRIES) and needs twice as many failed tries to open the breaker; a narrow answer in between resets it', async () => {
  let calls = 0; let ok = false;
  const deps = { indexBreaker: {}, fetchText: async () => { calls++; if (ok) return 'x'; const e = new Error('HTTP 504'); e.status = 504; throw e; } };
  const opts = { baseMs: 0, sleep, method: 'WAYBACK_CDX', now: () => 0 };
  const queriesToOpen = UF.INDEX_BREAKER_LIMIT / UF.HEAVY_FAILURE_WEIGHT / UF.HEAVY_TRIES;
  for (let i = 0; i < queriesToOpen - 1; i++) await assert.rejects(UF.fetchIndexWithRetry('q', deps, opts), (e) => !e.indexDown);
  assert.equal(calls, (queriesToOpen - 1) * UF.HEAVY_TRIES);
  ok = true; await UF.fetchIndexWithRetry('q', deps, opts); ok = false;
  for (let i = 0; i < queriesToOpen - 1; i++) await assert.rejects(UF.fetchIndexWithRetry('q', deps, opts), (e) => !e.indexDown);
  await assert.rejects(UF.fetchIndexWithRetry('q', deps, opts), (e) => e.indexDown === true);
});

test('urlFindMethodErrorRates: partial runs are counted apart and do not trip the alert', () => {
  const now = Date.parse('2026-11-30T12:00:00Z');
  const row = (st, err) => ({ strategy: 'URL_FIND', ts: '2026-11-30T06:00:00Z', detail: { methods: { WAYBACK_CDX: st }, methodErrors: err ? { WAYBACK_CDX: err } : {} } });
  const partial = [...Array(8)].map(() => row('error', 'WAYBACK_CDX partial: 1/4 queries failed'));
  const ok = [row('no_candidates'), row('no_candidates')];
  assert.deepEqual(urlFindMethodErrorRates([...partial, ...ok], { nowMs: now }), []);
  // fully failed runs still alert, and the partial count is reported alongside
  const down = [...Array(6)].map(() => row('error', 'WAYBACK_CDX HTTP 504'));
  const out = urlFindMethodErrorRates([...down, ...partial.slice(0, 2), ...ok], { nowMs: now });
  assert.equal(out.length, 1);
  assert.equal(out[0].errored, 6); assert.equal(out[0].partial, 2); assert.equal(out[0].runs, 10);
  // 5 of 6 queries failed is a failed run, not "partial"
  const mostlyFailed = [...Array(6)].map(() => row('error', 'WAYBACK_CDX partial: 5/6 queries failed'));
  assert.equal(urlFindMethodErrorRates([...mostlyFailed, ...ok], { nowMs: now })[0].errored, 6);
  // a typed auth block is never "partial"
  const blocked = [...Array(5)].map(() => row('archive_auth_required', 'archive_auth_required'));
  assert.equal(urlFindMethodErrorRates([...blocked, ...ok, ...ok, ...ok, ...ok], { nowMs: now })[0].blocked, 5);
});

// BRO-8542 (second half): the 2026-12-03 nightly read 166/195 errored although the breaker cooled down and
// probed as designed; the rows were reviews skipped while it was open. They are skips, not failed lookups.
test('urlFindMethodErrorRates: reviews skipped while the breaker is open are not failed lookups', () => {
  const now = Date.parse('2026-12-03T07:00:00Z');
  const row = (st, err) => ({ strategy: 'URL_FIND', ts: '2026-12-03T06:00:00Z', detail: { methods: { WAYBACK_CDX: st }, methodErrors: err ? { WAYBACK_CDX: err } : {} } });
  const skips = [...Array(139)].map(() => row('error', 'index_down_this_run'));
  const ok = [...Array(10)].map(() => row('no_candidates'));
  assert.deepEqual(urlFindMethodErrorRates([...skips, ...ok], { nowMs: now }), []);
  // a real outage still alerts: the opening failures plus failed probes are real errored runs, skips ride along
  const real = [...Array(6)].map(() => row('error', 'WAYBACK_CDX HTTP 504'));
  const out = urlFindMethodErrorRates([...real, ...skips], { nowMs: now });
  assert.equal(out.length, 1);
  assert.equal(out[0].errored, 6); assert.equal(out[0].runs, 6); assert.equal(out[0].breakerSkipped, 139);
});

// Reviewer findings (Codex, Gemini, Claude): drive the REAL runMethod into a dead index and feed its own ledger
// strings to the alert. Opener, failed probe and skips must each be classified right, nothing overwritten by a later skip.
test('runMethod into a dead index: opener and probe stay real failures, skips are exempt, the alert still fires', async () => {
  let t = 0; const breaker = {};
  const deps = { fetchText: async () => { const e = new Error('HTTP 503'); e.status = 503; throw e; }, indexBreaker: breaker, indexRetry: { baseMs: 0, sleep: async () => {}, now: () => t } };
  const ctx = { review: { showId: 'julie-west-end-2018', outletId: 'telegraph', publishDate: '2018-06-08' }, show: null, title: 'Julie',
    profile: { hosts: ['telegraph.co.uk'], prefixes: ['telegraph.co.uk/theatre'] }, hosts: ['telegraph.co.uk'], titleDirs: [], priorCandidates: [{ url: 'https://www.telegraph.co.uk/theatre/what-to-see/vanessa-kirby-crown-jewel-lacklustre-julie-national-theatre/' }, { url: 'https://www.telegraph.co.uk/theatre/what-to-see/julie-review/' }] /* BRO-8827: in-budget Wayback = exact lookups of earlier methods' candidates */ };
  const labels = [];
  for (let i = 0; i < 4; i++) labels.push((await UF.runMethod('WAYBACK_CDX', ctx, deps)).error);
  const opener = labels.find((l) => l && l.startsWith('[')); // earlier reviews fail plainly ('WAYBACK_CDX HTTP 503') until one opens it
  assert.match(opener, /^\[index_down_this_run\] WAYBACK_CDX /, 'the review that opens the breaker keeps its real failure label');
  assert.ok(labels.includes(UF.INDEX_SKIP_LABEL), 'later reviews in the cool-down window are bare skips');
  const row = (err) => ({ strategy: 'URL_FIND', ts: '2026-12-03T06:00:00Z', detail: { methods: { WAYBACK_CDX: 'error' }, methodErrors: { WAYBACK_CDX: err } } });
  const now = Date.parse('2026-12-03T07:00:00Z');
  // one real failure + 100 skips (a short dead-index night: fewer than minRuns real rows) still alerts
  const out = urlFindMethodErrorRates([row(opener), ...Array(100).fill(row(UF.INDEX_SKIP_LABEL))], { nowMs: now });
  assert.equal(out.length, 1); assert.equal(out[0].errored, 1); assert.equal(out[0].breakerSkipped, 100);
  // skips with real lookups that mostly worked (the 2026-12-03 night) do not
  const okRows = [...Array(30)].map(() => ({ ...row(''), detail: { methods: { WAYBACK_CDX: 'no_candidates' }, methodErrors: {} } }));
  assert.deepEqual(urlFindMethodErrorRates([row(opener), ...okRows, ...Array(100).fill(row(UF.INDEX_SKIP_LABEL))], { nowMs: now }), []);
  // cool-down over: the probe fails, reopens, and its review carries the real label too
  t += 11 * 60000;
  const probe = (await UF.runMethod('WAYBACK_CDX', ctx, deps)).error;
  assert.match(probe, /^\[index_down_this_run\] WAYBACK_CDX /);
});

// BRO-8542 (COMMON_CRAWL half): one failed collinfo fetch failed Common Crawl for the whole night
// (2223/2385 errored 'collinfo: fetch failed', 2026-12-05). It now cools down and retries; skips are breaker skips.
test('collinfo: a failed fetch cools down and retries, skips inside the cool-down are exempt from the alert', async () => {
  const GS = require('./gap-strategies.js');
  GS.resetCcCollections();
  let t = 0; let calls = 0; let up = false; let set = null;
  const fakeUF = { INDEX_SKIP_LABEL: UF.INDEX_SKIP_LABEL, setCcCollections: (l) => { set = l; },
    defaultDeps: () => ({ fetchText: async () => { calls++; if (up) return '[{"id":"CC-MAIN-2026-47"}]'; throw new TypeError('fetch failed'); } }) };
  const opts = { now: () => t };
  const errs = [];
  const tryOnce = async () => { try { await GS.ensureCcCollections(fakeUF, opts); errs.push(null); } catch (e) { errs.push(GS.ccCollinfoFailure(e, fakeUF).error); } };
  await tryOnce(); // the real failure
  for (let i = 0; i < 50; i++) await tryOnce(); // inside the cool-down: no fetch, bare skips
  assert.equal(calls, 1);
  assert.equal(errs[0], 'collinfo: fetch failed');
  assert.ok(errs.slice(1).every((e) => e === UF.INDEX_SKIP_LABEL));
  // the alert: 1 real failure + skips is still an outage; skips alongside working lookups are not
  const row = (err, st = 'error') => ({ strategy: 'URL_FIND', ts: '2026-12-05T06:00:00Z', detail: { methods: { COMMON_CRAWL: st }, methodErrors: err ? { COMMON_CRAWL: err } : {} } });
  const nowMs = Date.parse('2026-12-05T07:00:00Z');
  const out = urlFindMethodErrorRates(errs.map((e) => row(e)), { nowMs });
  assert.equal(out.length, 1); assert.equal(out[0].errored, 1); assert.equal(out[0].breakerSkipped, 50);
  assert.deepEqual(urlFindMethodErrorRates([...errs.map((e) => row(e)), ...Array(20).fill(row(null, 'no_candidates'))], { nowMs }), []);
  // cool-down over and the index answers: the retry runs and Common Crawl works again
  t += GS.CC_COLLINFO_COOLDOWN_MS; up = true;
  await tryOnce();
  assert.equal(errs.at(-1), null); assert.equal(calls, 2); assert.deepEqual(set, [{ id: 'CC-MAIN-2026-47' }]);
  await tryOnce(); assert.equal(calls, 2, 'a loaded list is fetched once per process');
  GS.resetCcCollections();
});

test('collinfo: a typed IP block stays a typed block during the cool-down', async () => {
  const GS = require('./gap-strategies.js');
  GS.resetCcCollections();
  let calls = 0;
  const fakeUF = { INDEX_SKIP_LABEL: UF.INDEX_SKIP_LABEL, setCcCollections: () => {},
    defaultDeps: () => ({ fetchText: async () => { calls++; throw Object.assign(new Error('index_ip_blocked: no proxy'), { kind: 'index_ip_blocked' }); } }) };
  for (let i = 0; i < 3; i++) await assert.rejects(GS.ensureCcCollections(fakeUF, { now: () => 0 }), (e) => GS.ccCollinfoFailure(e, fakeUF).status === 'index_ip_blocked');
  assert.equal(calls, 1);
  GS.resetCcCollections();
});

// ship-check (Codex + Claude reviewers): the URL_FIND pool runs 8 reviews at once; each must not start its own
// collinfo fetch (each proxied fetch is a ScrapingBee credit), neither on first load nor when the cool-down ends.
test('collinfo: concurrent reviews share one fetch; failed retries double the cool-down, capped', async () => {
  const GS = require('./gap-strategies.js');
  GS.resetCcCollections();
  let t = 0; let calls = 0; let up = false; let release;
  const fakeUF = { INDEX_SKIP_LABEL: UF.INDEX_SKIP_LABEL, setCcCollections: () => {},
    defaultDeps: () => ({ fetchText: async () => { calls++; await new Promise((r) => { release = r; }); if (up) return '[]'; throw new TypeError('fetch failed'); } }) };
  const opts = { now: () => t };
  const wave = () => Array.from({ length: 8 }, () => GS.ensureCcCollections(fakeUF, opts).then(() => 'ok', (e) => GS.ccCollinfoFailure(e, fakeUF).error));
  let p = wave(); await new Promise((r) => setImmediate(r)); release();
  assert.deepEqual(await Promise.all(p), Array(8).fill('collinfo: fetch failed')); assert.equal(calls, 1);
  // cool-down 1 = 10 min; retry fails -> cool-down 2 = 20 min
  t += GS.CC_COLLINFO_COOLDOWN_MS;
  p = wave(); await new Promise((r) => setImmediate(r)); release(); await Promise.all(p); assert.equal(calls, 2);
  t += GS.CC_COLLINFO_COOLDOWN_MS; // only 10 of 20 min elapsed: still skipping
  assert.equal(await GS.ensureCcCollections(fakeUF, opts).catch((e) => GS.ccCollinfoFailure(e, fakeUF).error), UF.INDEX_SKIP_LABEL); assert.equal(calls, 2);
  t += GS.CC_COLLINFO_COOLDOWN_MS; up = true; // 20 min: the retry runs, all 8 share it and succeed
  p = wave(); await new Promise((r) => setImmediate(r)); release();
  assert.deepEqual(await Promise.all(p), Array(8).fill('ok')); assert.equal(calls, 3);
  GS.resetCcCollections();
});

test('collinfo: a failed index-list load is an index-down night for route exhaustion, never the review\'s own refusal', () => {
  const RE = require('./gap-route-exhaustion.js');
  assert.equal(RE.indexLookupFailed('error', 'collinfo: fetch failed'), 'down');
  assert.equal(RE.indexLookupFailed('error', UF.INDEX_SKIP_LABEL), 'down');
  assert.equal(RE.indexLookupFailed('error', 'COMMON_CRAWL down: HTTP 503'), 'sent'); // BRO-8822 v6: only a confirmed failure is a refusal
  assert.equal(RE.indexLookupFailed('error', 'COMMON_CRAWL HTTP 503'), 'down');
});

// skeptic gap: drive the REAL urlFind (the production entry) with 8 parallel reviews and a dead collinfo.
test('urlFind x8 in parallel with a dead collinfo: one fetch, then cool-down skips the alert reads as skips', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const GS = require('./gap-strategies.js');
  GS.resetCcCollections();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uf-collinfo-'));
  fs.mkdirSync(path.join(tmp, 'julie-west-end-2018'));
  const fp = path.join(tmp, 'julie-west-end-2018', 'telegraph--x.json');
  fs.writeFileSync(fp, JSON.stringify({ showId: 'julie-west-end-2018', outletId: 'telegraph', criticName: 'X Y', url: null, fullText: 'short' }));
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..');
  const origDeps = UF.defaultDeps; const origRun = UF.runMethod;
  let fetches = 0; let ran = 0;
  UF.defaultDeps = () => ({ ...origDeps(), fetchText: async () => { fetches++; await new Promise((r) => setTimeout(r, 20)); throw new TypeError('fetch failed'); } });
  UF.runMethod = async () => { ran++; return { candidates: [], tried: [], error: null }; };
  try {
    const opts = { dir: tmp, rootDir: root, methods: ['COMMON_CRAWL'], freeOnly: true };
    const run8 = () => Promise.all(Array.from({ length: 8 }, () => GS.urlFind({ filePath: fp, showId: 'julie-west-end-2018' }, opts, { indexBreaker: {}, gate: async () => ({ ok: false }) })));
    const first = await run8();
    const second = await run8(); // inside the cool-down
    assert.equal(fetches, 1, 'one collinfo fetch for 16 reviews');
    assert.equal(ran, 0, 'no index query without the collection list');
    for (const r of first) { assert.equal(r.methods.COMMON_CRAWL, 'error'); assert.equal(r.methodErrors.COMMON_CRAWL, 'collinfo: fetch failed'); }
    for (const r of second) { assert.equal(r.methods.COMMON_CRAWL, 'error'); assert.equal(r.methodErrors.COMMON_CRAWL, UF.INDEX_SKIP_LABEL); }
    const rows = [...first, ...second].map((r) => ({ strategy: 'URL_FIND', ts: '2026-12-05T06:00:00Z', detail: { methods: r.methods, methodErrors: r.methodErrors } }));
    const out = urlFindMethodErrorRates(rows, { nowMs: Date.parse('2026-12-05T07:00:00Z') });
    assert.equal(out.length, 1); assert.equal(out[0].errored, 8); assert.equal(out[0].breakerSkipped, 8);
  } finally { UF.defaultDeps = origDeps; UF.runMethod = origRun; GS.resetCcCollections(); fs.rmSync(tmp, { recursive: true, force: true }); }
});
