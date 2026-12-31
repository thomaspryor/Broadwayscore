// BRO-7277: undated 'announced' rows whose run came and went. Rows and review facts are the real ones behind the past cards.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// review-guards reads shows.json for its sibling checks; pin it to an empty-of-siblings fixture so a data commit cannot turn this red.
const { useShowsFixture } = require('./shows-json-fixture.js');
process.on('exit', useShowsFixture([{ id: 'fixture-show-2020', title: 'Fixture Show', status: 'closed', category: 'off-broadway' }]));
const { decideAnnouncedPastRun, closeAnnouncedPastRuns, namesAnyVenue } = require('./announced-past-run.js');
const { explainExclusion } = require('./review-guards.js');
const { isEvidenceOfOpening } = require('./stale-announced-audit.js');
const S = require('./missing-closing-settler.js');

const row = (id, venue, extra = {}) => ({ id, title: 'A Show', venue, status: 'announced', category: id.includes('off-west-end') ? 'off-west-end' : 'off-broadway', previewsStartDate: null, openingDate: null, closingDate: null, ...extra });
const review = (publishDate, text, extra = {}) => ({ url: 'https://critic.example/a-show-review', outletId: 'critic', publishDate, fullText: `${text} ${'The acting is assured and the staging is clear. '.repeat(20)}`, ...extra });
const decide = (show, files, today) => decideAnnouncedPastRun(show, files, { today, explainExclusion });

// card, id, venue, first review, how the review names the house, day the alarm was on
const PAST = [
  ['BRO-5522', 'much-ado-about-nothing-off-west-end-2026', 'Orange Tree Theatre', '2026-08-19', 'the Orange Tree Theatre', '2026-10-17'],
  ['BRO-7216', 'rope-drop-off-west-end-2026', 'The Other Palace', '2026-09-07', 'at The Other Palace', '2026-11-08'],
  ['BRO-6815', 'the-paparazzi-off-broadway-2026', 'AMT Theater', '2026-03-14', 'AMT Theater, 354 West 45th Street', '2026-11-01'],
  ['BRO-6815', 'the-wedding-march-off-broadway-2026', 'Pregones/Puerto Rican Traveling Theater (PRTT)', '2026-04-21', 'at the Puerto Rican Traveling Theater', '2026-11-01'],
  ['BRO-6815', 'north-star-off-broadway-2026', 'Irish Arts Center', '2026-06-08', 'at the Irish Arts Center', '2026-11-01'],
  ['BRO-8144', 'miracle-on-south-division-street-off-broadway-2026', 'The Frank Shiner Theatre (Sheen Center for Thought and Culture)', '2026-04-22', 'at The Frank Shiner Theatre', '2026-11-22'],
  ['BRO-8144', 'heavenly-baba-off-broadway-2026', 'SoHo Playhouse', '2026-04-07', 'at SoHo Playhouse', '2026-11-22'],
];

describe('past cards', () => {
  for (const [card, id, venue, day, words, today] of PAST) {
    it(`${card} ${id} closes with the first review as its opening`, () => {
      const show = row(id, venue);
      const changed = closeAnnouncedPastRuns([show], { todayFor: () => today, readFiles: () => [review(day, `It plays ${words}.`)], explainExclusion });
      assert.equal(changed.length, 1);
      assert.equal(show.status, 'closed');
      assert.equal(show.openingDate, day);
      assert.equal(show.openingDateSource, 'first-review-date');
    });
  }
  it('hands the row on to the closing-date vote, which may reopen it', () => {
    const show = row(PAST[1][1], PAST[1][2]);
    closeAnnouncedPastRuns([show], { todayFor: () => '2026-11-08', readFiles: () => [review('2026-09-07', 'at The Other Palace')], explainExclusion });
    assert.equal(S.isCandidate(show, '2026-11-08'), true);
    const said = 'The run has been extended, final performance 20 December 2026';
    const docs = ['a.example', 'b.example'].map((h) => ({ label: h, url: `https://${h}/x`, published: '2026-10-01', text: `At The Other Palace. ${said}.`, ours: true }));
    const sources = S.buildSources(docs, show.openingDate);
    const vote = { verdict: { end: '2026-12-20', source: 1, quote: 'final performance 20 December 2026' } };
    assert.equal(S.decide(show, [vote, vote], sources, { today: '2026-11-08', searched: true }).end, '2026-12-20');
    assert.match(S.decide({ ...show, statusSource: 'theatre notice' }, [vote, vote], sources, { today: '2026-11-08', searched: true }).reason, /already closed/);
  });
  it('runs in the daily job before that job picks its rows', () => {
    const src = fs.readFileSync(new URL('../settle-missing-closings.js', import.meta.url), 'utf8');
    const call = src.indexOf('mutateFresh: closePastRuns');
    assert.ok(call > 0 && call < src.indexOf('const candidates ='));
  });
});

