// BRO-8632: why recovered review texts were reopened, and the guards that stop it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
// urlFind reads shows.json: point it at a fixture so a bot data commit cannot turn this red.
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([{ id: 'julie-west-end-2018', title: 'Julie' }]));
const C = require('./gap-reopen-cause.js');
const here = path.dirname(fileURLToPath(import.meta.url));
const words = (n) => 'word '.repeat(Math.ceil(n / 5)).slice(0, n);

// Real case: rosie-revere st-louis-mag, recovered 2601ch, collector re-fetched the 504ch teaser.
const recovered = { fullText: words(2601), contentTier: 'truncated', fetchMethod: 'gap-recovery-refetch-free', textRecoveryProvenance: { priorTextLength: 504 } };

test('a recovered text is not replaced by a shorter collector fetch', () => {
  const r = C.recoveredTextDowngrade(recovered, words(504));
  assert.equal(r.skip, true);
  assert.match(r.reason, /2601ch.*504ch/);
});

test('Wayback-job recoveries are protected too (fetchMethod only)', () => {
  assert.equal(C.recoveredTextDowngrade({ fullText: words(3943), fetchMethod: 'wayback-recovery' }, words(1200)).skip, true);
  assert.equal(C.recoveredTextDowngrade({ fullText: words(4196), sourceMethod: 'gap-recovery-archive', fetchMethod: 'gap-recovery-wayback-earliest' }, words(3206)).skip, true);
});

test('an equal-or-longer fetch, or a small trim, still writes', () => {
  assert.equal(C.recoveredTextDowngrade(recovered, words(3000)).skip, false);
  assert.equal(C.recoveredTextDowngrade(recovered, words(2400)).skip, false); // >= 90%
});

test('paid/archive recoveries are held at 90%; free same-url ones may take a cleaner extraction down to 40%', () => {
  const paid = { fullText: words(2607), fetchMethod: 'gap-recovery-paid-fetch', sourceMethod: 'gap-recovery-paid-fetch' };
  assert.equal(C.recoveredTextDowngrade(paid, words(2217)).skip, true); // ruthless splash-magazines, 85%
  const free = { fullText: words(2468), fetchMethod: 'gap-recovery-refetch-free', sourceMethod: 'gap-recovery-refetch-free' };
  assert.equal(C.recoveredTextDowngrade(free, words(1383)).skip, false); // BRO-7171 ilford-boy: chrome stripped
  assert.equal(C.recoveredTextDowngrade(free, words(504)).skip, true); // the teaser
  // 50% but under the reconcile's 500-char substantive floor: would be 'lost', so blocked
  assert.equal(C.recoveredTextDowngrade({ ...free, fullText: words(600) }, words(300)).skip, true);
});

test('non-recovered texts keep the old behaviour', () => {
  assert.equal(C.recoveredTextDowngrade({ fullText: words(2601), fetchMethod: 'playwright' }, words(504)).skip, false);
  assert.equal(C.recoveredTextDowngrade({ fullText: '' , fetchMethod: 'gap-recovery-refetch-free' }, words(504)).skip, false);
});

test('a refetch meant to replace the body is allowed', () => {
  assert.equal(C.recoveredTextDowngrade(recovered, words(504), { forced: true }).skip, false);
  assert.equal(C.recoveredTextDowngrade(recovered, words(504), { urlCorrected: true }).skip, false);
  assert.equal(C.recoveredTextDowngrade({ ...recovered, needsRefetch: true }, words(504)).skip, false);
  assert.equal(C.recoveredTextDowngrade({ ...recovered, contentVerification: { wrongArticle: true } }, words(504)).skip, false);
  assert.equal(C.recoveredTextDowngrade(recovered, words(504), { differentUrl: true }).skip, false); // discovered url: new article
});

