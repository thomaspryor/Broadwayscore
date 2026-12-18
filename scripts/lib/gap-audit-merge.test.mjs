// Coverage Verdict S0 / task #893 — per-show merge for show-review-gap.json.
//
// The regression under test: a `--show=X` run used to overwrite the whole file
// from its single result, wiping every other show's audited state. That is what
// made newsletter-preflight report "review-completeness unverified" for every
// featured show the moment anyone ran the audit for one show.
//
// Run: node --test scripts/lib/gap-audit-merge.test.mjs
import { test } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { mergeGapAudit, countsFor, gapStateFor, stateMap, censusVerdictFor, riskStateMap, isRiskyGapChange, confirmQuarantinedStates, partitionAuditedResults } = require('./gap-audit-merge.js');

const result = (showId, over = {}) => ({
  showId,
  title: showId,
  aggregatorArticles: ['https://www.broadwayworld.com/article/Review-Roundup-X'],
  aggregatorListedUrls: [],
  missing: [],
  flaggedMisses: [],
  citedNoUrl: [],
  recoveryResults: [],
  ...over,
});
const runOf = (results, generatedAt = '2026-08-02T12:00:00.000Z') => ({ generatedAt, windowDays: 21, targets: results.length, results });

test('#893 repro: a single-show run no longer wipes the other shows', () => {
  const prev = mergeGapAudit(null, runOf(
    ['a-show', 'b-show', 'c-show'].map(id => result(id)),
    '2026-08-01T00:00:00.000Z'
  ));
  assert.strictEqual(prev.results.length, 3);

  // now the send-day `--show=b-show` run
  const after = mergeGapAudit(prev, runOf([result('b-show', { missing: [{ host: 'outlet-x.com', url: 'https://outlet-x.com/r' }] })]));
  assert.deepStrictEqual(after.results.map(r => r.showId), ['a-show', 'b-show', 'c-show']);
  assert.strictEqual(after.auditedThisRun, 1);
  assert.strictEqual(after.carriedForward, 2);
  // this run's entry wins for b-show
  assert.strictEqual(after.results.find(r => r.showId === 'b-show').missing.length, 1);
  // and the carried-forward entries keep their ORIGINAL stamp, not this run's
  assert.strictEqual(after.results.find(r => r.showId === 'a-show').computedAt, '2026-08-01T00:00:00.000Z');
  assert.strictEqual(after.results.find(r => r.showId === 'b-show').computedAt, '2026-08-02T12:00:00.000Z');
});

test('counts describe the merged file, not just the run', () => {
  const prev = mergeGapAudit(null, runOf([
    result('a-show', { missing: [{ host: 'outlet-x.com', url: 'https://outlet-x.com/1' }] }),
    result('b-show'),
  ], '2026-08-01T00:00:00.000Z'));
  assert.strictEqual(prev.counts.withGap, 1);
  assert.strictEqual(prev.counts.missingCurrentRun, 1);

  const after = mergeGapAudit(prev, runOf([result('b-show', { citedNoUrl: [{ outletId: 'times-uk' }] })]));
  assert.strictEqual(after.counts.withGap, 2, 'a-show carries its gap forward into the file counts');
  assert.strictEqual(after.counts.missingCurrentRun, 1);
  assert.strictEqual(after.counts.totalCitedNoUrl, 1);
});

test('a re-audit that CLEARS a gap replaces the stale entry (no zombie gaps)', () => {
  const prev = mergeGapAudit(null, runOf([result('a-show', { missing: [{ host: 'outlet-x.com', url: 'https://outlet-x.com/1' }] })], '2026-08-01T00:00:00.000Z'));
  assert.strictEqual(prev.counts.withGap, 1);
  const after = mergeGapAudit(prev, runOf([result('a-show')]));
  assert.strictEqual(after.results.length, 1);
  assert.strictEqual(after.counts.withGap, 0);
  assert.strictEqual(after.counts.missingCurrentRun, 0);
});

