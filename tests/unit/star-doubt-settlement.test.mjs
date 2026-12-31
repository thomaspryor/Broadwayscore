// Unit tests for the star-doubt vote (BRO-10066): a stored star far from the models' reading of the text is settled the
// day it appears, instead of returning in the morning alarm. Tests the real modules via require().

import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const S = require('../../scripts/lib/star-doubt-settlement');
const { evaluateReview, isOverdue } = require('../../scripts/lib/star-score-mismatch');
const { judge } = require('../../scripts/settle-star-doubts');

const LONG = 'A dismal evening, slow and unfunny from the first scene to the last. '.repeat(30);
const rec = (over = {}) => ({
  showId: 'x-2026', outletId: 'timeout', outlet: 'Time Out', criticName: 'A Critic', url: 'https://www.timeout.com/x', showTitle: 'X',
  fullText: LONG, contentTier: 'complete', originalScore: '5/5', assignedScore: 96, scoreSource: 'anchored-v6', llmScore: { score: 30 }, ...over,
});
const text = (...ratings) => ratings.map((r, i) => ({ model: `m${i}`, verdict: r === null ? null : { rating: r, quote: r ? `Rating: ${r}` : '' } }));
const doubt = (...fits) => fits.map((f, i) => ({ model: `m${i}`, verdict: f === null ? null : { about: f !== 'other', fits: f === true } }));
/** Run the real three-question flow with canned answers. */
const run = (d, { texts = text('', '', ''), doubts = doubt(true, true, true), page = null } = {}) => {
  const seen = { asks: 0, pages: 0 };
  return judge(d, 'X', { ask: async () => [texts, doubts][seen.asks++], page: async () => { seen.pages++; return page; } }).then((r) => ({ ...r.verdict, ...seen }));
};

