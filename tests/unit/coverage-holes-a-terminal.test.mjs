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

const FF = { reviewId: 'x', url: 'https://smallblog.example/2026/10/a-post/', htmlTitle: 'Some Other Page | Small Blog' }; // the file's own failed-fetch entry
test('terminalA: each verdict needs its own stored evidence; a row with show evidence or an unseen page stays a hole', () => {
  const ctx = { fetchFailure: FF, now: NOW };
  const fresh = { textRetryAttemptedAt: '2026-10-15T00:00:00Z' };
  assert.equal(h.terminalA(base({ fetchRetryAfter: '2026-10-22T00:00:00Z' }), SHOW, ctx).verdict, 'retry-scheduled');
  assert.equal(h.terminalA(base({ fetchRetryAfter: '2026-10-22T00:00:00Z', firstSeenAt: '2026-09-01T00:00:00Z' }), SHOW, ctx), null, 'a retry pushed forever is a stall after 30 days');
  assert.equal(h.terminalA(base({ fetchRetryAfter: '2026-10-19T00:00:00Z' }), SHOW, ctx), null, 'a past retry date is not in flight');
  assert.equal(h.terminalA(abandoned({ httpStatus: 404, ...fresh }), SHOW, ctx).verdict, 'url-dead');
  assert.equal(h.terminalA(abandoned({ incompleteReason: 'url_dead', ...fresh }), SHOW, ctx).verdict, 'url-dead');
  const v = h.terminalA(abandoned(fresh), SHOW, ctx);
  assert.equal(v.verdict, 'unverified');
  assert.equal(v.recheckAfter, '2026-11-14T00:00:00.000Z', 'bounded: 30 days after the last fetch activity');
  // (3) the bound: 30+ days since any fetch activity rechecks
  assert.equal(h.terminalA(abandoned({ httpStatus: 404, firstSeenAt: '2026-09-01T00:00:00Z' }), SHOW, ctx), null, 'an old url-dead verdict rechecks');
  assert.equal(h.terminalA(abandoned({ firstSeenAt: '2026-09-01T00:00:00Z' }), SHOW, ctx), null, 'an old unverified verdict rechecks');
  // (2) unverified needs a page that was checked AND the file's own failed-fetch entry, and no page title naming the show
  assert.equal(h.terminalA(abandoned({ incompleteReason: 'scraper_garbage', ...fresh }), SHOW, { ...ctx, bucket: 'scraper_garbage' }), null, 'garbage HTML proves nothing');
  assert.equal(h.terminalA(abandoned(fresh), SHOW, { now: NOW }), null, 'no failed-fetch entry for the file: never unverified');
  assert.equal(h.terminalA(abandoned(fresh), SHOW, { now: NOW, fetchFailure: { ...FF, htmlTitle: 'The Fixture Show at the Hayes | Small Blog' } }), null, 'the fetched page title named the show: stays open');
  assert.equal(h.terminalA(abandoned({ incompleteReason: 'bot_blocked', ...fresh }), SHOW, ctx), null, 'the page was never seen');
  assert.equal(h.terminalA(abandoned({ headline: 'The Fixture Show review: a slow build', ...fresh }), SHOW, ctx), null, 'a stored headline naming the show');
  assert.equal(h.terminalA(base(), SHOW, ctx), null, 'not abandoned, no retry date: the 7-day in-flight grace is the only cover');
  // (1) outlet-counted needs THIS review published: same URL, or the same named critic at the outlet
  const pub = [{ outletId: 'smallblog', criticName: 'Pat Critic', url: 'https://smallblog.example/2026/10/other-post/' }];
  assert.equal(h.terminalA(abandoned(), SHOW, { now: NOW, published: pub }).verdict, 'outlet-counted', 'same critic, same outlet');
  assert.equal(h.terminalA(abandoned({ criticName: 'Second Critic' }), SHOW, { now: NOW, published: pub }), null, 'a second critic at a counted outlet is new coverage');
  assert.equal(h.terminalA(abandoned({ criticName: 'Unknown' }), SHOW, { now: NOW, published: pub }), null, 'an unnamed critic never matches by name');
  assert.equal(h.terminalA(abandoned({ criticName: 'Unknown' }), SHOW, { now: NOW, published: [{ ...pub[0], url: 'http://www.smallblog.example/2026/10/a-post?utm=x' }] }).verdict, 'outlet-counted', 'same URL');
});

