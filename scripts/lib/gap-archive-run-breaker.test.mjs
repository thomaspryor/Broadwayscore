import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { after } from 'node:test';
const require = createRequire(import.meta.url);
const B = require('./gap-archive-run-breaker.js');
const busy = { ok: false, outcome: 'non_evidence', reason: 'archive_unavailable: rate_limited: web.archive.org queue, 90s to wait' };

test('isArchiveBusyResult: rate_limited and HTTP 429/503 only', () => {
  assert.equal(B.isArchiveBusyResult(busy), true);
  assert.equal(B.isArchiveBusyResult({ ok: false, reason: 'archive_unavailable: CDX HTTP 429' }), true);
  assert.equal(B.isArchiveBusyResult({ ok: false, reason: 'archive_unavailable: archive_auth_required: x' }), false);
  assert.equal(B.isArchiveBusyResult({ ok: false, reason: 'archive_empty' }), false);
  assert.equal(B.isArchiveBusyResult({ ok: true }), false);
  assert.equal(B.isArchiveBusyResult(null), false);
});

test('opens after LIMIT consecutive busy tries, stays open', () => {
  const b = B.createArchiveRunBreaker();
  for (let i = 0; i < B.ARCHIVE_BREAKER_LIMIT - 1; i++) { b.record(busy); assert.equal(b.isOpen(), false); }
  b.record(busy);
  assert.equal(b.isOpen(), true);
});

test('any answered try resets the streak (a real run never trips on scattered 429s)', () => {
  const b = B.createArchiveRunBreaker({ limit: 3 });
  b.record(busy); b.record(busy);
  b.record({ ok: false, outcome: 'no_evidence', reason: 'archive_empty' });
  b.record(busy); b.record(busy);
  assert.equal(b.isOpen(), false);
});

test('replay of 2026-12-17 (69/69 rate_limited): only the breaker count is attempted', () => {
  const b = B.createArchiveRunBreaker(); let attempted = 0;
  for (let i = 0; i < 69; i++) { if (b.isOpen()) { b.noteSkipped(); continue; } attempted++; b.record(busy); }
  assert.equal(attempted, B.ARCHIVE_BREAKER_LIMIT);
  assert.equal(b.stats().skipped, 69 - B.ARCHIVE_BREAKER_LIMIT);
});

test('driver wires the breaker around S.archive', () => {
  const src = fs.readFileSync(new URL('../gap-recovery-driver.js', import.meta.url), 'utf8');
  assert.match(src, /gap-archive-run-breaker/);
  assert.match(src, /archiveBreaker\.isOpen\(\)/);
  assert.match(src, /archiveBreaker\.record\(got\)/);
});

test('BRO-9198: a blocked archive sends each review to its next route, keeping one probe', () => {
  const T = require('./gap-strategy-table.js');
  const { openDisposition } = require('./gap-open-disposition.js');
  // The real route picker over the real table; `spent` = routes this review has already used up.
  const cand = (reviewKey, gapClass, spent = {}, extra = {}) => {
    const reselect = (gates = {}) => T.selectStrategy({ gapClass, hasUrl: true, hasAdapter: false, runGates: gates, eligible: (s) => (spent[s] ? { ok: false, reason: spent[s] } : { ok: true, reason: 'ok' }), ...extra });
    return { reviewKey, gapClass, recency: 'historic', ...reselect(), reselect };
  };
  const probe = cand('a', 'TRUNCATED_OTHER', { REFETCH_FREE: 'abandoned' });
  const find = cand('b', 'TRUNCATED_OTHER', { REFETCH_FREE: 'abandoned' });
  const paid = cand('c', 'TRUNCATED_OTHER', { REFETCH_FREE: 'abandoned', URL_FIND: 'route_exhausted' });
  const dead = cand('d', 'URL_DEAD', { URL_FIND: 'route_exhausted' });
  const free = cand('e', 'NEVER_FETCHED');
  const exhausted = cand('f', 'URL_DEAD', { ARCHIVE: 'route_exhausted', URL_FIND: 'route_exhausted' });
  const owned = { reviewKey: 'g', strategy: null, skipped: [{ strategy: 'ANY', reason: 'excluded_record' }], reselect: null };
  const before = JSON.stringify([free, exhausted, owned]);
  assert.deepEqual([probe, find, paid, dead].map((c) => c.strategy), Array(4).fill('ARCHIVE'));
  assert.deepEqual(B.replanBlockedArchive([probe, find, paid, dead, free, exhausted, owned], { notedAt: 1, probes: 1 }), { probes: 1, moved: 2, held: 1 });
  assert.deepEqual([probe, find, paid, dead].map((c) => c.strategy), ['ARCHIVE', 'URL_FIND', 'PAID_FETCH', null]);
  assert.equal(JSON.stringify([free, exhausted, owned]), before, 'rows not planned to ARCHIVE keep their plan');
  // Nothing else to try: open and waiting, never parked or written off on the block's account.
  assert.deepEqual(openDisposition(dead), { parked: false, disposition: 'waiting' });
  assert.equal(require('./gap-recovery-nightly.js').planCounts([probe, find, dead, exhausted]).openArchive, 2);
  const GT = require('./gap-terminal.js').groupTerminalCandidates([dead], new Map());
  assert.deepEqual(GT.open, { waiting_on_retry: 1 });
  // A browser session lost mid-run falls through past ARCHIVE too.
  const login = cand('h', 'PAYWALL_TRUNCATED', {}, { hasAdapter: true });
  assert.equal(login.strategy, 'BROWSER_SESSION');
  B.replanBlockedArchive([login], { notedAt: 1 });
  assert.equal(login.reselect({ BROWSER_SESSION: { ok: false, reason: 'auth_failed' } }).strategy, 'REFETCH_FREE');
});

