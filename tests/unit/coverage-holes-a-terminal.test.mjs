// BRO-5825 class guard: the "Data: review coverage holes" health row was cleared by hand nine times and refilled within
// days, because an A row (found, no usable text) had no automatic verdict after its 7-day grace and every lapsed
// verdict (hand or settler) put its row back until the next settler run. These pin the three fixes:
//   1. holes.terminalA: an A row's own stored record explains it (dead URL, outlet already published, no tie to the show);
//   2. coverage-hole-settlement.revoteDue + the ledger's lapse grace: a lapsed verdict is "revote-due", not a stall;
//   3. unsettledRows hands revote-due rows, and in-flight C rows the scorer will never take, to the settler.
// Real functions only (CLAUDE.md section 15). Shows come from a fixture, never the live data/shows.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const SHOW = { id: 'fixture-show-2026', title: 'The Fixture Show', category: 'broadway', status: 'open', openingDate: '2026-10-01' };
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([SHOW]));
const h = require('../../scripts/lib/coverage-holes.js');
const S = require('../../scripts/lib/coverage-hole-settlement.js');
const { sweep, unsettledRows, LEDGER, REVOTE_DUE } = require('../../scripts/audit-coverage-holes.js');

const NOW = Date.parse('2026-10-20T00:00:00Z');
const longText = `${'The staging builds slowly and the second act earns its ending. '.repeat(12)}The Fixture Show`;
const base = (over = {}) => ({ showId: SHOW.id, outletId: 'smallblog', outlet: 'Small Blog', criticName: 'Pat Critic', url: 'https://smallblog.example/2026/10/a-post/', publishDate: '2026-10-02', contentTier: 'stub', firstSeenAt: '2026-10-02T00:00:00Z', ...over });
const abandoned = (over = {}) => base({ fetchDiscoveryAbandoned: true, incompleteReason: 'url_content_mismatch', ...over });

function corpus(files, { reviews = [], failedFetches = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro5825-'));
  fs.mkdirSync(path.join(root, 'data', 'review-texts', SHOW.id), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'shows.json'), JSON.stringify({ shows: [SHOW] }));
  fs.writeFileSync(path.join(root, 'data', 'reviews.json'), JSON.stringify({ reviews }));
  if (failedFetches) fs.writeFileSync(path.join(root, 'data', 'review-texts', 'failed-fetches.json'), JSON.stringify(failedFetches));
  for (const [name, d] of Object.entries(files)) fs.writeFileSync(path.join(root, 'data', 'review-texts', SHOW.id, name), JSON.stringify(d));
  return { root, cleanup: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }) };
}

test('terminalA: each verdict needs its own stored evidence; a row with show evidence or an unseen page stays a hole', () => {
  const ctx = { evidenceKnown: true, now: NOW };
  assert.equal(h.terminalA(base({ fetchRetryAfter: '2026-10-22T00:00:00Z' }), SHOW, ctx).verdict, 'retry-scheduled');
  assert.equal(h.terminalA(base({ fetchRetryAfter: '2026-10-22T00:00:00Z', firstSeenAt: '2026-09-01T00:00:00Z' }), SHOW, ctx), null, 'a retry pushed forever is a stall after 30 days');
  assert.equal(h.terminalA(base({ fetchRetryAfter: '2026-10-19T00:00:00Z' }), SHOW, ctx), null, 'a past retry date is not in flight');
  assert.equal(h.terminalA(abandoned({ httpStatus: 404 }), SHOW, ctx).verdict, 'url-dead');
  assert.equal(h.terminalA(abandoned({ incompleteReason: 'url_dead' }), SHOW, ctx).verdict, 'url-dead');
  assert.equal(h.terminalA(abandoned(), SHOW, { ...ctx, countedOutlets: new Set(['smallblog']) }).verdict, 'outlet-counted');
  assert.equal(h.terminalA(abandoned(), SHOW, ctx).verdict, 'unverified');
  assert.equal(h.terminalA(abandoned({ incompleteReason: 'scraper_garbage' }), SHOW, ctx).verdict, 'unverified');
  assert.equal(h.terminalA(abandoned(), SHOW, { ...ctx, evidenceKnown: false }), null, 'no failed-fetches.json: the page title is unknown, never unverified');
  assert.equal(h.terminalA(abandoned({ incompleteReason: 'bot_blocked' }), SHOW, ctx), null, 'the page was never seen');
  assert.equal(h.terminalA(abandoned({ dtliExcerpt: 'An excerpt the aggregator listed under this show' }), SHOW, ctx), null, 'aggregator evidence: a real review nothing recovers');
  assert.equal(h.terminalA(abandoned({ headline: 'The Fixture Show review: a slow build' }), SHOW, ctx), null, 'a stored headline naming the show');
  assert.equal(h.terminalA(abandoned(), SHOW, { ...ctx, fetchFailure: { reviewId: 'x', htmlTitle: 'The Fixture Show at the Hayes | Small Blog' } }), null, 'the fetched page title named the show');
  assert.equal(h.terminalA(base(), SHOW, ctx), null, 'not abandoned, no retry date: the 7-day in-flight grace is the only cover');
});