test('carried-forward entries age out; this run’s entries never do', () => {
  const prev = mergeGapAudit(null, runOf([result('old-show'), result('fresh-show')], '2026-01-01T00:00:00.000Z'));
  const after = mergeGapAudit(prev, runOf([result('fresh-show')]), { retentionDays: 45 });
  assert.deepStrictEqual(after.results.map(r => r.showId), ['fresh-show'], 'old-show is >45d stale and pruned');
  assert.strictEqual(after.prunedStale, 1);

  // same inputs, generous retention → nothing pruned
  const kept = mergeGapAudit(prev, runOf([result('fresh-show')]), { retentionDays: 3650 });
  assert.deepStrictEqual(kept.results.map(r => r.showId), ['fresh-show', 'old-show']);
  assert.strictEqual(kept.prunedStale, 0);
});

test('BRO-3002: protectedIds exempt a quarantined show from the retention-age drop (Codex adversarial review finding)', () => {
  const prev = mergeGapAudit(null, runOf([result('old-quarantined-show'), result('old-show')], '2026-01-01T00:00:00.000Z'));
  // Without protection, a show this old and not re-audited gets pruned...
  const unprotected = mergeGapAudit(prev, runOf([result('fresh-show')]), { retentionDays: 45 });
  assert.deepStrictEqual(unprotected.results.map(r => r.showId).sort(), ['fresh-show']);
  // ...but with protectedIds, the same stale show survives the exact same cutoff.
  const protectedRun = mergeGapAudit(prev, runOf([result('fresh-show')]), {
    retentionDays: 45,
    protectedIds: new Set(['old-quarantined-show']),
  });
  assert.deepStrictEqual(protectedRun.results.map(r => r.showId).sort(), ['fresh-show', 'old-quarantined-show']);
  assert.strictEqual(protectedRun.prunedStale, 1, 'the UNprotected old-show still ages out normally');
});

test('a pre-#893 file (no per-result computedAt) is adopted, not discarded', () => {
  const legacy = { generatedAt: '2026-08-01T00:00:00.000Z', windowDays: 21, targets: 2, results: [result('a-show'), result('b-show')] };
  const after = mergeGapAudit(legacy, runOf([result('b-show')]));
  assert.strictEqual(after.results.length, 2);
  // a-show inherits the legacy file's generatedAt so it ages out normally
  assert.strictEqual(after.results.find(r => r.showId === 'a-show').computedAt, '2026-08-01T00:00:00.000Z');
});

test('a missing / unreadable previous file just means "nothing to carry"', () => {
  for (const prev of [null, undefined, {}, { results: null }, 'garbage']) {
    const after = mergeGapAudit(prev, runOf([result('a-show')]));
    assert.strictEqual(after.results.length, 1);
    assert.strictEqual(after.carriedForward, 0);
  }
});

test('duplicate showIds collapse to one row (ship-check: append list inflated counts)', () => {
  // Two rows for the same show — from the run, and across a merge — must never
  // both survive: an append list would add another copy on every subsequent
  // merge and quietly double the gap counts.
  const dup = mergeGapAudit(null, runOf([
    result('a-show'),
    result('a-show', { missing: [{ host: 'outlet-x.com', url: 'https://outlet-x.com/1' }] }),
  ]));
  assert.strictEqual(dup.results.length, 1);
  assert.strictEqual(dup.results[0].missing.length, 1, 'last row for a showId wins');
  assert.strictEqual(dup.counts.missingCurrentRun, 1);

  // and a prior file that already contains duplicates gets de-duplicated too
  const dirtyPrev = { generatedAt: '2026-08-01T00:00:00.000Z', results: [result('b-show'), result('b-show')] };
  const cleaned = mergeGapAudit(dirtyPrev, runOf([result('a-show')]));
  assert.deepStrictEqual(cleaned.results.map(r => r.showId), ['a-show', 'b-show']);
  assert.strictEqual(cleaned.carriedForward, 1);
});

test('an entry with an unparseable computedAt is kept, not silently pruned', () => {
  const prev = { generatedAt: '2026-08-01T00:00:00.000Z', results: [{ ...result('weird-show'), computedAt: 'not-a-date' }] };
  const after = mergeGapAudit(prev, runOf([result('a-show')]), { retentionDays: 1 });
  assert.deepStrictEqual(after.results.map(r => r.showId).sort(), ['a-show', 'weird-show']);
  assert.strictEqual(after.prunedStale, 0);
});