describe('star-doubt vote', () => {
  it('the fixture is a real alarm row before the vote', () => assert.ok(evaluateReview(rec())));

  it('keeps the star when every model says the critic could have given it, without opening the page', async () => {
    const v = await run(rec());
    assert.equal(v.result, 'kept');
    assert.equal(v.pages, 0);
    const d = S.applyVerdict(rec(), v);
    assert.equal(d.originalScore, '5/5');
    assert.equal(evaluateReview(d), null, 'a settled row leaves the alarm');
  });

  it('asks again when the star or the text changes', async () => {
    const d = S.applyVerdict(rec(), await run(rec()));
    assert.ok(evaluateReview({ ...d, originalScore: '4.5/5' }));
    assert.ok(evaluateReview({ ...d, fullText: `${LONG} More.` }));
  });

  it('corrects to the rating the text prints', async () => {
    const d = rec({ fullText: `${LONG} Rating: 1/5` });
    const v = await run(d, { texts: text('1/5', '1/5', '1/5') });
    assert.equal(v.result, 'corrected');
    S.applyVerdict(d, v);
    assert.equal(d.originalScore, '1/5');
    assert.equal(d.needsRescore, true);
    assert.ok(S.starDoubtSettled(d));
  });

  it('one "no" opens the page: the same rating keeps it, another corrects it', async () => {
    assert.equal((await run(rec(), { doubts: doubt(true, false, true), page: { rating: '5/5' } })).result, 'kept');
    assert.equal((await run(rec(), { doubts: doubt(true, false, true), page: { rating: '2/5' } })).result, 'corrected');
    assert.equal((await run(rec(), { doubts: doubt(true, false, true), page: { unreachable: true } })).result, 'kept');
    assert.equal((await run(rec(), { doubts: doubt(true, false, true), page: { none: true } })).result, 'kept');
  });

  it('clears the star only when every model says no and the page prints none, and queues the re-score', async () => {
    const d = rec();
    const v = await run(d, { doubts: doubt(false, false, false), page: { none: true } });
    assert.equal(v.result, 'cleared');
    S.applyVerdict(d, v);
    assert.equal(d.originalScore, null);
    assert.equal(d.originalScoreCleared, true);
    assert.equal(d.needsRescore, true);
    assert.equal(evaluateReview(d), null);
  });

  it('a star held only in originalRating is cleared and re-scored too', async () => {
    const d = rec({ originalScore: null, originalRating: '5/5' });
    S.applyVerdict(d, await run(d, { doubts: doubt(false, false, false), page: { none: true } }));
    assert.equal(d.originalRating, null);
    assert.equal(d.originalScoreCorrectedFrom, '5/5');
    assert.equal(d.needsRescore, true);
  });

  it('a page that cannot be opened never clears the star: open until a second try 6 h later, then kept', async () => {
    const d = rec();
    const no = { doubts: doubt(false, false, false), page: { unreachable: true } };
    S.applyVerdict(d, await run(d, no));
    assert.equal(d.originalScore, '5/5');
    assert.ok(evaluateReview(d), 'the row stays open');
    assert.match(S.openReason(d), /could not be opened/);
    assert.equal((await run(d, no)).result, 'unread', 'two overlapping runs count as one try');
    assert.equal(S.dueAgain(d), false);
    d.starDoubtVerdict.at = new Date(Date.now() - S.UNREAD_GAP_MS - 1000).toISOString();
    assert.equal(S.dueAgain(d), true, 'after the gap the row is asked again before all others');
    S.applyVerdict(d, await run(d, no));
    assert.equal(d.originalScore, '5/5');
    assert.ok(S.starDoubtSettled(d));
  });

  it('only an outage or an expired page try is worth another look; a row waiting for its file to change never holds the front', () => {
    const stamped = (result) => S.applyVerdict(rec(), { result, reason: 'x' });
    assert.deepEqual(['failed', 'wrong-text', 'conflict', 'unread', 'kept'].map((r) => S.dueAgain(stamped(r))), [true, false, false, false, false]);
    assert.equal(S.dueAgain({ ...stamped('failed'), _locked: true }), false);
  });

  it('a page that opened without settling it never clears the star, and a model outage settles nothing', async () => {
    const d = rec();
    d.starDoubtVerdict = { ...S.applyVerdict(rec(), { result: 'unread', reason: 'x' }).starDoubtVerdict, at: '2026-01-01T00:00:00Z' };
    assert.equal(S.isLastTry(d), true);
    assert.equal((await run(d, { doubts: doubt(false, false, false), page: { unclear: true } })).result, 'kept');
    assert.equal((await run(d, { doubts: doubt(false, false, false), page: null })).result, 'failed');
  });

  it('an outage, a text about another show and two conflicting stars settle nothing', async () => {
    for (const [d, answers, result] of [
      [rec(), { texts: text('', null, '') }, 'failed'],
      [rec(), { doubts: doubt(true, null, true) }, 'failed'],
      [rec(), { doubts: doubt('other', 'other', 'other') }, 'wrong-text'],
      [rec({ starRating: '1/5' }), {}, 'conflict'],
    ]) {
      const v = await run(d, answers);
      assert.equal(v.result, result);
      S.applyVerdict(d, v);
      assert.ok(evaluateReview(d), `${result}: the alarm stays`);
      assert.equal(S.openReason(d), v.reason);
      const before = JSON.stringify(d);
      assert.equal(JSON.stringify(S.applyVerdict(d, v)), before, `${result}: the same note is not written twice`);
    }
  });

  it('with only a quote stored, the page decides and the published rating is the default', async () => {
    const d = rec({ fullText: null, excerpt: 'Slow.' });
    assert.equal((await run(d, { page: { rating: '2/5' } })).result, 'corrected');
    const shut = { page: { unreachable: true } };
    S.applyVerdict(d, await run(d, shut));
    assert.ok(S.openReason(d), 'one failed fetch leaves it open');
    d.starDoubtVerdict.at = new Date(Date.now() - S.UNREAD_GAP_MS - 1000).toISOString();
    const v = await run(d, shut);
    assert.equal(v.result, 'kept');
    assert.match(v.reason, /short quote/);
  });
});