test('sweep: an abandoned A row is explained by its own record, and only when failed-fetches.json was readable', () => {
  const files = {
    'dead.json': abandoned({ httpStatus: 404, url: 'https://smallblog.example/dead/' }),
    'nottied.json': abandoned({ criticName: 'Other Critic', url: 'https://smallblog.example/other/' }),
    'real.json': abandoned({ criticName: 'Real Critic', url: 'https://smallblog.example/real/', headline: 'The Fixture Show review: a slow build' }),
  };
  for (const [failedFetches, unverifiedExplained] of [[[], true], [null, false]]) {
    const c = corpus(files, { failedFetches });
    try {
      const out = sweep({ root: c.root, now: NOW });
      const by = Object.fromEntries(out.A.map((r) => [r.file.split('/')[1], r.decision || null]));
      assert.equal(by['dead.json'], 'url-dead');
      assert.equal(by['nottied.json'], unverifiedExplained ? 'unverified' : null);
      assert.equal(by['real.json'], null, 'a real review nothing recovers stays on the health row');
    } finally { c.cleanup(); }
  }
});

test('revoteDue: a settled verdict on the current content is due a re-vote for REVOTE_GRACE_HOURS after it lapses, then nothing', () => {
  const d = base({ fullText: longText });
  const stamp = (recheckAfter) => ({ ...d, [S.STAMP]: { C: { verdict: 'split', boundTo: S.binding(d), recheckAfter } } });
  const hour = 36e5;
  assert.ok(S.revoteDue(stamp(new Date(NOW - hour).toISOString()), 'C', NOW));
  assert.equal(S.revoteDue(stamp(new Date(NOW - (S.REVOTE_GRACE_HOURS + 1) * hour).toISOString()), 'C', NOW), null);
  assert.equal(S.revoteDue(stamp(new Date(NOW + hour).toISOString()), 'C', NOW), null, 'still live: liveSettlement covers it');
  const moved = { ...stamp(new Date(NOW - hour).toISOString()), fullText: `${longText} new copy` };
  assert.equal(S.revoteDue(moved, 'C', NOW), null, 'a verdict on other content is not carried over');
});

test('lapsed decisions: a hand decision on a settler class is revote-due inside the grace (and handed to the settler), unexplained after', () => {
  const cv = { articleType: 'review', articleTypeConfidence: 'high', verifiedAt: '2026-09-30T00:00:00Z' };
  const b = (critic, url) => base({ rejectionReason: 'not_a_review', contentVerification: cv, criticName: critic, url, fullText: longText, contentTier: 'complete' });
  const c = corpus({ 'b1.json': b('B1', 'https://smallblog.example/b1'), 'b2.json': b('B2', 'https://smallblog.example/b2') });
  const dec = (file, recheckAfter) => ({ class: 'B', file: `${SHOW.id}/${file}`, verdict: 'roundup', reason: 'multi-show page', recheckAfter });
  fs.mkdirSync(path.join(c.root, 'data', 'audit'), { recursive: true });
  fs.writeFileSync(path.join(c.root, LEDGER), JSON.stringify({ decisions: [
    dec('b1.json', new Date(NOW - 36e5).toISOString()),
    dec('b2.json', new Date(NOW - 3 * 864e5).toISOString()),
  ] }));
  try {
    const out = sweep({ root: c.root, now: NOW });
    const by = Object.fromEntries(out.B.map((r) => [r.file.split('/')[1], r.decision || null]));
    assert.equal(by['b1.json'], REVOTE_DUE);
    assert.equal(by['b2.json'], null, 'past the grace: a real stall');
    assert.deepEqual(unsettledRows(out, SHOW.id).map((r) => r.file.split('/')[1]).sort(), ['b1.json', 'b2.json'], 'both go to the settler');
    assert.deepEqual(out.staleDecisions, [], 'a row inside its grace is not stale');
  } finally { c.cleanup(); }
});

test('unsettledRows: an in-flight C row the scorer will never take goes to the settler; a queued one waits for the scorer', () => {
  const row = (file, scorer, decision) => ({ show: SHOW.id, file: `${SHOW.id}/${file}`, scorer, hasText: true, ...(decision ? { decision } : {}) });
  const out = { B: [], F: [], G: [], C: [row('gate.json', 'terminal_text_gate_block', 'in-flight'), row('q.json', 'queued', 'in-flight'), row('done.json', 'no_scorable_text', 'non-review'), row('new.json', 'no_scorable_text')] };
  assert.deepEqual(unsettledRows(out, SHOW.id).map((r) => r.file.split('/')[1]).sort(), ['gate.json', 'new.json']);
});