test('outlet-counted: a photo page, or an address missing .html, of a published review is that review; a section index is not', () => {
  const art = 'https://smallblog.example/a-fixture-show-is-a-slow-burn/';
  const v = (url, published) => h.terminalA(abandoned({ criticName: 'Unknown', url }), SHOW, { now: NOW, published: [{ outletId: 'smallblog', criticName: 'Pat Critic', url: published }] });
  assert.equal(v(`${art}cast-photo/`, art)?.verdict, 'outlet-counted', 'photo page under the article');
  assert.equal(v('https://smallblog.example/article/review-fixture-show', 'https://smallblog.example/article/review-fixture-show.html')?.verdict, 'outlet-counted', 'same address without .html');
  assert.equal(v('https://smallblog.example/reviews/another-post/', 'https://smallblog.example/reviews/'), null, 'a section index never claims its articles');
  assert.equal(v(art, `${art}cast-photo/`), null, 'the article is not covered by its photo page');
  assert.equal(v(`${art.slice(0, -1)}-again/`, art), null, 'a longer slug is another article');
  assert.equal(v(`${art}a/b/`, art), null, 'one step only');
  assert.equal(h.sameArticle('', ''), false);
});

test('sweep: A rows get their verdict from their own record (url-dead, unverified, outlet-counted, retry-scheduled); the rest stay open', () => {
  const fresh = { textRetryAttemptedAt: '2026-10-15T00:00:00Z' };
  const files = {
    'dead.json': abandoned({ criticName: 'Dead Critic', httpStatus: 404, url: 'https://smallblog.example/dead/', ...fresh }),
    'nottied.json': abandoned({ criticName: 'Other Critic', url: 'https://smallblog.example/other/', ...fresh }),
    'real.json': abandoned({ criticName: 'Real Critic', url: 'https://smallblog.example/real/', headline: 'The Fixture Show review: a slow build', ...fresh }),
    'counted.json': abandoned({ criticName: 'Pat Critic', url: 'https://smallblog.example/pat-old/' }),
    'second.json': abandoned({ criticName: 'Second Critic', url: 'https://smallblog.example/second/', incompleteReason: 'bot_blocked' }),
    'retry.json': base({ criticName: 'Retry Critic', url: 'https://smallblog.example/retry/', incompleteReason: 'scraper_timeout', fetchRetryAfter: '2026-10-25T00:00:00Z' }),
  };
  const reviews = [{ showId: SHOW.id, outletId: 'smallblog', criticName: 'Pat Critic', url: 'https://smallblog.example/pat/', assignedScore: 70 }];
  const ff = (n) => ({ reviewId: `${SHOW.id}/${n}`, url: files[n].url, htmlTitle: 'Unrelated page' });
  for (const [failedFetches, unverifiedExplained] of [[[ff('nottied.json'), ff('dead.json')], true], [[], false], [null, false]]) {
    const c = corpus(files, { reviews, failedFetches });
    try {
      const out = sweep({ root: c.root, now: NOW });
      const by = Object.fromEntries(out.A.map((r) => [r.file.split('/')[1], r.decision || null]));
      assert.equal(by['dead.json'], 'url-dead');
      assert.equal(by['nottied.json'], unverifiedExplained ? 'unverified' : null, 'unverified needs the file\'s own failed-fetch entry');
      assert.equal(by['real.json'], null, 'a real review nothing recovers stays on the health row');
      assert.equal(by['counted.json'], 'outlet-counted');
      assert.equal(by['second.json'], null, 'a second critic at a counted outlet stays a hole');
      assert.equal(by['retry.json'], 'retry-scheduled');
    } finally { c.cleanup(); }
  }
});

