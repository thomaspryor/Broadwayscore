// BRO-10089: real opening nights replace estimated ones only when the models agree and the words on the page say so.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const S = require('../../scripts/lib/opening-date-settlement');

const show = (o = {}) => ({ id: 'adirondack-regional-2026', slug: 'adirondack-regional-2026', title: 'Adirondack Chair Circle', venue: 'Steppenwolf Theatre, Chicago, IL', category: 'regional', market: 'regional', openingDate: '2026-11-02', openingDateSource: 'tic-first-review', closingDate: '2026-12-13', ...o });
const vote = (opening, quote = '', source = 1) => ({ verdict: { opening, quote, source } });
const text = 'Steppenwolf presents a new play. The press opening is Sunday, November 1, 2026 at 6 pm.';
const sources = S.buildSources([{ label: 'x', published: null, url: 'https://x.example', text }]);
const q = 'The press opening is Sunday, November 1, 2026 at 6 pm';

describe('quoteStates', () => {
  it('accepts a printed opening', () => {
    assert.equal(S.quoteStates(q, '2026-11-01', null), 'firm');
    assert.equal(S.quoteStates('Sun, Nov. 1 @ 6pm (Opening Night & Party!)', '2026-11-01', null), 'firm');
    assert.equal(S.quoteStates('Opens Fri., Aug. 14', '2026-08-14', null), 'listing');
  });
  it('reads a weekday or "last night" from the publish date', () => {
    assert.equal(S.quoteStates('which opened Thursday night', '2026-01-29', '2026-01-30'), 'firm');
    assert.equal(S.quoteStates('which opened Thursday night', '2026-01-28', '2026-01-30'), null);
    assert.equal(S.quoteStates('which opened Thursday night', '2026-01-29', null), null);
    assert.equal(S.quoteStates('which opened last night', '2024-08-09', '2024-08-10'), 'firm');
    assert.equal(S.quoteStates('which opened last night', '2024-08-10', '2024-08-10'), null);
  });
  it('refuses previews, run ranges and closings beside the date', () => {
    assert.equal(S.quoteStates('previews from 3 October before it opens on 9 October', '2026-10-03', null), null);
    assert.equal(S.quoteStates('previews from 3 October before it opens on 9 October', '2026-10-09', null), 'listing');
    assert.equal(S.quoteStates('Preview performances are July 15 & 16; opening is July 17.', '2021-07-17', null), 'listing');
    assert.equal(S.quoteStates('Opening October 3, tickets on sale now', '2026-10-03', null), 'listing');
    assert.equal(S.quoteStates('Press opening Friday, November 6', '2026-11-06', null), 'firm');
    assert.equal(S.quoteStates('performances begin October 6', '2026-10-06', null), null);
  });
  it('refuses the opening scene, a bare night out and another year', () => {
    assert.equal(S.quoteStates('The opening scene, set on a Tuesday', '2026-10-06', '2026-10-08'), null);
    assert.equal(S.quoteStates('the opening number brought the house down last night', '2026-10-07', '2026-10-08'), null);
    assert.equal(S.quoteStates('last night, November 23rd 2026, when curious folks were sat down', '2026-11-23', '2026-11-24'), null);
    assert.equal(S.quoteStates('It opened October 9, 2019', '2026-10-09', null), null);
  });
});

describe('decide', () => {
  it('needs two models, one date, and the quote on the source', () => {
    assert.equal(S.decide(show(), [vote('2026-11-01', q), vote('2026-11-01', q)], sources, '2026-11-02').opening, '2026-11-01');
    assert.ok(S.decide(show(), [vote('2026-11-01', q)], sources, '2026-11-02').outage);
    assert.ok(S.decide(show(), [vote('2026-11-01', q), vote(null)], sources, '2026-11-02').none);
    assert.ok(S.decide(show(), [vote('2026-11-01', 'It opened November 1'), vote('2026-11-01', 'made up')], sources, '2026-11-02').none);
  });
  it('never moves a review-dated opening later on a bare listing', () => {
    const l = 'Opens November 3';
    const src = [{ n: 1, label: 'x', published: null, url: 'u', passages: [`... ${l} ...`] }];
    assert.match(S.decide(show(), [vote('2026-11-03', l), vote('2026-11-03', l)], src, '2026-11-02').reason, /listing puts it later/);
  });
  it('refuses a date past the ingest grace, after closing or before previews', () => {
    assert.match(S.dateProblem(show(), '2026-11-06', '2026-11-02'), /after the first review/);
    assert.equal(S.dateProblem(show(), '2026-11-04', '2026-11-02'), null);
    assert.equal(S.dateProblem(show({ openingDate: '2026-11-20' }), '2026-11-19', '2026-11-14'), null, 'one early critic does not block an earlier date');
    assert.match(S.dateProblem(show({ closingDate: '2026-10-30' }), '2026-11-01', '2026-11-02'), /closing/);
    assert.match(S.dateProblem(show({ openingDate: '2026-11-05', previewsStartDate: '2026-11-02' }), '2026-11-01', '2026-11-02'), /preview/);
  });
  it('lets a first performance move on to press night, with or without reviews', () => {
    const fp = show({ openingDate: '2018-04-30', openingDateSource: 'whatsonstage-first-performance', previewsStartDate: '2018-04-30', closingDate: null });
    assert.equal(S.dateProblem(fp, '2018-05-08', '2018-05-09'), null);
    assert.equal(S.dateProblem(fp, '2018-05-08', null), null);
    assert.match(S.buildPrompt(fp, sources, null), /first performance was around 2018-04-30/);
  });
});

