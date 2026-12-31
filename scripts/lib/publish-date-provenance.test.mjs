import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isDateRecheckCandidate, needsOpeningWindowDateRecheck } = require('./publish-date-provenance.js');

const show = { openingDate: '2026-05-01' };
const early = { publishDate: '2026-03-01', url: 'https://x.test/a' };
const fine = { publishDate: '2026-05-02', url: 'https://x.test/b' };

test('live predicate selects an early unmarked date', () => {
  assert.equal(isDateRecheckCandidate(early, show), true);
  assert.equal(isDateRecheckCandidate(early, show), needsOpeningWindowDateRecheck(early, show));
});

test('stale needsDateRecheck flag alone no longer selects a file (BRO-5769)', () => {
  assert.equal(isDateRecheckCandidate({ ...fine, needsDateRecheck: true }, show), false);
});

test('flag plus pageDateCandidate stays selected', () => {
  assert.equal(isDateRecheckCandidate({ ...fine, needsDateRecheck: true, pageDateCandidate: '2026-04-01' }, show), true);
});

test('page-read and human-reviewed dates are not candidates', () => {
  assert.equal(isDateRecheckCandidate({ ...early, dateSource: 'html-jsonld' }, show), false);
  assert.equal(isDateRecheckCandidate({ ...early, humanReviewedEarlyPublish: true }, show), false);
  assert.equal(isDateRecheckCandidate(null, show), false);
});

test('BRO-5769 digest row: warns over the limit or when stale, passes when fresh and under', () => {
  const { earlyPublishDatesResults } = require('../health-check.js');
  const now = new Date().toISOString();
  assert.equal(earlyPublishDatesResults({ generatedAt: now, awaiting: 50, attempted: 2, max: 40 })[0].status, 'warn');
  assert.deepEqual(earlyPublishDatesResults({ generatedAt: now, awaiting: 5, attempted: 2, max: 40 }).map(r => r.status), ['pass']);
  assert.deepEqual(earlyPublishDatesResults({ generatedAt: '2020-01-01T00:00:00Z', awaiting: 5, max: 40 }).map(r => r.status), ['warn']);
  assert.deepEqual(earlyPublishDatesResults(null), []);
});

test('BRO-7355 digest row: a burst over the limit that is draining passes; a stuck or growing one warns', () => {
  const { earlyPublishDatesResults } = require('../health-check.js');
  const now = Date.now();
  const at = new Date(now).toISOString();
  const day = new Date(now - 864e5).toISOString();
  const base = { generatedAt: at, attempted: 2, max: 40, previousGeneratedAt: day };
  assert.deepEqual(earlyPublishDatesResults({ ...base, awaiting: 120, previousAwaiting: 160 }).map(r => r.status), ['pass']);
  assert.equal(earlyPublishDatesResults({ ...base, awaiting: 160, previousAwaiting: 160 })[0].status, 'warn');
  assert.equal(earlyPublishDatesResults({ ...base, awaiting: 170, previousAwaiting: 160 })[0].status, 'warn');
  assert.equal(earlyPublishDatesResults({ ...base, awaiting: 120 })[0].status, 'warn');
  // a stale snapshot never passes as draining
  assert.equal(earlyPublishDatesResults({ ...base, generatedAt: '2020-01-01T00:00:00Z', awaiting: 120, previousAwaiting: 160, previousGeneratedAt: '2019-12-31T00:00:00Z' })[0].status, 'warn');
});

// BRO-7355, reopened: the Dec 7 2026 case was a burst on its first day. Real snapshots [time, awaiting], limit 40.
const REPLAY = {
  dec7: [['2026-12-06T10:33:04Z', 4], ['2026-12-07T11:33:22Z', 43], ['2026-12-07T22:12:21Z', 34], ['2026-12-08T00:51:56Z', 2]],
  nov: [['2026-11-03T09:36:48Z', 106], ['2026-11-04T01:51:01Z', 92], ['2026-11-04T09:20:34Z', 99], ['2026-11-05T09:32:37Z', 100], ['2026-11-06T09:28:17Z', 99], ['2026-11-07T08:53:49Z', 101], ['2026-11-08T09:09:22Z', 109]],
};
function replay(series) {
  const { earlyPublishDatesResults } = require('../health-check.js');
  const { overLimitSince } = require('./publish-date-provenance.js');
  let prev = null;
  return series.map(([generatedAt, awaiting]) => {
    const r = { generatedAt, awaiting, attempted: 1, max: 40, ...(prev ? { previousAwaiting: prev.awaiting, previousGeneratedAt: prev.generatedAt } : {}) };
    if (awaiting > 40) r.overSince = overLimitSince(prev, generatedAt);
    prev = r;
    return earlyPublishDatesResults(r, Date.parse(generatedAt))[0].status;
  });
}
test('BRO-7355 replay: a first-day burst files nothing; a backlog the sweep is failing on still warns', () => {
  assert.deepEqual(replay(REPLAY.dec7), ['pass', 'pass', 'pass', 'pass']);
  assert.deepEqual(replay(REPLAY.nov).slice(3), ['pass', 'pass', 'warn', 'warn']); // Nov 5 is 48h minus 4 min in
});
test('BRO-7355: the over-limit clock starts once and survives a second audit the same day', () => {
  const { overLimitSince } = require('./publish-date-provenance.js');
  assert.equal(overLimitSince(null, 'N'), 'N');
  assert.equal(overLimitSince({ awaiting: 5, max: 40, generatedAt: '2026-12-01T00:00:00Z' }, 'N'), 'N');
  assert.equal(overLimitSince({ awaiting: 41, max: 40, generatedAt: '2026-12-01T00:00:00Z' }, 'N'), '2026-12-01T00:00:00Z');
  assert.equal(overLimitSince({ awaiting: 41, max: 40, generatedAt: '2026-12-02T00:00:00Z', overSince: '2026-12-01T00:00:00Z' }, 'N'), '2026-12-01T00:00:00Z');
});