test('gapStateFor: empty census is never "complete" (task #906: now reuses censusVerdict)', () => {
  // An aggregator article was seen but it extracted ZERO review URLs — the
  // vacuous-truth trap review-census.js's own docstring warns about. This is
  // the ONE deliberate behavior change from the pre-#906 hand-rolled version
  // (which read this as "complete"): finding no URLs is ignorance, not proof.
  assert.strictEqual(gapStateFor(result('a')), 'no-census-yet');
  // at least one real, covered URL and zero gaps == genuinely complete
  assert.strictEqual(gapStateFor(result('a', { aggregatorListedUrls: ['https://outlet-x.com/review'] })), 'complete');
  assert.strictEqual(gapStateFor(result('a', { missing: [{ host: 'outlet-x.com', url: 'https://outlet-x.com/1' }] })), 'incomplete');
  assert.strictEqual(gapStateFor(result('a', { flaggedMisses: [{ host: 'y.com', url: 'https://y.com/1' }] })), 'incomplete');
  assert.strictEqual(gapStateFor(result('a', { citedNoUrl: [{ outletId: 'o' }] })), 'incomplete');
  // no aggregator reference at all == ignorance, not proof of coverage
  assert.strictEqual(gapStateFor(result('a', { aggregatorArticles: [], aggregatorListedUrls: [] })), 'no-census-yet');
  assert.strictEqual(gapStateFor(null), 'no-census-yet');
});

test('stateMap keys by showId and skips junk rows', () => {
  const m = stateMap([
    result('a-show', { aggregatorListedUrls: ['https://outlet-x.com/review'] }),
    result('b-show', { missing: [{ host: 'x', url: 'https://outlet-x.com/1' }] }),
    null,
    { title: 'no id' },
  ]);
  assert.deepStrictEqual(m, { 'a-show': 'complete', 'b-show': 'incomplete' });
});

// BRO-513: review-gap's blast-radius guard needs to tell "the census found a
// genuine NEW gap" apart from "we lost coverage we used to have" even though
// both are the SAME complete -> incomplete verdict transition. riskStateMap +
// isRiskyGapChange are the real functions the guard call site uses (not
// hand-rolled test doubles), exercised against realistic result() shapes.
test('riskStateMap/isRiskyGapChange: a NEW aggregator-listed gap is not risky', () => {
  const prev = result('a-show', { aggregatorListedUrls: ['https://outlet-x.com/review-a'] });
  // Same covered URL still present, PLUS a brand-new URL the census just found
  // that we don't have yet — candidateCount grows, liveCount is unaffected.
  const next = result('a-show', {
    aggregatorListedUrls: ['https://outlet-x.com/review-a'],
    missing: [{ host: 'y.com', url: 'https://y.com/review-b' }],
  });
  const prevMap = riskStateMap([prev]);
  const nextMap = riskStateMap([next]);
  assert.strictEqual(prevMap['a-show'], 'complete:1:1');
  assert.strictEqual(nextMap['a-show'], 'incomplete:1:2');
  assert.strictEqual(isRiskyGapChange(prevMap['a-show'], nextMap['a-show']), false);
});

test('riskStateMap/isRiskyGapChange: the SAME URL flipping from covered to missing IS risky (broken checkout)', () => {
  // Simulates a broken/partial review-texts checkout: the exact same
  // aggregator-listed URL that used to resolve as covered now shows up in
  // `missing` (loadDirFiles() returned [] this run) — liveCount drops even
  // though the verdict transition (complete -> incomplete) looks identical
  // to the benign new-gap case above.
  const prev = result('a-show', { aggregatorListedUrls: ['https://outlet-x.com/review-a'] });
  const next = result('a-show', {
    aggregatorListedUrls: ['https://outlet-x.com/review-a'],
    missing: [{ host: 'outlet-x.com', url: 'https://outlet-x.com/review-a' }],
  });
  const prevMap = riskStateMap([prev]);
  const nextMap = riskStateMap([next]);
  assert.strictEqual(prevMap['a-show'], 'complete:1:1');
  assert.strictEqual(nextMap['a-show'], 'incomplete:0:1');
  assert.strictEqual(isRiskyGapChange(prevMap['a-show'], nextMap['a-show']), true);
});