test('collect-review-texts.js applies the guard before writing fullText', () => {
  const src = fs.readFileSync(path.join(here, '..', 'collect-review-texts.js'), 'utf8');
  const fn = src.slice(src.indexOf('async function updateReviewJson('));
  const guard = fn.indexOf("require('./lib/gap-reopen-cause').recoveredTextDowngrade(data, cleanedText");
  const cleaned = fn.indexOf('const cleanedText =');
  const forced = fn.indexOf('const forcedReplacement =');
  const write = fn.indexOf('data.fullText = cleanedText;');
  assert.ok(guard > 0, 'guard must check the final cleaned body in updateReviewJson');
  assert.ok(cleaned < guard && guard < forced && forced < write, 'guard must run after cleaning and before any mutation/replacement');
  assert.match(fn.slice(guard, guard + 600), /differentUrl:[^\n]*urlCanonicallyChanged/);
  const wrongClear = fn.indexOf('delete data.contentVerification.wrongArticle');
  assert.ok(guard < wrongClear, 'guard must read the stored wrongArticle verdict before it is cleared');
});

// Real case: 8 Wayback CI landings at 04:24 read as lost by the 06:30 Mac reconcile.
test('reopens whose text is on origin/main are dropped as stale-clone', () => {
  const rows = [
    { ts: '2026-11-30T04:24:50Z', reviewKey: 'and-juliet-west-end-2019/i-paper--sam-marlowe.json', outcome: 'recovered', bytesAfter: 2482 },
    { ts: '2026-11-28T02:58:00Z', reviewKey: 'rosie/st-louis-mag--allison-schmidt.json', outcome: 'recovered', bytesAfter: 2601 },
  ];
  const reopens = rows.map((r) => ({ reviewKey: r.reviewKey, outcome: 'reopened' }));
  const origin = {
    'and-juliet-west-end-2019/i-paper--sam-marlowe.json': { fullText: words(2482) },
    'rosie/st-louis-mag--allison-schmidt.json': { fullText: words(504) },
  };
  const { kept, dropped } = C.dropStaleCloneReopens(reopens, rows, (k) => origin[k] || null);
  assert.deepEqual(dropped.map((d) => d.reviewKey), ['and-juliet-west-end-2019/i-paper--sam-marlowe.json']);
  assert.deepEqual(kept.map((d) => d.reviewKey), ['rosie/st-louis-mag--allison-schmidt.json']);
  // origin unreadable keeps the reopen (unknown is not intact)
  assert.equal(C.dropStaleCloneReopens(reopens, rows, () => { throw new Error('git'); }).kept.length, 2);
});