test('review round 2: future stamps never extend a verdict; unverified needs a captured title for the current URL', () => {
  // (1) a future fetchRetryAfter / firstSeenAt is not activity
  const old = { firstSeenAt: '2026-09-01T00:00:00Z' };
  assert.equal(h.terminalA(abandoned({ ...old, httpStatus: 404, fetchRetryAfter: '2027-06-01T00:00:00Z' }), SHOW, { now: NOW }), null, 'future fetchRetryAfter cannot keep url-dead alive');
  assert.equal(h.terminalA(abandoned({ firstSeenAt: '2027-01-01T00:00:00Z', httpStatus: 404 }), SHOW, { now: NOW }), null, 'a future firstSeenAt is not activity');
  assert.equal(h.terminalA(base({ firstSeenAt: '2027-01-01T00:00:00Z', fetchRetryAfter: '2027-02-01T00:00:00Z' }), SHOW, { now: NOW }), null, 'retry-scheduled needs a past firstSeenAt');
  // (2) unverified: an entry with no title, or a title for another URL, proves nothing
  const fresh = { textRetryAttemptedAt: '2026-10-15T00:00:00Z' };
  assert.equal(h.terminalA(abandoned(fresh), SHOW, { now: NOW, fetchFailure: { ...FF, htmlTitle: undefined } }), null, 'no captured title');
  assert.equal(h.terminalA(abandoned(fresh), SHOW, { now: NOW, fetchFailure: { ...FF, htmlTitle: '  ' } }), null, 'blank title');
  assert.equal(h.terminalA(abandoned(fresh), SHOW, { now: NOW, fetchFailure: { ...FF, url: 'https://smallblog.example/older-url/' } }), null, 'title captured for another URL');
  assert.equal(h.terminalA(abandoned(fresh), SHOW, { now: NOW, fetchFailure: { ...FF, url: 'http://www.smallblog.example/2026/10/a-post?utm=1' } }).verdict, 'unverified', 'same URL, normalized');
  // the core title (without "the musical") in the page title blocks it: "One Day – The Musical" vs "One Day at The Garrick"
  const musical = { ...SHOW, title: 'One Day – The Musical' };
  assert.equal(h.terminalA(abandoned(fresh), musical, { now: NOW, fetchFailure: { ...FF, htmlTitle: 'One Day at The Garrick Theatre - Musings' } }), null, 'core title named: a real review, stays open');
  assert.equal(h.terminalA(abandoned(fresh), musical, { now: NOW, fetchFailure: { ...FF, htmlTitle: 'Someday soon | Musings' } }).verdict, 'unverified', 'whole words only');
});