describe('candidates and writes', () => {
  it('leaves hand-set, sourced and future dates alone', () => {
    assert.ok(S.isCandidate(show(), '2026-12-27'));
    assert.ok(!S.isCandidate(show({ humanCorrectedOpeningDate: '2026-11-02' }), '2026-12-27'));
    assert.ok(!S.isCandidate(show({ openingDateSource: 'playbill' }), '2026-12-27'));
    assert.ok(!S.isCandidate(show(), '2026-10-01'));
  });
  it('stops after two tries, starts again when the date changes', () => {
    const now = Date.parse('2026-12-27');
    assert.ok(!S.isDue(show({ openingDateCheck: { value: '2026-11-02', attempts: 1, at: '2026-12-20' } }), now));
    assert.ok(S.isDue(show({ openingDateCheck: { value: '2026-11-02', attempts: 1, at: '2026-11-20' } }), now));
    assert.ok(!S.isDue(show({ openingDateCheck: { value: '2026-11-02', attempts: 2, at: '2026-01-01' } }), now));
    assert.ok(S.isDue(show({ openingDateCheck: { value: '2026-11-05', done: true } }), now));
  });
  it('writes the date and its source', () => {
    const s = show();
    assert.equal(S.applyOpening(s, '2026-11-01', [s]), null);
    assert.deepEqual([s.openingDate, s.openingDateSource], ['2026-11-01', S.SETTLED_SOURCE]);
  });
  it('keeps the first performance when press night comes later', () => {
    const s = show({ openingDate: '2018-04-30', openingDateSource: 'whatsonstage-first-performance', previewsStartDate: null, closingDate: null });
    assert.equal(S.applyOpening(s, '2018-05-08', [s]), null);
    assert.deepEqual([s.previewsStartDate, s.openingDate], ['2018-04-30', '2018-05-08']);
  });
  it('BRO-7895: previews copied from a wrong opening are no floor, and go when the night is earlier', () => {
    // An American in Paris, West End 2017: both dates stored as 04-01, press night 03-21.
    const s = show({ openingDate: '2017-04-01', previewsStartDate: '2017-04-01', openingDateSource: 'theatricalia-first-performance', closingDate: null });
    assert.equal(S.dateProblem(s, '2017-03-21', '2017-03-22'), null);
    assert.match(S.dateProblem({ ...s, previewsStartDate: '2017-03-25' }, '2017-03-21', '2017-03-22'), /before the first preview/);
    assert.equal(S.applyOpening(s, '2017-03-21', [s]), null);
    assert.deepEqual([s.openingDate, s.previewsStartDate], ['2017-03-21', null]);
  });
  it('refuses a date a same-title show already has, and changes nothing', () => {
    const s = show();
    const other = show({ id: 'adirondack-off-broadway-2026', slug: 'x', market: 'off-broadway', category: 'off-broadway', venue: 'Vineyard Theatre', openingDate: '2026-11-01', openingDateSource: 'playbill' });
    assert.match(S.applyOpening(s, '2026-11-01', [s, other]), /same opening as/);
    assert.equal(s.openingDate, '2026-11-02');
  });
});

describe('fallbackNight', () => {
  const { fallbackNight } = require('../../scripts/settle-opening-dates.js');
  it('BRO-7895: a first review replaces an estimate, never a trusted or hand-set date', () => {
    const first = new Map([[show().id, '2026-10-20']]);
    assert.equal(fallbackNight(show(), first, '2026-12-01', S), '2026-10-20');
    assert.equal(fallbackNight(show({ openingDateSource: 'playbill' }), first, '2026-12-01', S), null);
    assert.equal(fallbackNight(show({ humanCorrectedOpeningDate: '2026-11-02' }), first, '2026-12-01', S), null);
    assert.equal(fallbackNight(show(), new Map(), '2026-12-01', S), null);
  });
});

describe('heldEvidence', () => {
  const contradiction = require('../../scripts/lib/opening-date-contradiction');
  const { heldEvidence } = require('../../scripts/settle-opening-dates.js');
  const file = (o) => ({ outletId: 'x', publishDate: '2026-09-03', wrongProduction: true, wrongProductionReason: 'pre-opening', ...o });
  it('reads a set-aside casting story that names the venue, not one about another city', () => {
    const nina = { id: 'nina-off-west-end-2026', venue: 'Battersea Arts Centre', openingDate: '2026-10-12' };
    const { docs, firstReview } = heldEvidence(nina, [
      file({ outlet: 'Casting', fullText: 'NINA runs at Battersea Arts Centre, with press night on 8 October.' }),
      file({ outlet: 'Elsewhere', fullText: 'Nina opened on 8 September in Dublin.' }),
    ], contradiction);
    assert.deepEqual(docs.map((d) => d.label), ['Casting']);
    assert.equal(firstReview, null, 'evidence for the night, never a review date to anchor on');
  });
});

it('the first-review fallback never deletes a copied previews date (BRO-7895)', () => {
  const show = { id: 'x-off-west-end-2026', title: 'Zzq Hooray', venue: 'A Hall', category: 'off-west-end', openingDate: '2026-11-03', previewsStartDate: '2026-11-03', closingDate: '2026-11-07', openingDateSource: 'previews-fallback' };
  assert.notEqual(S.applyOpening(show, '2026-10-30', [show], S.EARLIER_REVIEW_SOURCE), null);
  assert.equal(show.openingDate, '2026-11-03');
  assert.equal(show.previewsStartDate, '2026-11-03');
});

it('a date whose source was never recorded is checked too, one a person set is not', () => {
  const { isCandidate } = require('../../scripts/lib/opening-date-settlement.js');
  const show = { id: 'dracula-west-end-2025', openingDate: '2026-02-17', openingDateSource: 'unknown' };
  assert.equal(isCandidate(show, '2026-12-27'), true);
  assert.equal(isCandidate({ ...show, openingDateSource: 'human-correction' }, '2026-12-27'), false);
});