test('countsFor tolerates missing arrays on legacy rows', () => {
  const c = countsFor([{ showId: 'x' }, { showId: 'y', missing: [{ host: 'h' }], flaggedMisses: [{ recoverable: true }] }]);
  assert.strictEqual(c.withGap, 1);
  assert.strictEqual(c.missingCurrentRun, 1);
  assert.strictEqual(c.totalRecoverable, 1);
  assert.strictEqual(c.totalRecovered, 0);
});

// BRO-3928: a prior-production citation (m.priorRun, stamped by the audit's
// production-identity checks) is permanently ingest-blocked and must never
// inflate the headline "missing" count — that's what made every revival with
// a well-cited earlier run (Cats, Kimberly Akimbo, Golden Boy) read as
// catastrophically incomplete.
test('countsFor: prior-production citations are excluded from withGap/missingCurrentRun and reported separately', () => {
  const c = countsFor([
    result('revival-show', {
      missing: [
        { host: 'a.com', url: 'https://a.com/1', priorRun: true },
        { host: 'b.com', url: 'https://b.com/1', priorRun: true },
      ],
    }),
  ]);
  assert.strictEqual(c.withGap, 0, 'a show whose ONLY citations are prior-production is not a gap');
  assert.strictEqual(c.missingCurrentRun, 0);
  assert.strictEqual(c.priorProductionCitations, 2);
});

test('countsFor: a show with BOTH a genuine current-run gap and prior-production citations reports both, separately', () => {
  const c = countsFor([
    result('mixed-show', {
      missing: [
        { host: 'a.com', url: 'https://a.com/1', priorRun: true },
        { host: 'c.com', url: 'https://c.com/1' },
      ],
      citedNoUrl: [{ outletId: 'o1', priorRun: true }],
      flaggedMisses: [{ host: 'd.com', url: 'https://d.com/1', priorRun: true }],
    }),
  ]);
  assert.strictEqual(c.withGap, 1, 'the one current-run missing URL still counts as a gap');
  assert.strictEqual(c.missingCurrentRun, 1);
  assert.strictEqual(c.totalCitedNoUrl, 0);
  assert.strictEqual(c.totalFlaggedMisses, 0);
  assert.strictEqual(c.priorProductionCitations, 3);
});

// #906 follow-up: candidates are URL-level, not host-level. Two reviewed URLs
// from the SAME outlet each owe a state — deduping by host left the sibling URL
// stateless, which report-stateless-candidates.js caught on real data
// (tao-of-glass: timeout.com + londontheatre.co.uk; les-miserables-arena).
test('censusVerdictFor: sibling URLs from one outlet each get their own candidate', () => {
  const v = censusVerdictFor(result('a', {
    aggregatorListedUrls: ['https://timeout.com/a', 'https://timeout.com/b', 'https://other.com/c'],
  }), { now: '2026-08-03T00:00:00.000Z' });
  assert.strictEqual(v.candidates.length, 3);
  assert.deepStrictEqual(v.candidates.map((c) => c.url).sort(),
    ['https://other.com/c', 'https://timeout.com/a', 'https://timeout.com/b']);
  assert.ok(v.candidates.every((c) => c.state === 'live'));
  // The PUBLIC pair stays OUTLET-level (2 outlets, not 3 URLs): the audit
  // resolves coverage per host, so publishing "3 of 3 reviews live" off one
  // review file per host would claim more than we can vouch for.
  assert.strictEqual(v.liveCount, 2);
  assert.strictEqual(v.candidateCount, 2);
  // and the verdict itself is unchanged by the extra sibling
  assert.strictEqual(v.verdict, 'complete');
});

