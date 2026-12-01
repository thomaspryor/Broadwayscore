// BRO-8632: why recovered review texts were reopened, and the guards that stop it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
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
  const R = require('../restore-lost-recoveries.js');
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
  const plan = R.planRestores(rows, { readCurrent: (k) => current[k], readBlob: (s) => blobs[s] });
  assert.deepEqual(plan.map((p) => p.key), ['a/x.json']);
});