// BRO-10359: Entertainment Weekly's real A for The Wiz sat on another site's lukewarm review, and the vote would have
// cleared the A on its next try.
describe('the stored text belongs to another critic', () => {
  const body = `By Jonathan Mandell. The Wiz has a lukewarm heart, thin scenery, frantic dancing, uneven jokes and a muddled second half. ${'Dorothy travels quickly through every familiar number without much feeling. '.repeat(20)}`;
  const ew = (over = {}) => rec({ outletId: 'ew', outlet: 'Entertainment Weekly', criticName: 'Lester Fabian Brathwaite', originalScore: 'A', fullText: body, excerpt: 'The Wiz is all about feeling.', ...over });
  const mandell = (over = {}) => ({ outletId: 'nyt-theater', criticName: 'Jonathan Mandell', fullText: `${body} More from the site.`, ...over });
  const settle = (d, siblings, page = { unreachable: true }) => judge(d, 'The Wiz', { ask: async () => doubt(false, false, false), page: async () => page, siblings: () => siblings });

  it('keeps the star and sets the text aside, so the score comes from the star and the quotes', async () => {
    const d = ew();
    const { verdict } = await settle(d, [mandell()]);
    assert.equal(verdict.result, 'unread', 'the page is tried once more');
    S.applyVerdict(d, verdict);
    assert.deepEqual([d.originalScore, d.misattributedFullText, d.extractedByline, d.needsRescore], ['A', true, 'Jonathan Mandell', true]);
    assert.equal(evaluateReview(d), null, 'it leaves the alarm');
    assert.doesNotMatch(require('../../scripts/lib/text-quality').getBestTextForScoring(d).text || '', /lukewarm heart/);
  });

  it('the page still decides whether the star is right', async () => {
    const d = ew();
    const { verdict } = await settle(d, [mandell()], { rating: 'C' });
    assert.equal(verdict.result, 'corrected');
    S.applyVerdict(d, verdict);
    assert.deepEqual([d.originalScore, d.misattributedFullText], ['C', true]);
    for (const page of [{ rating: 'A' }, { none: true }, { unclear: true, other: true }]) assert.equal((await settle(ew(), [mandell()], page)).verdict.result, 'kept', JSON.stringify(page));
  });

  it('needs the same text, the other critic named in it and this one not', () => {
    const other = 'A joyous night with superb singing, dazzling costumes, terrific orchestra playing and warm audience laughter throughout. '.repeat(15);
    assert.ok(S.holdsAnotherCriticsText(ew(), [mandell()]));
    for (const [why, d, sib] of [
      ['another review', ew(), mandell({ fullText: other })],
      ['its own critic is named', ew({ fullText: `${body} Lester Fabian Brathwaite` }), mandell()],
      ['the other critic is not named', ew({ fullText: body.replace('Jonathan Mandell', 'Staff') }), mandell()],
      ['same critic', ew({ criticName: 'Jon Mandell' }), mandell({ criticName: 'Jon Mandell' })],
      ['its own review may stand above it', ew({ fullText: `${other} ${body}` }), mandell()],
      ['same outlet', ew(), mandell({ outletId: 'ew' })],
      ['no byline', ew({ criticName: 'Unknown' }), mandell()],
    ]) assert.equal(S.holdsAnotherCriticsText(d, [sib]), null, why);
  });
});

describe('star-doubt wiring', () => {
  const root = new URL('../../', import.meta.url);
  const read = (p) => fs.readFileSync(new URL(p, root), 'utf8');

  it('the vote is given the show\'s other reviews', () => assert.match(read('scripts/settle-star-doubts.js'), /siblings: \(\) => siblingRecords\(row\.showId, row\.file\)/));

  it('a row alerts only after two vote runs have passed it over', () => {
    const now = Date.parse('2026-12-31T12:00:00Z');
    assert.equal(isOverdue({ changedAt: now - 6 * 3600e3 }, now), false);
    assert.equal(isOverdue({ changedAt: now - 14 * 3600e3 }, now), true);
    assert.equal(isOverdue({ changedAt: null }, now), true);
  });

  it('the vote runs in enrich-reviews.yml after every step that stores a star, and a crash turns the run red', () => {
    const y = read('.github/workflows/enrich-reviews.yml');
    const at = (s) => { const i = y.indexOf(s); assert.ok(i > 0, `${s} missing`); return i; };
    const vote = at('node scripts/settle-star-doubts.js --apply');
    for (const s of ['settle-page-ratings.js --apply', 'capture-published-stars.js --apply', 'flag-late-star-reanchor.js --apply']) assert.ok(at(s) < vote, `${s} runs first`);
    assert.ok(vote < at('audit-stuck-rescore-flags.js --fix'));
    assert.match(y, /settle-star-doubts=\$\{\{ steps\.settle-star-doubts\.outcome \}\}/);
  });
});