describe('leaves alone', () => {
  const show = row('the-humans-off-west-end-2027', 'Hampstead Theatre');
  const at = 'at the Hampstead Theatre';
  it('a row whose reviews are of an earlier production (BRO-7519, private-lives-2025)', () => {
    assert.match(decide(show, [review('2026-12-20', at)], '2027-11-15').none, /another year/);
    assert.match(decide(show, [review('2027-02-01', at, { wrongProduction: true })], '2027-11-15').none, /no dated clean/);
  });
  it('a row whose review never names the venue, is undated, or is recent', () => {
    assert.match(decide(show, [review('2027-02-01', 'at a barn in Leeds')], '2027-11-15').none, /names the venue/);
    assert.match(decide(show, [review(null, at)], '2027-11-15').none, /no dated clean/);
    assert.match(decide(show, [review('2027-11-01', at)], '2027-11-15').none, /recently/);
  });
  it('a run a review says is still on, and reviews months apart', () => {
    // "booking until" is no closing date and a far one is past what runEnds reads: neither row may be closed.
    for (const words of ['until 15 July 2027', 'booking until 30 July', 'tickets are on sale until July 30', 'until 20 December 2027', 'booking until 20 December', 'until Sunday, December 19', 'an open-ended run', 'through July 15']) {
      assert.match(decide(show, [review('2027-02-01', `${at}, ${words}.`)], '2027-05-01').none, /still be on/, words);
    }
    assert.ok(!decide(show, [review('2027-02-01', `${at}, from 28 January until 20 February.`)], '2027-05-01').none, 'dates already past');
    assert.match(decide({ ...show, announcedRunWindow: { start: '2027-01-01', end: '2027-06-01' } }, [review('2027-02-01', at)], '2027-05-01').none, /not over/);
    assert.match(decide(show, [review('2027-01-10', at), review('2027-05-10', at)], '2027-11-15').none, /too far apart/);
  });
  it('rows with a date, a prior run, another market or another status', () => {
    const files = [review('2027-02-01', at)];
    for (const extra of [{ openingDate: '2027-12-01' }, { previewsStartDate: '2027-12-01' }, { priorRuns: [{ venue: 'x' }] }, { category: 'broadway' }, { category: 'west-end' }, { status: 'upcoming' }]) {
      assert.ok(decide({ ...show, ...extra }, files, '2027-11-15').none, JSON.stringify(extra));
    }
    assert.ok(!decide(show, files, '2027-11-15').none, 'control');
  });
  it('does not take a common word, a neighbourhood or a company for the house', () => {
    for (const [venue, text] of [['Hope Theatre', 'I hope it returns'], ['Superfine, Dumbo', 'a warehouse in Dumbo'], ['The Playwrights Realm (site-specific, Lower Manhattan)', 'an office in lower Manhattan'],
      ['Signature Theatre Company/Alice Griffin Jewel Box Theater', 'Signature Theatre Company staged it last year'], ['Playwrights Horizons (Mainstage)', 'on the mainstage of another house']]) assert.equal(namesAnyVenue({ venue }, text), false, venue);
  });
  it('reads accented house names', () => {
    assert.equal(namesAnyVenue({ venue: 'Rosé Hall (Café Théâtre)' }, 'at the Cafe Theatre'), true);
  });
  it('dates the opening by the review of this house, not of the other leg (Much Ado, Guildford then Richmond)', () => {
    const d = decide(row('much-ado-about-nothing-off-west-end-2026', 'Orange Tree Theatre'), [review('2026-07-13', 'in a Guildford park'), review('2026-08-19', 'the Orange Tree Theatre')], '2026-10-17');
    assert.equal(d.openingDate, '2026-08-19');
  });
});

describe('what counts as evidence that a show opened', () => {
  it('a page that is not a review does not (BRO-9384)', () => {
    for (const rule of ['nonReview', 'namedNonReviewUrl', 'cvWrongArticleHighConfidence', 'wrongShow', 'wrongProduction']) {
      assert.equal(isEvidenceOfOpening({ url: 'x' }, () => rule, {}), false, rule);
    }
    for (const rule of [null, 'blockedReviewUrl', 'duplicateOf']) assert.equal(isEvidenceOfOpening({ url: 'x' }, () => rule, {}), true, String(rule));
    assert.equal(isEvidenceOfOpening({ url: 'https://x.example/news', isNonReview: true, fullText: 'A cast interview.' }, explainExclusion, {}), false);
    // A renamed rule would switch its discount off without a sound.
    const guards = ['./review-guards.js', './census-rebuild-exclusions.js'].map((f) => fs.readFileSync(new URL(f, import.meta.url), 'utf8')).join();
    for (const rule of ['namedNonReviewUrl', 'cvWrongArticleHighConfidence']) assert.ok(guards.includes(`'${rule}'`), rule);
  });
});