test('censusVerdictFor: an identical repeated URL still collapses to one candidate', () => {
  const v = censusVerdictFor(result('a', {
    aggregatorListedUrls: ['https://timeout.com/a', 'https://timeout.com/a'],
  }), { now: '2026-08-03T00:00:00.000Z' });
  assert.strictEqual(v.candidates.length, 1);
  assert.strictEqual(v.candidateCount, 1);
});

test('censusVerdictFor: liveCount excludes non-live candidates', () => {
  const v = censusVerdictFor(result('a', {
    aggregatorListedUrls: ['https://ok.com/1'],
    missing: [{ host: 'gone.com', url: 'https://gone.com/2' }],
  }), { now: '2026-08-03T00:00:00.000Z' });
  assert.strictEqual(v.candidateCount, 2);
  assert.strictEqual(v.liveCount, 1);
  assert.strictEqual(v.verdict, 'incomplete');
});

test('partitionAuditedResults: splits by showId membership in riskyIds, order preserved within each bucket', () => {
  const results = [result('a'), result('b'), result('c'), result('d')];
  const { safe, risky } = partitionAuditedResults(results, ['b', 'd']);
  assert.deepStrictEqual(safe.map(r => r.showId), ['a', 'c']);
  assert.deepStrictEqual(risky.map(r => r.showId), ['b', 'd']);
});

test('partitionAuditedResults: empty riskyIds puts everything in safe (BRO-3002 full-write path)', () => {
  const results = [result('a'), result('b')];
  const { safe, risky } = partitionAuditedResults(results, []);
  assert.deepStrictEqual(safe.map(r => r.showId), ['a', 'b']);
  assert.deepStrictEqual(risky, []);
});

test('partitionAuditedResults: every id risky puts everything in risky (degrades to full-block)', () => {
  const results = [result('a'), result('b')];
  const { safe, risky } = partitionAuditedResults(results, ['a', 'b']);
  assert.deepStrictEqual(safe, []);
  assert.deepStrictEqual(risky.map(r => r.showId), ['a', 'b']);
});

test('partitionAuditedResults: tolerates junk rows and a missing/undefined riskyIds arg', () => {
  const results = [result('a'), null, { title: 'no id' }];
  const { safe, risky } = partitionAuditedResults(results, undefined);
  assert.strictEqual(safe.length, 3);
  assert.strictEqual(safe[0].showId, 'a');
  assert.deepStrictEqual(risky, []);
});

test('BRO-3002: quarantining the risky subset then re-merging only the safe results carries the risky ones forward unchanged (no data loss, no full block)', () => {
  const prev = {
    generatedAt: '2026-09-05T00:00:00Z',
    results: [
      result('safe-1', { aggregatorListedUrls: ['https://a.com/1'] }),
      result('risky-1', { aggregatorListedUrls: ['https://a.com/2'] }),
    ],
  };
  const run = {
    generatedAt: '2026-09-07T00:00:00Z',
    results: [
      result('safe-1', { aggregatorListedUrls: ['https://a.com/1', 'https://a.com/1b'] }), // genuinely grew — safe
      result('risky-1', { flaggedMisses: [{ url: 'https://a.com/2', dirFlags: [] }] }),      // lost live coverage — risky
    ],
  };
  const { safe } = partitionAuditedResults(run.results, ['risky-1']);
  const quarantined = mergeGapAudit(prev, { ...run, results: safe });
  const bySid = Object.fromEntries(quarantined.results.map(r => [r.showId, r]));
  // safe-1 advanced to this run's fresher data.
  assert.strictEqual(bySid['safe-1'].aggregatorListedUrls.length, 2);
  assert.strictEqual(bySid['safe-1'].computedAt, run.generatedAt);
  // risky-1 was NOT clobbered by this run's risky result — it kept the prior
  // entry (still present, still comparable next run) rather than being lost.
  assert.strictEqual(bySid['risky-1'].aggregatorListedUrls.length, 1);
  assert.strictEqual(bySid['risky-1'].computedAt, prev.generatedAt);
});