test('BRO-9198: a pool of probes leads the run, and gives up its turn once the breaker opens', () => {
  const T = require('./gap-strategy-table.js');
  const cand = (reviewKey, gapClass = 'URL_DEAD') => { const reselect = (runGates = {}) => T.selectStrategy({ gapClass, hasUrl: true, hasAdapter: false, runGates }); return { reviewKey, ...reselect(), reselect }; };
  const rows = [cand('free', 'NEVER_FETCHED'), ...Array.from({ length: B.ARCHIVE_PROBES + 3 }, (_, i) => cand(`r${i}`))];
  assert.deepEqual(B.replanBlockedArchive(rows, { notedAt: 1 }), { probes: B.ARCHIVE_PROBES, moved: 3, held: 0 });
  const work = B.archiveProbesFirst(rows);
  assert.deepEqual(work.map((c) => c.reviewKey), ['r0', 'r1', 'r2', 'r3', 'r4', 'free', 'r5', 'r6', 'r7']);
  // Replay: the first two probes never reach a snapshot, the third meets the block.
  const b = B.createArchiveRunBreaker(); const ran = [];
  const answers = [{ ok: false, reason: 'archive_empty' }, { ok: false, reason: 'archive_unavailable: CDX HTTP 500' }, { ok: false, reason: 'archive_unavailable: archive_blocked: x' }];
  for (const w of work) { const c = B.probeAfterBreaker(w, { breakerOpen: b.isOpen(), findSlots: 2 }); ran.push(c.strategy); if (c.strategy === 'ARCHIVE') b.record(answers.shift()); }
  assert.deepEqual(ran, ['ARCHIVE', 'ARCHIVE', 'ARCHIVE', 'URL_FIND', 'URL_FIND', 'REFETCH_FREE', 'URL_FIND', 'URL_FIND', 'URL_FIND']);
  assert.equal(B.probeAfterBreaker(work[3], { breakerOpen: true, findSlots: 1 }).urlFindFreeOnly, true, 'never an unplanned paid search');
  const other = { strategy: 'ARCHIVE' };
  assert.equal(B.probeAfterBreaker(other, { breakerOpen: true, findSlots: 1 }), other);
});

test('BRO-9198: probe fallbacks stay inside the link-search caps; a catch-up round searches nothing', () => {
  const T = require('./gap-strategy-table.js');
  const UF = require('./gap-url-find.js');
  const env = require('./gap-recovery-nightly.js').catchUpEnv({}, 1);
  const paidMax = Number(env.GAP_URL_FIND_MAX_PER_RUN); const freeMax = Number(env.GAP_URL_FIND_FREE_MAX_PER_RUN);
  // The driver's own sequence: reserve, plan the rest, then each probe's turn after the breaker opened.
  const searches = (paid, free, n = 20) => {
    const rows = Array.from({ length: n }, (_, i) => { const reselect = (runGates = {}) => T.selectStrategy({ gapClass: 'URL_DEAD', hasUrl: true, hasAdapter: false, runGates }); return { reviewKey: `s/r${i}`, outletId: 'x', ...reselect(), reselect }; });
    B.replanBlockedArchive(rows, { notedAt: 1 });
    let slots = B.probeFindSlots(rows, free);
    const work = UF.planUrlFindWork(rows, { paidSlots: paid, freeSlots: free - slots, freeInPlace: true, tierOf: () => null });
    return B.archiveProbesFirst(work).map((w) => { const c = B.probeAfterBreaker(w, { breakerOpen: true, findSlots: slots }); if (c.archiveProbe && c.strategy === 'URL_FIND') slots--; return c; }).filter((c) => c.strategy === 'URL_FIND').length;
  };
  assert.equal(searches(paidMax, freeMax), 0);
  assert.equal(searches(0, 3), 3);
  assert.equal(searches(2, 8), 10);
  // A probe whose next route is not a link search needs no slot.
  const free = { archiveProbe: true, strategy: 'ARCHIVE', reselect: () => ({ strategy: 'REFETCH_FREE', skipped: [] }) };
  assert.equal(B.probeAfterBreaker(free, { breakerOpen: true, findSlots: 0 }).strategy, 'REFETCH_FREE');
  // A lost login now falls past ARCHIVE too: it must not reach a switched-off link search either.
  assert.equal(UF.fallbackUrlFindSlot({ plannedStrategy: 'BROWSER_SESSION', paidUsed: 0, paidMax, freeMax }), null);
  assert.deepEqual(UF.fallbackUrlFindSlot({ plannedStrategy: 'BROWSER_SESSION', paidUsed: 0, paidMax: 0, freeMax: 5 }), { freeOnly: true, paidUsed: 0 });
});