test('gap-recovery-driver reconcile re-checks origin/main', () => {
  const src = fs.readFileSync(path.join(here, '..', 'gap-recovery-driver.js'), 'utf8');
  const fn = src.slice(src.indexOf('async function runReconcile('), src.indexOf('async function runReconcile(') + 2500);
  assert.match(fn, /dropStaleCloneReopens\(/);
  assert.match(fn, /refreshOrigin\(/);
});

test('classifyReopenCause names the cause from file history', () => {
  const ok = { fullText: words(2601) };
  const short = { fullText: words(504) };
  assert.deepEqual(C.classifyReopenCause({ recoveredBytes: 2482, originAtReopen: { fullText: words(2482) } }), { cause: 'stale_clone', writer: null });
  assert.deepEqual(C.classifyReopenCause({ recoveredBytes: 2601, originAtReopen: short, history: [{ subject: 'x', review: ok }, { subject: 'chore: Checkpoint review texts (206 collected)', review: short }] }), { cause: 'collector_shorter_refetch', writer: 'collect-review-texts' });
  assert.equal(C.classifyReopenCause({ recoveredBytes: 2746, originAtReopen: short, history: [{ subject: 'data: Opening night poller — collected review texts', review: short }] }).cause, 'collector_shorter_refetch');
  assert.equal(C.classifyReopenCause({ recoveredBytes: 8713, originAtReopen: short, history: [{ subject: 'BRO-8292: re-trim 7 joint split parents', review: short }] }).cause, 'deliberate_trim');
  assert.equal(C.classifyReopenCause({ recoveredBytes: 398, originAtReopen: null, history: [{ subject: 'data: Execute Approved Fix — Commit and push changes', review: null }] }).cause, 'file_removed');
  assert.equal(C.classifyReopenCause({ recoveredBytes: 3654, originAtReopen: { fullText: '' }, history: [{ subject: 'data: Gather Review Data — Commit review data', review: { fullText: '' } }] }).cause, 'blanked');
});

test('deliberate trims are recognised so a restore never undoes them', () => {
  // all-the-worlds-a-stage theater-life: joint article trimmed to its own section (BRO-8292)
  assert.equal(C.deliberateTrimMarker({ fullText: words(1431), multiShowSplitParent: true, multiShowSplitTextLength: 1431 }), 'multiShowSplitParent');
  // p-rn-play nytimes: NYT London column, only the Porn Play paragraphs kept by hand
  assert.equal(C.deliberateTrimMarker({ fullText: words(1855), textRecoveryProvenance: { columnSectionIsolated: { by: 'hand' } } }), 'textRecoveryProvenance.columnSectionIsolated');
  assert.equal(C.deliberateTrimMarker({ fullText: words(504), fetchMethod: 'playwright' }), null);
});

test('restore-lost-recoveries plans only guard-blocked shrinks and skips deliberate trims', () => {
  const rows = [
    { ts: '2026-11-27T00:21:00Z', reviewKey: 'a/x.json', outcome: 'recovered', strategy: 'REFETCH_FREE', pushedBlob: 'A', bytesAfter: 2601 },
    { ts: '2026-11-30T06:53:00Z', reviewKey: 'a/x.json', outcome: 'reopened', reason: 'recovered_text_lost' },
    { ts: '2026-11-19T07:52:00Z', reviewKey: 'b/y.json', outcome: 'recovered', strategy: 'REFETCH_FREE', pushedBlob: 'B', bytesAfter: 8713 },
    { ts: '2026-11-20T00:00:00Z', reviewKey: 'c/z.json', outcome: 'recovered', strategy: 'ARCHIVE', pushedBlob: 'C', bytesAfter: 3000 },
    { ts: '2026-11-21T00:00:00Z', reviewKey: 'c/z.json', outcome: 'pending_push', strategy: 'PAID_FETCH' },
  ];
  const url = 'https://example.com/review';
  const blobs = {
    A: { url, fullText: words(2601), fetchMethod: 'gap-recovery-refetch-free', sourceMethod: 'gap-recovery-refetch-free' },
    B: { url, fullText: words(8713), fetchMethod: 'gap-recovery-refetch-free', sourceMethod: 'gap-recovery-refetch-free' },
    C: { url, fullText: words(3000), fetchMethod: 'gap-recovery-archive', sourceMethod: 'gap-recovery-archive' },
  };
  const current = {
    'a/x.json': { url, fullText: words(504), fetchMethod: 'playwright' },
    'b/y.json': { url, fullText: words(1431), multiShowSplitParent: true },
    'c/z.json': { url, fullText: words(500), fetchMethod: 'playwright' },
  };
  rows.push({ ts: '2026-11-20T00:00:00Z', reviewKey: 'd/w.json', outcome: 'recovered', strategy: 'ARCHIVE', pushedBlob: 'C', bytesAfter: 3000 });
  rows.push({ ts: '2026-11-20T00:00:00Z', reviewKey: 'e/v.json', outcome: 'recovered', strategy: 'ARCHIVE', pushedBlob: 'C', bytesAfter: 3000 });
  current['d/w.json'] = { url, fullText: words(500), wrongShow: true }; // judged since
  current['e/v.json'] = { url, fullText: '', fetchMethod: 'gap-recovery-wayback-earliest' }; // quarantined
  rows.push({ ts: '2026-11-20T00:00:00Z', reviewKey: 'f/u.json', outcome: 'recovered', strategy: 'ARCHIVE', pushedBlob: 'C', bytesAfter: 3000 });
  current['f/u.json'] = { url, fullText: words(500), manualContentTier: 'complete' }; // hand-pasted
  const plan = C.planRestores(rows, { readCurrent: (k) => current[k], readBlob: (s) => blobs[s] });
  assert.deepEqual(plan.map((p) => p.key), ['a/x.json']);
});

// ---- 2026-12-08 round: the reopens that kept happening after the first fix landed (12-02..12-08) ----
const L = require('./gap-recovery-ledger.js');
const LION = 'https://www.theguardian.com/stage/2011/jan/04/lion-king-michael-billington-review';
const supersededRow = (url) => ({ ts: '2026-12-07T06:30:05Z', reviewKey: 'the-lion-king-west-end-2021/guardian--michael-billington.json', strategy: 'URL_FIND', outcome: 'reopened', reason: L.SUPERSEDED_REASON, url });

test('supersededBlockUrls: URL_FIND may not re-take a url whose recovery the collector superseded (lion-king guardian, 8 re-pushes)', () => {
  const review = { url: LION, fullText: words(1867), contentTier: 'truncated', fetchMethod: 'guardian-api' };
  assert.deepEqual(L.supersededBlockUrls([supersededRow(LION)], review), [LION]);
  // canonical variant of the same url is still the same url
  assert.deepEqual(L.supersededBlockUrls([supersededRow(LION.replace('https://www.', 'http://'))], review).length, 1);
  // the newer writer's text degraded to a stub: recovering there is worth trying again
  assert.deepEqual(L.supersededBlockUrls([supersededRow(LION)], { ...review, fullText: words(200), contentTier: 'stub' }), []);
  // the review has since moved to another url: the old superseded url says nothing about it
  assert.deepEqual(L.supersededBlockUrls([supersededRow(LION)], { ...review, url: 'https://www.theguardian.com/stage/other' }), []);
  // a lost (not superseded) reopen does not block
  assert.deepEqual(L.supersededBlockUrls([{ ...supersededRow(LION), reason: 'recovered_text_lost' }], review), []);
});

test('urlFind skips a blocked (superseded) candidate and still takes a different url', async () => {
  const S = require('./gap-strategies.js');
  const UF = require('./gap-url-find.js');
  const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8632-uf-'));
  fs.mkdirSync(path.join(tmp, 'julie-west-end-2018'));
  const fp = path.join(tmp, 'julie-west-end-2018', 'guardian--x.json');
  fs.writeFileSync(fp, JSON.stringify({ showId: 'julie-west-end-2018', outletId: 'guardian', criticName: 'X Y', url: LION, fullText: words(1867), contentTier: 'truncated' }));
  const root = path.join(here, '..', '..');
  const origRun = UF.runMethod; const origFetch = UF.fetchCandidateText;
  const gated = [];
  UF.fetchCandidateText = async () => ({ ok: true, rawText: words(2228), html: '', tried: [] });
  try {
    UF.runMethod = async () => ({ candidates: [{ url: LION }], tried: [], error: null });
    const opts = { dir: tmp, rootDir: root, methods: ['WAYBACK_CDX'], freeOnly: true };
    const deps = { indexBreaker: {}, gate: async (a) => { gated.push(a.url); return { ok: true }; } };
    const blocked = await S.urlFind({ filePath: fp, showId: 'julie-west-end-2018' }, { ...opts, blockedUrls: [LION] }, deps);
    assert.equal(blocked.ok, false, 'the superseded url is not re-taken');
    assert.deepEqual(gated, []);
    // without the block (the bug) the same url is found and re-pushed
    const before = await S.urlFind({ filePath: fp, showId: 'julie-west-end-2018' }, opts, deps);
    assert.equal(before.ok, true);
    gated.length = 0;
    UF.runMethod = async () => ({ candidates: [{ url: LION }, { url: 'https://www.theguardian.com/culture/lion-king-review-2' }], tried: [], error: null });
    const other = await S.urlFind({ filePath: fp, showId: 'julie-west-end-2018' }, { ...opts, blockedUrls: [LION] }, deps);
    assert.equal(other.ok, true);
    assert.equal(other.url, 'https://www.theguardian.com/culture/lion-king-review-2');
  } finally { UF.runMethod = origRun; UF.fetchCandidateText = origFetch; fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('gap-recovery-driver wires the superseded urls into every URL_FIND search', () => {
  const src = fs.readFileSync(path.join(here, '..', 'gap-recovery-driver.js'), 'utf8');
  assert.match(src, /supersededBlockUrls\(/);
  assert.match(src, /S\.urlFind\(c, \{[^}]*blockedUrls/);
});

test('reconcile follows a rename past a stale text-less stub re-created under the old key (aladdin thestage)', () => {
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8632-rn-'));
  const show = path.join(dir, 'aladdin-2014');
  fs.mkdirSync(show);
  const key = 'aladdin-2014/thestage--unknown.json';
  const url = 'https://thestage.co.uk/reviews/aladdin-review-kings-theatre-glasgow';
  fs.writeFileSync(path.join(dir, key), JSON.stringify({ url: url.replace('https://', 'https://www.'), fullText: '', contentTier: 'stub', duplicateOf: 'thestage--arusa-qureshi.json' }));
  fs.writeFileSync(path.join(show, 'thestage--arusa-qureshi.json'), JSON.stringify({ url, fullText: words(2675), contentTier: 'complete', _renamedFrom: { file: key } }));
  try {
    const rows = [{ ts: '2026-12-01T06:40:30Z', reviewKey: key, strategy: 'BROWSER_SESSION', outcome: 'recovered', url, bytesAfter: 2675 }];
    assert.deepEqual(L.reconcileRecovered(rows, (k, r) => L.readReviewFollowingRename(dir, k, r)), [], 'text lives on in the renamed file');
    // a key whose own file still has text is read as is (no successor lookup)
    fs.writeFileSync(path.join(dir, key), JSON.stringify({ url, fullText: words(600), contentTier: 'truncated' }));
    assert.equal(L.readReviewFollowingRename(dir, key, rows[0]).fullText.length, 600);
    // a stub with no renamed successor is still a loss
    fs.writeFileSync(path.join(dir, key), JSON.stringify({ url, fullText: '', contentTier: 'stub' }));
    fs.rmSync(path.join(show, 'thestage--arusa-qureshi.json'));
    assert.equal(L.reconcileRecovered(rows, (k, r) => L.readReviewFollowingRename(dir, k, r)).length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('flip-flop tie-break never moves a url holding text fetched there to an aggregator\'s legacy url (the-nance newsday)', () => {
  const G = require('./review-write-guard.js');
  const Y = 'https://www.newsday.com/entertainment/theater/the-nance-review-superb-nathan-lane-disappointing-play-y16047';
  const LEGACY = 'http://www.newsday.com/entertainment/theater/superb-nathan-lane-disappointing-nance-1.5075539';
  const nance = {
    url: Y, playbillVerdictUrl: LEGACY, urlVerified: true, urlVerifiedAuto: true, contentTier: 'complete', fullText: words(4965),
    fetchMethod: 'gap-recovery-refetch-free', textFetchedAt: '2026-11-25T05:43:27.854Z',
    textRecoveryProvenance: { method: 'gap-recovery-refetch-free', priorTextLength: 3081 },
    _urlChangedClear: { from: LEGACY, to: Y, at: '2026-10-21T17:41:37.201Z', cleared: [] },
  };
  assert.equal(G._flipFlopShouldTakeIncoming(Y, LEGACY, nance), false);
  // text carried over from before the url changed is no proof (School Girls: the 404 held the old url's text)
  assert.equal(G._flipFlopShouldTakeIncoming(Y, LEGACY, { ...nance, textFetchedAt: '2026-10-01T00:00:00Z' }), true);
  // a stored text judged the wrong page is no proof either
  assert.equal(G._flipFlopShouldTakeIncoming(Y, LEGACY, { ...nance, contentVerification: { wrongArticle: true } }), true);
  assert.equal(G._flipFlopShouldTakeIncoming(Y, LEGACY, { ...nance, contentTier: 'truncated' }), true);
});

test('planRestores skips a shrink that dropped only page chrome (fela newsday: paywall line)', () => {
  const url = 'https://www.newsday.com/fela';
  const prose = Array.from({ length: 8 }, (_, i) => `In scene number ${['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'][i]} the show pushes some of my most closely held buttons with real verve. `).join('');
  const rows = [{ ts: '2026-11-25T13:22:45Z', reviewKey: 'fela-2009/newsday--linda-winer.json', outcome: 'recovered', strategy: 'ARCHIVE', pushedBlob: 'F', bytesAfter: 1347 }];
  const blob = { url, fullText: prose + 'newsday.com is now available at no charge to Newsday and Optimum Online subscribers. To continue reading, please log in or register now. '.repeat(4), fetchMethod: 'gap-recovery-wayback-earliest', sourceMethod: 'gap-recovery-archive' };
  const chromeOnly = C.planRestores(rows, { readCurrent: () => ({ url, fullText: prose, fetchMethod: 'archive' }), readBlob: () => blob });
  assert.deepEqual(chromeOnly, []);
  const proseLost = C.planRestores(rows, { readCurrent: () => ({ url, fullText: prose.slice(0, 200), fetchMethod: 'archive' }), readBlob: () => blob });
  assert.equal(proseLost.length, 1);
});

test('ship-check: blocked-only method is not done; rejection flags void live-text proof; short-sentence cuts still restore', async () => {
  // (a) blocked-only search leaves the method open (never METHOD_DONE)
  const S = require('./gap-strategies.js'); const UF = require('./gap-url-find.js'); const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8632-b-'));
  fs.mkdirSync(path.join(tmp, 'julie-west-end-2018'));
  const fp = path.join(tmp, 'julie-west-end-2018', 'guardian--x.json');
  fs.writeFileSync(fp, JSON.stringify({ showId: 'julie-west-end-2018', outletId: 'guardian', criticName: 'X Y', url: LION, fullText: words(1867), contentTier: 'truncated' }));
  const origRun = UF.runMethod;
  UF.runMethod = async () => ({ candidates: [{ url: LION }], tried: [], error: null });
  try {
    const r = await S.urlFind({ filePath: fp, showId: 'julie-west-end-2018' }, { dir: tmp, rootDir: path.join(here, '..', '..'), methods: ['WAYBACK_CDX'], freeOnly: true, blockedUrls: [LION] }, { indexBreaker: {}, gate: async () => ({ ok: true }) });
    assert.equal(r.methods.WAYBACK_CDX, 'superseded_only');
    assert.equal(UF.urlFindOutcome(r.methods, []).reason === 'url_not_found_all_methods', false);
  } finally { UF.runMethod = origRun; fs.rmSync(tmp, { recursive: true, force: true }); }
  // (b) a rejection verdict on the record voids the live-text proof
  const G = require('./review-write-guard.js');
  const Y = 'https://www.newsday.com/x-y16047'; const OLD = 'http://www.newsday.com/x-1.5075539';
  const rec = { url: Y, playbillVerdictUrl: OLD, contentTier: 'complete', fullText: words(4965), textFetchedAt: '2026-11-25T00:00:00Z', _urlChangedClear: { to: Y, at: '2026-10-21T00:00:00Z' } };
  assert.equal(G._flipFlopShouldTakeIncoming(Y, OLD, rec), false);
  for (const f of ['wrongProduction', 'wrongShow', 'isRoundupArticle']) assert.equal(G._flipFlopShouldTakeIncoming(Y, OLD, { ...rec, [f]: true }), true, f);
  // (c) a cut to the opening lines of a short-sentence review is still restored
  const url = 'https://x.example/r';
  const shortSent = Array.from({ length: 60 }, (_, i) => `Great cast ${i}. `).join('');
  const rows = [{ ts: '2026-11-25T00:00:00Z', reviewKey: 's/k.json', outcome: 'recovered', strategy: 'ARCHIVE', pushedBlob: 'B', bytesAfter: shortSent.length }];
  const plan = C.planRestores(rows, { readCurrent: () => ({ url, fullText: shortSent.slice(0, 120), fetchMethod: 'archive' }), readBlob: () => ({ url, fullText: shortSent, fetchMethod: 'gap-recovery-wayback-earliest', sourceMethod: 'gap-recovery-archive' }) });
  assert.equal(plan.length, 1);
});