test('censusVerdictFor: public counts are outlet-level even as candidates stay URL-level', () => {
  const v = censusVerdictFor(result('a', {
    aggregatorListedUrls: ['https://timeout.com/listing', 'https://timeout.com/review'],
    missing: [{ host: 'gone.com', url: 'https://gone.com/1' }, { host: 'gone.com', url: 'https://gone.com/2' }],
  }), { now: '2026-08-03T00:00:00.000Z' });
  assert.strictEqual(v.candidates.length, 4);   // private detail: one row per URL
  assert.strictEqual(v.candidateCount, 2);      // public: timeout.com + gone.com
  assert.strictEqual(v.liveCount, 1);           // public: only timeout.com is covered
  assert.ok(v.liveCount <= v.candidateCount);
});

// BRO-4185: quarantined shows that reproduce their quarantined state are a
// rule change, not a broken input — accept; everything else keeps holding.
test('confirmQuarantinedStates: a reproduced candidate-count drop is accepted as baseline', () => {
  const prev = { 'dear-england': 'complete:4:9' };
  const next = { 'dear-england': 'complete:4:1' };
  const prevResults = [{ showId: 'dear-england', quarantine: { nextState: 'complete:4:1', since: '2026-09-26T17:22:00Z' } }];
  const { prevStates, confirmed } = confirmQuarantinedStates(prev, next, prevResults);
  assert.deepStrictEqual(confirmed, ['dear-england']);
  assert.strictEqual(isRiskyGapChange(prevStates['dear-england'], next['dear-england']), false);
});

test('confirmQuarantinedStates: a different state than the quarantined one keeps holding', () => {
  const prevResults = [{ showId: 'a', quarantine: { nextState: 'complete:4:1' } }];
  const { confirmed } = confirmQuarantinedStates({ a: 'complete:4:9' }, { a: 'complete:4:3' }, prevResults);
  assert.deepStrictEqual(confirmed, []);
});

test('confirmQuarantinedStates: a liveCount drop is never auto-accepted, even if reproduced', () => {
  const prevResults = [{ showId: 'a', quarantine: { nextState: 'incomplete:0:9' } }];
  const { confirmed } = confirmQuarantinedStates({ a: 'complete:6:9' }, { a: 'incomplete:0:9' }, prevResults);
  assert.deepStrictEqual(confirmed, []);
});

test('confirmQuarantinedStates: shows never quarantined are untouched', () => {
  const { prevStates, confirmed } = confirmQuarantinedStates({ a: 'complete:4:9' }, { a: 'complete:4:1' }, [{ showId: 'a' }]);
  assert.deepStrictEqual(confirmed, []);
  assert.strictEqual(prevStates.a, 'complete:4:9');
});

// BRO-9561: holds settle without a person once a second run agrees.
// Real Dec 18 2026 states that sat quarantined and escalated to an owner card.
const NOW = '2026-12-18T23:00:00Z';
const heldAt = (nextState, hoursAgo) => [{ showId: 'x', quarantine: { nextState, since: NOW, heldSince: new Date(Date.parse(NOW) - hoursAgo * 3600000).toISOString() } }];
// Five never-held shows audited in the same run; healthy unless told otherwise.
const batch = (prevX, nextX, fresh = 'complete:5:5') => {
  const prev = { x: prevX }; const next = { x: nextX };
  for (let i = 0; i < 5; i++) { prev[`f${i}`] = 'complete:5:5'; next[`f${i}`] = fresh; }
  return [prev, next];
};

test('confirmQuarantinedStates: a one-review live drop agreed by a second run settles (Cinderella 25:31 -> 24:28 -> 24:29)', () => {
  const { confirmed, settled } = confirmQuarantinedStates(...batch('incomplete:25:31', 'incomplete:24:29'), heldAt('incomplete:24:28', 7), { now: NOW });
  assert.deepStrictEqual(confirmed, ['x']);
  assert.match(settled[0].why, /25 -> 24/);
});

test('confirmQuarantinedStates: candidate churn agreed by a second run settles (0:4 -> 0:3 -> 0:2)', () => {
  const { confirmed } = confirmQuarantinedStates(...batch('incomplete:0:4', 'incomplete:0:2'), heldAt('incomplete:0:3', 7), { now: NOW });
  assert.deepStrictEqual(confirmed, ['x']);
});