test('BRO-9198: the real driver plan moves reviews only while a block is noted, and never on a --strategy=ARCHIVE run', () => {
  const { makeTmpDir } = require('./tmpdir-for-tests.js');
  const RL = require('./archive-rate-limiter.js');
  const dir = makeTmpDir(after, 'archive-replan-');
  const n = B.ARCHIVE_PROBES + 2;
  fs.mkdirSync(path.join(dir, 'texts', 'old-show-2015'), { recursive: true });
  for (let i = 0; i < n; i++) fs.writeFileSync(path.join(dir, 'texts', 'old-show-2015', `variety--critic-${i}.json`), JSON.stringify({ showId: 'old-show-2015', outletId: 'variety', outlet: 'Variety', criticName: `Critic ${i}`, url: `https://variety.com/2015/legit/reviews/old-show-${i}/`, httpStatus: 404, incompleteReason: 'url_dead', fullText: null }));
  fs.writeFileSync(path.join(dir, 'shows.json'), JSON.stringify({ shows: [{ id: 'old-show-2015', title: 'Old Show', openingDate: '2015-03-01', closingDate: '2015-09-01', status: 'closed', category: 'broadway' }] }));
  fs.writeFileSync(path.join(dir, 'reviews.json'), JSON.stringify({ reviews: [] }));
  const plan = (rate, extra = []) => {
    const out = path.join(dir, 'plan.json');
    execFileSync(process.execPath, [new URL('../gap-recovery-driver.js', import.meta.url).pathname, '--dry-run', `--json=${out}`, ...extra], { stdio: 'pipe', env: { ...process.env, REVIEW_TEXTS_DIR: path.join(dir, 'texts'), SHOWS_JSON_PATH: path.join(dir, 'shows.json'), PUBLISHED_REVIEWS_JSON: path.join(dir, 'reviews.json'), GAP_RECOVERY_LEDGER_PATH: path.join(dir, 'ledger.jsonl'), GAP_LOW_IMPACT: '0', ARCHIVE_RATE_DIR: rate } });
    const c = JSON.parse(fs.readFileSync(out, 'utf8')).candidates;
    return [c.length, c.filter((x) => x.strategy === 'ARCHIVE').length];
  };
  const clear = path.join(dir, 'clear'); const noted = path.join(dir, 'noted');
  fs.mkdirSync(clear); fs.mkdirSync(noted);
  fs.writeFileSync(path.join(noted, RL.SNAPSHOT_BLOCK_FILE), JSON.stringify({ untilMs: Date.now() - 4 * 864e5 })); // a 4-day-old block nothing has disproved
  assert.deepEqual(plan(clear), [n, n]);
  assert.deepEqual(plan(noted), [n, B.ARCHIVE_PROBES]);
  assert.deepEqual(plan(noted, ['--strategy=ARCHIVE']), [n, n]);
});

test('BRO-9198: the blocked-archive alert stands while reviews are moved for it, even when no probe met the block', () => {
  const N = require('./gap-recovery-nightly.js');
  const H = require('../health-check.js');
  const nowMs = Date.parse('2027-01-02T08:00:00Z');
  const row = (extra) => N.buildNightlyRow({ runId: 'n', status: 'ran', nowMs, trigger: 'scheduled', counts: { openTotal: 100, openLive: 90, openArchive: 7 }, summary: { byStrategy: { ARCHIVE: { attempted: 5, accepted: 0, outcomes: { 'no_evidence:archive_empty': 5 }, unavailableReasons: {} } }, ...extra } });
  const told = (r) => r.alerts.some((a) => a.key === 'archive_blocked');
  const replan = { probes: 5, moved: 1100, held: 86 };
  const stands = row({ archiveReplan: replan, archiveBlockStands: true });
  assert.equal(told(stands), true);
  assert.equal(told(row({ archiveReplan: replan })), true, 'a run cut short before its last check');
  assert.equal(told(row({ archiveReplan: replan, archiveBlockStands: false })), false, 'a probe read a snapshot: the block is over');
  assert.equal(told(row({ archiveBlockStands: true })), false, 'nothing was moved');
  stands.backlogForecast = [{ name: 'gap-recovery-open', ok: false, verdict: 'slow', size: 90, daysToEmpty: null }];
  assert.match(H.backlogForecastResults([stands], nowMs + 36e5).find((r) => /missing review texts/.test(r.name)).message, /7 of them need a saved copy from the Internet Archive, which is refusing our computer/);
});
