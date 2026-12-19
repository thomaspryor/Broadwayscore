/**
 * Guards the rescore-queue retirement contract (2026-07-26 incident).
 *
 * The bug: scripts/llm-scoring/index.ts had two success paths that persist a
 * score, and only one cleared `needsRescore`. Files scored via the Haiku
 * fallback stayed queued and were re-scored by every subsequent drain — a
 * queue that could never reach zero and unbounded 3-model API spend.
 *
 * Test 1-3 cover the pure helper. Test 4 is the one that actually prevents
 * recurrence: it reads index.ts and asserts every scoring success path that
 * calls saveReviewFile() is preceded by markRescoreComplete(). A new success
 * path added without the call fails here.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '../..');

const { markRescoreComplete, stampTerminalScoringFailure, isBlockedFromRescore, isDeterministicTextGateFailure } = require(path.join(REPO, 'scripts/lib/rescore-lifecycle.js'));
// Detector lives with its sibling in the canonical stuck-flag lib, not here.
const { isScoredButStillQueued } = require(path.join(REPO, 'scripts/lib/stuck-rescore-flag.js'));

test('markRescoreComplete clears the flag and stamps completion', () => {
  const f = { needsRescore: true, rescoreReason: 'bw-v6-decompression', assignedScore: 91 };
  markRescoreComplete(f, '2026-07-26T21:00:00.000Z');
  assert.equal(f.needsRescore, undefined, 'needsRescore must be gone');
  assert.equal(f.rescoreCompletedAt, '2026-07-26T21:00:00.000Z');
  assert.equal(
    f.rescoreReason,
    'bw-v6-decompression',
    'rescoreReason is history — audits group by it and must keep it'
  );
});

test('markRescoreComplete handles the snake_case spelling in older sweeps', () => {
  const f = { needs_rescore: true, assignedScore: 80 };
  markRescoreComplete(f, '2026-07-26T21:00:00.000Z');
  assert.equal(f.needs_rescore, undefined);
  assert.equal(f.rescoreCompletedAt, '2026-07-26T21:00:00.000Z');
});

test('markRescoreComplete is a no-op on a file that was never queued', () => {
  const f = { assignedScore: 75 };
  markRescoreComplete(f, '2026-07-26T21:00:00.000Z');
  assert.equal(f.rescoreCompletedAt, undefined, 'no stamp when nothing was retired');
});

test('isScoredButStillQueued fires only on the fallback fingerprint', () => {
  // The shape of the files genuinely stuck on 2026-07-26: scored by the
  // Haiku-fallback path (the only writer of this scoreSource) and still queued.
  assert.equal(
    isScoredButStillQueued({
      needsRescore: true,
      rescoreReason: 'bw-v6-decompression',
      scoreSource: 'manual-cleared-haiku-fallback',
      llmMetadata: { scoredAt: '2026-07-26T20:13:59.984Z' },
    }),
    true
  );
  // REGRESSION GUARD (the P1 caught in adversarial review): a legitimate requeue
  // of an already-scored review must NOT be called stuck. 162 corpus files look
  // like this, and the auditor's --fix deletes needsRescore — flagging them
  // would cancel real pending rescores.
  assert.equal(
    isScoredButStillQueued({
      needsRescore: true,
      rescoreReason: 'fullText added after excerpt-based scoring',
      scoreSource: 'llm-v6',
      llmMetadata: { scoredAt: '2026-06-01T00:00:00.000Z' },
    }),
    false
  );
  // Queued and genuinely never scored — pending, not stuck.
  assert.equal(
    isScoredButStillQueued({ needsRescore: true, rescoreReason: 'bw-v6-decompression' }),
    false
  );
  // Already retired by a post-fix run.
  assert.equal(
    isScoredButStillQueued({
      needsRescore: true,
      scoreSource: 'manual-cleared-haiku-fallback',
      llmMetadata: { scoredAt: '2026-07-26T20:13:59.984Z' },
      rescoreCompletedAt: '2026-07-26T21:00:00.000Z',
    }),
    false
  );
});

test('stampTerminalScoringFailure records reason, attempt count, and text fingerprint', () => {
  const f = { needsRescore: true, rescoreReason: 'bw-v6-decompression', fullText: 'x'.repeat(165) };
  stampTerminalScoringFailure(f, 'input_validation_failed:body_too_short', '2026-07-30T05:25:00.000Z');
  assert.equal(f.rescoreAttempts, 1);
  assert.equal(f.rescoreBlockedReason, 'input_validation_failed:body_too_short');
  assert.equal(f.rescoreBlockedAt, '2026-07-30T05:25:00.000Z');
  assert.equal(f.rescoreBlockedTextLength, 165);
  assert.equal(f.rescoreBlockedHadExcerpt, false);
  // needsRescore is untouched — this is queued-but-unscoreable work, not done.
  assert.equal(f.needsRescore, true);

  // A second failure on the same (unchanged) text increments the counter.
  stampTerminalScoringFailure(f, 'input_validation_failed:body_too_short', '2026-07-31T05:25:00.000Z');
  assert.equal(f.rescoreAttempts, 2);
});

test('isBlockedFromRescore skips only when fullText is unchanged since the block', () => {
  // No block stamp at all — never attempted, not blocked.
  assert.equal(isBlockedFromRescore({ needsRescore: true, fullText: 'short' }), false);

  // Blocked, and fullText is still the same length that failed — skip it.
  const blocked = { fullText: 'x'.repeat(165), rescoreBlockedReason: 'input_validation_failed:body_too_short', rescoreBlockedTextLength: 165 };
  assert.equal(isBlockedFromRescore(blocked), true);

  // fullText grew (e.g. a recovery pipeline re-scraped it) — eligible again,
  // no producer needed to remember to clear the stamp.
  const recovered = { fullText: 'x'.repeat(1200), rescoreBlockedReason: 'input_validation_failed:body_too_short', rescoreBlockedTextLength: 165 };
  assert.equal(isBlockedFromRescore(recovered), false);
});

test('isBlockedFromRescore unblocks when an excerpt appears since the block (ship-check P1)', () => {
  // Blocked with body_too_short — at the time, no excerpt existed, so the
  // scorer's isExcerpt:true bypass didn't apply and the length gate fired.
  const blockedNoExcerpt = {
    fullText: 'x'.repeat(165),
    rescoreBlockedReason: 'input_validation_failed:body_too_short',
    rescoreBlockedTextLength: 165,
    rescoreBlockedHadExcerpt: false,
  };
  assert.equal(isBlockedFromRescore(blockedNoExcerpt), true);

  // An aggregator excerpt gets ingested afterward (bwwExcerpt populated) —
  // fullText length is UNCHANGED, but the file is now scoreable via the
  // excerpt path (isExcerpt:true skips body_too_short entirely). Trusting
  // only the length fingerprint would keep this blocked forever.
  const sameTextNowHasExcerpt = {
    ...blockedNoExcerpt,
    bwwExcerpt: 'A BroadwayWorld roundup excerpt describing the production.',
  };
  assert.equal(isBlockedFromRescore(sameTextNowHasExcerpt), false);

  // Symmetric case: blocked while an excerpt existed (e.g. nav_chrome_majority
  // on the excerpt itself), excerpt later removed/cleared — also re-evaluate.
  const blockedWithExcerpt = {
    fullText: 'x'.repeat(50),
    rescoreBlockedReason: 'input_validation_failed:nav_chrome_majority',
    rescoreBlockedTextLength: 50,
    rescoreBlockedHadExcerpt: true,
    bwwExcerpt: 'stale excerpt',
  };
  assert.equal(isBlockedFromRescore(blockedWithExcerpt), true);
  const { bwwExcerpt, ...excerptCleared } = blockedWithExcerpt;
  assert.equal(isBlockedFromRescore(excerptCleared), false);
});

test('isBlockedFromRescore exempts Theatre Record capsules stamped body_too_short', () => {
  // TR print capsules (Mail on Sunday / Sunday Telegraph) in the 100-999 char
  // band were stamped body_too_short before the capsule exemption existed at
  // the validator call sites (scorer.ts / ensemble-scorer.ts). The gate they
  // failed no longer applies to them, so the stamp must not keep them out of
  // the queue — the unblock is logic-side, no review-texts writes needed.
  const trCapsule = {
    source: 'theatre-record',
    fullText: 'x'.repeat(787),
    rescoreBlockedReason: 'input_validation_failed:body_too_short',
    rescoreBlockedTextLength: 787,
    rescoreBlockedHadExcerpt: false,
  };
  assert.equal(isBlockedFromRescore(trCapsule), false);

  // Same length, same stamp, NOT theatre-record — a partial scrape of a long
  // review. The gate still applies; stays blocked.
  const partialScrape = { ...trCapsule, source: 'scrapingbee' };
  assert.equal(isBlockedFromRescore(partialScrape), true);
  const noSource = { ...trCapsule };
  delete noSource.source;
  assert.equal(isBlockedFromRescore(noSource), true);

  // TR file stamped for a DIFFERENT deterministic gate (nav chrome) — the
  // capsule exemption only voids body_too_short; nav chrome still reproduces.
  const trNavChrome = {
    ...trCapsule,
    rescoreBlockedReason: 'input_validation_failed:nav_chrome_majority',
  };
  assert.equal(isBlockedFromRescore(trNavChrome), true);
});

test('isDeterministicTextGateFailure excludes hallucinated_score (ship-check P1)', () => {
  // The two real deterministic gates (scorer.ts, ensemble-scorer.ts) both
  // stamp this exact prefix.
  assert.equal(isDeterministicTextGateFailure('input_validation_failed:body_too_short'), true);
  assert.equal(isDeterministicTextGateFailure('input_validation_failed:nav_chrome_majority'), true);
  // hallucinated_score is a POST-LLM refusal on text that already passed the
  // gates — it's stochastic (depends on model reasoning), not a function of
  // fullText, so it must NOT be treated as a permanent block. Regression
  // guard for the P1 an adversarial review caught: gating on the
  // inputValidationFailed boolean (which ensemble-scorer.ts also sets here)
  // would permanently exclude these files from --needs-rescore.
  assert.equal(isDeterministicTextGateFailure('hallucinated_score: LLM admitted scoring non-review content'), false);
  // BRO-9129: the pre-LLM no-usable-text exit is deterministic in the stored text, so it is stamped too
  // (it pinned the nightly drain's residual at 1 for 5+ days when it was not).
  assert.equal(isDeterministicTextGateFailure('Review text too short or missing'), true);
  assert.equal(isDeterministicTextGateFailure('Review text too short or missing, retry'), false);
  assert.equal(isDeterministicTextGateFailure(undefined), false);
});

test('every scoring success path in index.ts retires the rescore queue', () => {
  const src = fs.readFileSync(path.join(REPO, 'scripts/llm-scoring/index.ts'), 'utf8');
  const lines = src.split('\n');

  // Success-path saves persist a *scored* object. The rejection/failure paths
  // save `fileData` (the untouched input) and must NOT retire the queue —
  // those files still need a rescore.
  const successSaves = [];
  lines.forEach((line, i) => {
    if (!/saveReviewFile\(/.test(line)) return;
    if (/saveReviewFile\(filePath,\s*(scoredAny|result\.scoredFile)\s*\)/.test(line)) {
      successSaves.push(i);
    }
  });

  assert.ok(
    successSaves.length >= 2,
    `expected at least 2 scoring success paths, found ${successSaves.length} — ` +
      'if a path was renamed, update this test rather than deleting it'
  );

  // Anchor on the enclosing success block rather than a fixed line window: the
  // main path legitimately has ~30 lines of unrelated lifecycle handling
  // (singleModelEmergency, garbage detection) between the retirement call and
  // the save, and a fixed window produced a false positive on it.
  const SUCCESS_BLOCK = /\b(result|fbResult)\.success\s*&&\s*\1\.scoredFile\b/;
  for (const idx of successSaves) {
    let blockStart = -1;
    for (let i = idx; i >= 0; i--) {
      if (SUCCESS_BLOCK.test(lines[i])) { blockStart = i; break; }
    }
    assert.ok(
      blockStart !== -1,
      `saveReviewFile of a scored object at index.ts:${idx + 1} is not inside a ` +
        'recognized success block — update SUCCESS_BLOCK if the guard was reworded'
    );
    const block = lines.slice(blockStart, idx + 1).join('\n');
    assert.ok(
      /markRescoreComplete\(/.test(block),
      `scoring success path at index.ts:${idx + 1} persists a score without ` +
        'markRescoreComplete() — the file will be re-scored on every drain forever. ' +
        'See scripts/lib/rescore-lifecycle.js.'
    );
  }
});

test('BRO-9129 class guard: every pre-LLM "no usable text" scorer exit is a stamped terminal failure', () => {
  // Each scorer returns this literal when buildScoringInput yields no text. If a scorer's error
  // string drifts from the one isDeterministicTextGateFailure() knows, the file is re-selected by
  // every nightly drain forever and pins the needsRescore progress-watch at its residual.
  for (const rel of ['scripts/llm-scoring/ensemble-scorer.ts', 'scripts/llm-scoring/openai-scorer.ts']) {
    const src = fs.readFileSync(path.join(REPO, rel), 'utf8');
    const m = src.match(/error: '(Review text too short[^']*)'/);
    assert.ok(m, `${rel} must still return the no-usable-text error`);
    assert.equal(isDeterministicTextGateFailure(m[1]), true, `${rel} error "${m[1]}" must be a terminal text-gate failure`);
  }
  // Stamped, it leaves the queue until the text changes, then re-enters on its own.
  const f = { needsRescore: true, fullText: 'x'.repeat(3367) };
  stampTerminalScoringFailure(f, 'Review text too short or missing');
  assert.equal(isBlockedFromRescore(f), true);
  f.fullText += ' recovered';
  assert.equal(isBlockedFromRescore(f), false, 'new text must unblock it');
});

test('BRO-9129: a no-usable-text block lifts when a text-voiding flag clears or an excerpt grows', () => {
  const f = { needsRescore: true, fullText: 'x'.repeat(3000), wrongShow: true, showScoreExcerpt: 'short ten' };
  stampTerminalScoringFailure(f, 'Review text too short or missing');
  assert.equal(isBlockedFromRescore(f), true);
  const g = { ...f }; delete g.wrongShow;
  assert.equal(isBlockedFromRescore(g), false, 'clearing wrongShow must unblock');
  const h = { ...f, showScoreExcerpt: 'a much longer excerpt of forty or more characters here' };
  assert.equal(isBlockedFromRescore(h), false, 'a grown excerpt must unblock');
});

test('BRO-9129 class guard: every rescoreBlocked* field the stamp writes survives rebase and body adoption', () => {
  // A block field missing from these lists is dropped on rebase (the block then compares undefined to its
  // fingerprint and unblocks, so the paid scorer re-runs every drain) or kept stale when a body is adopted.
  const stamped = new Set();
  const f = {};
  stampTerminalScoringFailure(f, 'Review text too short or missing');
  for (const k of Object.keys(f)) if (k.startsWith('rescoreBlocked')) stamped.add(k);
  stampTerminalScoringFailure(f, 'hallucinated_score_repeated');
  for (const k of Object.keys(f)) if (k.startsWith('rescoreBlocked')) stamped.add(k);
  const { REFUSAL_MEMORY_FIELDS: refusal, recordHallucinationRefusal: rec } = require(path.join(REPO, 'scripts/lib/rescore-lifecycle.js'));
  const r = {}; rec(r);
  for (const k of Object.keys(r)) { assert.ok(refusal.includes(k), `${k} must be in REFUSAL_MEMORY_FIELDS`); stamped.add(k); }
  assert.ok(stamped.has('rescoreBlockedTextHash'), 'sanity: the no-usable-text stamp writes the hash');
  const files = {
    'push action rebase list': fs.readFileSync(path.join(REPO, '.github/actions/push-review-texts/action.yml'), 'utf8'),
    'breadcrumb audit list': fs.readFileSync(path.join(REPO, 'scripts/audit-same-job-breadcrumb-coverage.js'), 'utf8'),
    'stale verdict list': fs.readFileSync(path.join(REPO, 'scripts/lib/merge-review-fields.js'), 'utf8'),
  };
  for (const [name, src] of Object.entries(files)) {
    for (const k of stamped) assert.ok(src.includes(`'${k}'`), `${name} must list ${k}`);
  }
});

// BRO-9129: repeated hallucinated_score refusals used to write nothing, so a file the models
// refuse every night was re-sent to three vendors on every drain and pinned the progress watch.
const { recordHallucinationRefusal, isHallucinationRefusal, applyScoringFailureMemory, HALLUCINATION_PARK_AFTER } = require(path.join(REPO, 'scripts/lib/rescore-lifecycle.js'));
const DAY = 24 * 3600 * 1000;
const refusedFile = () => ({ needsRescore: true, rescoreFlaggedAt: '2026-12-16T06:50:24.000Z', fullText: 'x'.repeat(2534) });
const refuseN = (f, n, startMs) => { for (let i = 0; i < n; i++) recordHallucinationRefusal(f, new Date(startMs + i * DAY).toISOString()); return f; };

test('BRO-9129 class guard: the scorer refusal error is counted and wired into maybeStampBlockedRescore', () => {
  const src = fs.readFileSync(path.join(REPO, 'scripts/llm-scoring/ensemble-scorer.ts'), 'utf8');
  const m = src.match(/error: `(hallucinated_score:[^`]*)`/);
  assert.ok(m, 'ensemble-scorer.ts must still return the hallucinated_score error');
  assert.equal(isHallucinationRefusal(m[1]), true);
  assert.equal(isDeterministicTextGateFailure(m[1]), false, 'a single refusal stays retryable');
  const idx = fs.readFileSync(path.join(REPO, 'scripts/llm-scoring/index.ts'), 'utf8');
  const fn = idx.slice(idx.indexOf('function maybeStampBlockedRescore'));
  const body = fn.slice(0, fn.indexOf('\n}\n'));
  assert.match(body, /if \(applyScoringFailureMemory\(fileData, error\)\) saveReviewFile\(filePath, fileData\)/, 'failure memory must be saved');
  // Execute the decision the scorer delegates to: a refusal mutates (so it is saved).
  const f = refusedFile();
  assert.equal(applyScoringFailureMemory(f, m[1], '2026-12-16T15:46:46.000Z'), true);
  assert.equal(f.hallucinationRefusalCount, 1);
  assert.equal(applyScoringFailureMemory(f, 'ECONNRESET'), false, 'transient API errors leave no memory');
  assert.equal(applyScoringFailureMemory({ fullText: 'x' }, 'input_validation_failed:body_too_short'), true);
});

test('BRO-9129: several drain runs in one day count as one refusal', () => {
  const f = refusedFile();
  const day = Date.parse('2026-12-16T06:00:00.000Z');
  for (let h = 0; h < 18; h += 3) applyScoringFailureMemory(f, 'hallucinated_score: x', new Date(day + h * 3600e3).toISOString());
  assert.equal(f.hallucinationRefusalCount, 1);
  assert.equal(f.rescoreBlockedReason, undefined, 'same-day repeats never park');
  assert.equal(applyScoringFailureMemory(f, 'hallucinated_score: x', new Date(day + 9 * 3600e3).toISOString()), false, 'a skipped repeat is not saved');
});

test('BRO-9129: refusals below the threshold stay queued; the threshold parks the file', () => {
  const t0 = Date.now() - 3 * DAY;
  const f = refuseN(refusedFile(), HALLUCINATION_PARK_AFTER - 1, t0);
  assert.equal(isBlockedFromRescore(f), false, 'below threshold: still retried');
  refuseN(f, 1, t0 + 2 * DAY);
  assert.equal(f.rescoreBlockedReason, 'hallucinated_score_repeated');
  assert.equal(isBlockedFromRescore(f), true, 'threshold reached: parked');
  assert.equal(f.needsRescore, true, 'parked, not done');
});

test('BRO-9129: a refusal park lifts on text change, excerpt change, re-flag and expiry', () => {
  const t0 = Date.now() - 3 * DAY;
  const parked = () => refuseN(refusedFile(), HALLUCINATION_PARK_AFTER, t0);
  assert.equal(isBlockedFromRescore(parked()), true);
  const a = parked(); a.fullText = a.fullText.slice(0, -1) + 'y'; // same length, new bytes
  assert.equal(isBlockedFromRescore(a), false, 'changed text must unblock');
  const b = parked(); b.showScoreExcerpt = 'an aggregator excerpt arrived';
  assert.equal(isBlockedFromRescore(b), false, 'new excerpt must unblock');
  const c = parked(); c.rescoreFlaggedAt = new Date().toISOString();
  assert.equal(isBlockedFromRescore(c), false, 're-flag after the park must unblock');
  const d = parked(); d.rescoreBlockedAt = new Date(Date.now() - 15 * DAY).toISOString();
  assert.equal(isBlockedFromRescore(d), false, 'expired park gets a periodic retry');
});

test('BRO-9129: a different text resets the count; a success clears it; a stale park cannot outlive a re-flag', () => {
  const t0 = Date.now() - 3 * DAY;
  const f = refuseN(refusedFile(), HALLUCINATION_PARK_AFTER - 1, t0);
  f.fullText += ' more';
  recordHallucinationRefusal(f);
  assert.equal(f.hallucinationRefusalCount, 1, 'new text starts a fresh count');
  markRescoreComplete(f);
  assert.equal(f.hallucinationRefusalCount, undefined);
  assert.equal(f.hallucinationRefusalTextHash, undefined);
  // Parked, then scored, then re-flagged with unchanged text (e.g. a prompt bump): must be eligible.
  const g = refuseN(refusedFile(), HALLUCINATION_PARK_AFTER, t0);
  markRescoreComplete(g);
  g.needsRescore = true; g.rescoreFlaggedAt = new Date().toISOString();
  assert.equal(isBlockedFromRescore(g), false);
});