test('confirmQuarantinedStates: a fresh hold (under 6h) keeps holding', () => {
  const { confirmed } = confirmQuarantinedStates(...batch('incomplete:25:31', 'incomplete:24:29'), heldAt('incomplete:24:28', 2), { now: NOW });
  assert.deepStrictEqual(confirmed, []);
});

test('confirmQuarantinedStates: a large live drop never settles, however long held', () => {
  const { confirmed } = confirmQuarantinedStates(...batch('incomplete:25:31', 'incomplete:15:31'), heldAt('incomplete:15:31', 72), { now: NOW });
  assert.deepStrictEqual(confirmed, []);
});

test('confirmQuarantinedStates: live drop where the second run disagrees on the live count keeps holding', () => {
  const { confirmed } = confirmQuarantinedStates(...batch('incomplete:25:31', 'incomplete:24:29'), heldAt('incomplete:23:28', 72), { now: NOW });
  assert.deepStrictEqual(confirmed, []);
});

test('confirmQuarantinedStates: a census that vanished to zero keeps holding (3:4 -> 0:0 twice is not a settle)', () => {
  const { confirmed } = confirmQuarantinedStates(...batch('incomplete:3:4', 'no-census-yet:0:0'), heldAt('no-census-yet:0:1', 72), { now: NOW });
  assert.deepStrictEqual(confirmed, []);
});

test('confirmQuarantinedStates: a hold with no heldSince falls back to since', () => {
  const prevResults = [{ showId: 'x', quarantine: { nextState: 'incomplete:0:3', since: '2026-12-18T10:00:00Z' } }];
  const { confirmed } = confirmQuarantinedStates(...batch('incomplete:0:4', 'incomplete:0:2'), prevResults, { now: NOW });
  assert.deepStrictEqual(confirmed, ['x']);
});

test('confirmQuarantinedStates: candidates collapsing to zero against the baseline never settle (10:20 held at 10:0)', () => {
  const { confirmed } = confirmQuarantinedStates(...batch('incomplete:10:20', 'incomplete:10:1'), heldAt('incomplete:10:0', 72), { now: NOW });
  assert.deepStrictEqual(confirmed, []);
});

test('confirmQuarantinedStates: candidates halving against the baseline never settle (10:20 held at 10:8)', () => {
  const { confirmed } = confirmQuarantinedStates(...batch('incomplete:10:20', 'incomplete:10:9'), heldAt('incomplete:10:8', 72), { now: NOW });
  assert.deepStrictEqual(confirmed, []);
});

test('confirmQuarantinedStates: a persistent outage that also hits never-held shows settles nothing', () => {
  const { confirmed, settleBatch } = confirmQuarantinedStates(...batch('incomplete:25:31', 'incomplete:24:29', 'complete:0:5'), heldAt('incomplete:24:28', 72), { now: NOW });
  assert.deepStrictEqual(confirmed, []);
  assert.strictEqual(settleBatch.ok, false);
});

test('confirmQuarantinedStates: too few never-held shows to judge the batch settles nothing', () => {
  const { confirmed } = confirmQuarantinedStates({ x: 'incomplete:25:31' }, { x: 'incomplete:24:29' }, heldAt('incomplete:24:28', 72), { now: NOW });
  assert.deepStrictEqual(confirmed, []);
});

test('confirmQuarantinedStates: an old-schema baseline never settles', () => {
  const { confirmed } = confirmQuarantinedStates(...batch('incomplete:25:31:prior-schema', 'incomplete:25:30'), heldAt('incomplete:25:29', 72), { now: NOW });
  assert.deepStrictEqual(confirmed, []);
});

test('confirmQuarantinedStates: at most 10 held shows settle in one run', () => {
  const prev = {}; const next = {}; const rows = [];
  for (let i = 0; i < 15; i++) {
    prev[`h${i}`] = 'incomplete:0:4'; next[`h${i}`] = 'incomplete:0:2';
    rows.push({ showId: `h${i}`, quarantine: { nextState: 'incomplete:0:3', heldSince: '2026-12-17T00:00:00Z' } });
  }
  for (let i = 0; i < 300; i++) { prev[`f${i}`] = 'complete:5:5'; next[`f${i}`] = 'complete:5:5'; }
  const { settled } = confirmQuarantinedStates(prev, next, rows, { now: NOW });
  assert.strictEqual(settled.length, 10);
});