test('review round 2: url-dead skips a later URL recovery or a changed URL; outlet-counted needs defined outlet ids and is bounded', () => {
  const fresh = { textRetryAttemptedAt: '2026-10-15T00:00:00Z' };
  // (3)
  assert.equal(h.terminalA(abandoned({ ...fresh, httpStatus: 404, aggUrlRecoveryAt: '2026-10-16T00:00:00Z' }), SHOW, { now: NOW }), null, 'recovery after the failure');
  assert.equal(h.terminalA(abandoned({ ...fresh, httpStatus: 404, aggUrlRecoveryAt: '2026-10-10T00:00:00Z' }), SHOW, { now: NOW }).verdict, 'url-dead', 'recovery before the failure');
  assert.equal(h.terminalA(abandoned({ httpStatus: 404, forumLinkRecoveryAt: '2026-10-10T00:00:00Z' }), SHOW, { now: NOW }), null, 'a recovery stamp and no failure time');
  assert.equal(h.terminalA(abandoned({ ...fresh, httpStatus: 404, _renamedFrom: { url: 'https://smallblog.example/old/' } }), SHOW, { now: NOW }), null, 'URL changed since');
  assert.equal(h.terminalA(abandoned({ ...fresh, httpStatus: 404 }), SHOW, { now: NOW, fetchFailure: { ...FF, url: 'https://smallblog.example/old/' } }), null, 'failure recorded for another URL');
  // (4)
  const pub = [{ criticName: 'Pat Critic', url: 'https://smallblog.example/2026/10/a-post/' }];
  assert.equal(h.terminalA(abandoned({ outletId: undefined }), SHOW, { now: NOW, published: pub }), null, 'undefined outlet ids never match');
  assert.equal(h.terminalA(abandoned(), SHOW, { now: NOW, published: pub }), null, 'published row without an outlet id');
  assert.equal(h.terminalA(abandoned({ firstSeenAt: '2026-09-01T00:00:00Z' }), SHOW, { now: NOW, published: [{ ...pub[0], outletId: 'smallblog' }] }), null, 'outlet-counted is bounded too');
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
  for (const bad of ['not-a-date', '', null, 12]) assert.equal(S.revoteDue(stamp(bad), 'C', NOW), null, `malformed recheckAfter ${JSON.stringify(bad)} is never revote-due`);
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

test('review round 2: a lapsed hand decision is revote-due only on rows the settler will pick up', () => {
  const { settlerWillTake } = require('../../scripts/audit-coverage-holes.js');
  assert.equal(settlerWillTake('B', {}), true);
  assert.equal(settlerWillTake('G', {}), true);
  assert.equal(settlerWillTake('F', { queued: true }), false, 'F queued for re-score: the settler skips it');
  assert.equal(settlerWillTake('F', { queued: false }), true);
  assert.equal(settlerWillTake('C', { hasText: false }), false, 'C with no text: nothing to vote on');
  assert.equal(settlerWillTake('C', { hasText: true }), true);
  assert.equal(settlerWillTake('A', {}), false);
  const c = corpus({ 'c.json': base({ criticName: 'C', url: 'https://smallblog.example/c', contentTier: 'excerpt', fullText: null, source: 'show-score-playwright', showScoreExcerpt: 'The Fixture Show recreates a slow-burning clash\n\nRead more' }) });
  fs.mkdirSync(path.join(c.root, 'data', 'audit'), { recursive: true });
  try {
    const before = sweep({ root: c.root, now: NOW }).C.find((r) => r.file.endsWith('/c.json'));
    assert.ok(before, 'the fixture is a C row (excerpt only, no stored text)');
    {
      assert.equal(before.hasText, false);
      fs.writeFileSync(path.join(c.root, LEDGER), JSON.stringify({ decisions: [{ class: 'C', file: `${SHOW.id}/c.json`, verdict: 'no-text', reason: 'x', recheckAfter: new Date(NOW - 36e5).toISOString() }] }));
      const row = sweep({ root: c.root, now: NOW }).C.find((r) => r.file.endsWith('/c.json'));
      assert.equal(row.decision, undefined, 'a no-text C row is not revote-due: the settler never takes it');
    }
  } finally { c.cleanup(); }
});

test('unsettledRows: an in-flight C row the scorer will never take goes to the settler; a queued one waits for the scorer', () => {
  const row = (file, scorer, decision) => ({ show: SHOW.id, file: `${SHOW.id}/${file}`, scorer, hasText: true, ...(decision ? { decision } : {}) });
  const out = { B: [], F: [], G: [], C: [row('gate.json', 'terminal_text_gate_block', 'in-flight'), row('q.json', 'queued', 'in-flight'), row('done.json', 'no_scorable_text', 'non-review'), row('new.json', 'no_scorable_text')] };
  assert.deepEqual(unsettledRows(out, SHOW.id).map((r) => r.file.split('/')[1]).sort(), ['gate.json', 'new.json']);
});

// BRO-10359 (Dec 31 2026): two ways a "never scored" row could never leave the digest.
test('terminalC: one article saved under two critics, or a closed recovery, explains a row with no text to score', () => {
  const row = { hasText: false, scorer: 'terminal_text_gate_block' };
  const d = base({ outletId: 'hollywood-reporter', url: 'https://www.hollywoodreporter.com/lifestyle/arts/the-fixture-show-broadway-review/' });
  const published = [{ outletId: 'hollywood-reporter', url: 'https://www.hollywoodreporter.com/lifestyle/arts/the-fixture-show-broadway-review-1235874615/' }];
  assert.equal(h.terminalC(d, row, { published }).verdict, 'outlet-counted');
  assert.equal(h.terminalC(d, row, { published: [{ ...published[0], outletId: 'variety' }] }), null, 'another outlet is another review');
  assert.equal(h.terminalC({ ...d, url: 'https://www.hollywoodreporter.com/lifestyle/arts/another-critic-notebook/' }, row, { published }), null);
  // BroadwayWorld ends every address in a date, and two numbered articles are two articles.
  const bww = (n) => ({ outletId: 'broadwayworld', url: `https://www.broadwayworld.com/atlanta/article/BWW-Review-FIXTURE-SHOW-at-Fox-Theatre-${n}` });
  assert.equal(h.terminalC(base(bww('20220503')), row, { published: [bww('20240611')] }), null);
  assert.equal(h.terminalC({ ...d, url: d.url.replace(/\/$/, '-1111111111/') }, row, { published }), null);
  assert.equal(h.terminalC(d, { ...row, hasText: true }, { published }), null, 'a stored text is the settler\'s to judge');
  assert.equal(h.terminalC(d, { ...row, scorer: 'queued' }, { published }), null);
  assert.equal(h.terminalC({ ...d, textUnrecoverable: { reason: 'URL_DEAD_NO_ARCHIVE' } }, row), null, 'an incomplete closure proves nothing');
});

test('inFlight: a review the models released today waits for the scorer, however long ago it was found', () => {
  const now = Date.parse('2026-12-31T10:00:00Z');
  const d = base({ firstSeenAt: '2026-10-11T00:00:00Z', approvedFixes: [{ field: 'showNotMentioned', newValue: false, at: '2026-12-31T08:38:00Z' }] });
  assert.equal(h.inFlight('C', d, { scorer: 'queued' }, now).verdict, 'in-flight');
  assert.equal(h.inFlight('C', d, { scorer: 'no_scorable_text' }, now), null);
  assert.equal(h.inFlight('C', d, { scorer: 'queued' }, now + 4 * 864e5), null, 'three days without a score is a stall');
});

test('BRO-5825: a review whose new text the scorer just refused waits for the settler, not for a person', () => {
  const now = Date.parse('2026-12-31T15:26:32Z');
  const d = base({ firstSeenAt: '2026-11-09T14:58:57Z', textFetchedAt: '2026-12-31T14:53:20Z', fullText: 'Culture. Four stars for a tense evening.' });
  const row = { scorer: 'terminal_text_gate_block', hasText: true };
  assert.equal(h.inFlight('C', d, row, now).verdict, 'in-flight');
  // The same wait covers a release by vote the scorer then refuses.
  const released = { ...d, textFetchedAt: null, approvedFixes: [{ field: 'wrongShow', newValue: false, at: '2026-12-31T14:00:00Z' }] };
  assert.equal(h.inFlight('C', released, row, now).verdict, 'in-flight');
  assert.equal(h.inFlight('C', d, { ...row, hasText: false }, now), null, 'the settler cannot vote on a row with no text');
  assert.equal(h.inFlight('C', d, row, now + 2 * 864e5), null, 'four missed settler runs are a stall');
  const { STAMP, binding } = require('../../scripts/lib/coverage-hole-settlement.js');
  const failed = { ...d, [STAMP]: { C: { verdict: null, failures: 1, boundTo: binding(d) } } };
  assert.equal(h.inFlight('C', failed, row, now), null, 'a failed vote on this text stays visible');
});

test('BRO-5825: a file a repair queued for scoring this morning waits for the scorer, and a finished flag does not count', () => {
  const now = Date.parse('2026-12-30T10:21:07Z');
  const d = base({ firstSeenAt: null, textFetchedAt: null, fullText: null, needsRescore: true, rescoreFlaggedAt: '2026-12-30T03:06:02Z' });
  const row = { scorer: 'queued', hasText: false };
  assert.equal(h.inFlight('C', d, row, now).verdict, 'in-flight');
  assert.equal(h.inFlight('C', d, row, now + 4 * 864e5), null, 'three days without a score is a stall');
  assert.equal(h.inFlight('C', { ...d, needsRescore: 'late-star-anchor' }, row, now).verdict, 'in-flight', 'the flag may hold its reason');
  assert.equal(h.inFlight('C', { ...d, needsRescore: null }, row, now), null);
});