// BRO-5516: the blast-radius alert was open-only; a passing run must close it.
test('blastRadiusClearedKeys: only a real, non-refused run clears the alert key', () => {
  const { blastRadiusClearedKeys, BLAST_RADIUS_ALERT_KEY } = require('./gap-audit-merge.js');
  assert.deepStrictEqual(blastRadiusClearedKeys({ ok: true }), [BLAST_RADIUS_ALERT_KEY]);
  assert.deepStrictEqual(blastRadiusClearedKeys({ ok: false }), []);
  assert.deepStrictEqual(blastRadiusClearedKeys({ ok: true }, { dryRun: true }), []);
  assert.deepStrictEqual(blastRadiusClearedKeys(undefined), []);
});

test('blastRadiusClearedKeys + resolveQuietConditions: resolves only after the quiet gap', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bra-'));
  const lp = path.join(dir, 'ledger.json');
  const now = Date.now();
  const mk = (hAgo) => ({ version: 1, conditions: { 'review-gap:blast-radius-refused': { status: 'open', lastSeen: new Date(now - hAgo * 3600000).toISOString() } } });
  process.env.ALERT_LEDGER_PATH = lp;
  const { resolveQuietConditions } = require('./owner-alert-router.js');
  const { blastRadiusClearedKeys, BLAST_RADIUS_ALERT_KEY } = require('./gap-audit-merge.js');
  fs.writeFileSync(lp, JSON.stringify(mk(25)));
  assert.deepStrictEqual(resolveQuietConditions(blastRadiusClearedKeys({ ok: true }), { nowMs: now }), []);
  fs.writeFileSync(lp, JSON.stringify(mk(100)));
  assert.deepStrictEqual(resolveQuietConditions(blastRadiusClearedKeys({ ok: true }), { nowMs: now }), [BLAST_RADIUS_ALERT_KEY]);
  assert.strictEqual(JSON.parse(fs.readFileSync(lp, 'utf8')).conditions[BLAST_RADIUS_ALERT_KEY].status, 'resolved');
});

// BRO-7568: a refused run's discarded states must survive in its log/alert.
test('formatBlastStateDiff prints prev -> next for each flagged show (object or Map)', () => {
  const { formatBlastStateDiff } = require('./gap-audit-merge.js');
  const prev = { a: 'incomplete:0:4', b: 'incomplete:1:2' };
  const next = new Map([['a', 'incomplete:0:0'], ['b', 'complete:1:1']]);
  assert.equal(formatBlastStateDiff(['a', 'b'], prev, next), 'a: incomplete:0:4 -> incomplete:0:0; b: incomplete:1:2 -> complete:1:1');
  assert.equal(formatBlastStateDiff(['z'], prev, {}), 'z: ? -> ?');
  assert.equal(formatBlastStateDiff([], prev, next), '');
});

test('confirmQuarantinedStates: a census that lost more than half keeps holding (10:20 -> 10:9 -> 10:8)', () => {
  const { confirmed } = confirmQuarantinedStates(...batch('incomplete:10:20', 'incomplete:10:8'), heldAt('incomplete:10:9', 7), { now: NOW });
  assert.deepStrictEqual(confirmed, []);
});

test('confirmQuarantinedStates: a hold taken on a zero census is no witness (10:20 -> 10:0 -> 10:18)', () => {
  const { confirmed } = confirmQuarantinedStates(...batch('incomplete:10:20', 'incomplete:10:18'), heldAt('incomplete:10:0', 7), { now: NOW });
  assert.deepStrictEqual(confirmed, []);
});

test('confirmQuarantinedStates: a held show back at its baseline uses no settle slot (24:28 -> 25:31)', () => {
  const { settled } = confirmQuarantinedStates(...batch('incomplete:25:31', 'incomplete:25:31'), heldAt('incomplete:24:28', 7), { now: NOW });
  assert.deepStrictEqual(settled, []);
});
