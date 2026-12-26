/**
 * BRO-9795: show pages must not say things the show's status makes untrue.
 * Found by /dev/show-states: a closed show kept its "Limited Run" pill, an
 * announced show's FAQ asked "Is it still running?", and the date line ended in
 * a stray "·" when it wrapped on a phone. Runs the real functions over every
 * status, so a new status or a new FAQ line is covered too.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { showsLimitedRun } from '../../src/lib/hero-status-pill.ts';
import { getShowFAQs, generateShowFAQSchema, generateShowSchema, metaVerdictSentence } from '../../src/lib/seo.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const faqs = (over) => getShowFAQs({ id: 'x', slug: 'x', title: 'X', category: 'broadway', type: 'musical', venue: 'Shubert Theatre', status: 'open', ...over });
const text = (over) => faqs(over).map((f) => `${f.question} ${f.answer}`).join('\n');

test('Limited Run shows on every status except closed', () => {
  for (const status of ['open', 'previews', 'upcoming', 'announced']) assert.equal(showsLimitedRun({ limitedRun: true, status }), true, status);
  assert.equal(showsLimitedRun({ limitedRun: true, status: 'closed' }), false);
  assert.equal(showsLimitedRun({ limitedRun: null, status: 'open' }), false);
});

test('nothing renders the raw limitedRun flag without the closed check', () => {
  for (const rel of ['src/components/show-page/ShowHeroRedesign.tsx', 'src/app/show/[slug]/page.tsx']) {
    assert.doesNotMatch(read(rel), /show\.limitedRun\s*&&/, `${rel}: use showsLimitedRun() or <LimitedRunBadge show>`);
  }
});

test('a show that has not opened is never asked about as "still running"', () => {
  for (const status of ['previews', 'upcoming', 'announced']) {
    for (const dates of [{}, { openingDate: '2027-03-04' }, { previewsStartDate: '2027-02-04' }]) {
      assert.doesNotMatch(text({ status, ...dates }), /still running|null|undefined|Previews begin soon/, status);
    }
  }
  assert.match(text({ status: 'open' }), /Is X still running on Broadway\? Yes/);
  assert.match(text({ status: 'closed', closingDate: '2026-01-04' }), /Is X still running on Broadway\? No/);
});

test('the question fits what is known: a date asks "when", no date asks "yet"', () => {
  assert.match(text({ status: 'announced' }), /Is X open on Broadway yet\? Not yet\. X has been announced at Shubert Theatre\. Dates have not been set\./);
  assert.match(text({ status: 'upcoming', openingDate: '2027-03-04' }), /When does X open on Broadway\? X is upcoming at Shubert Theatre\. It opens on March 4, 2027\./);
});

test('every not-yet-open question is one its answer answers, in every market', () => {
  const D = { openingDate: '2027-03-04' }, P = { previewsStartDate: '2027-02-04' };
  for (const category of ['broadway', 'off-broadway', 'west-end', 'off-west-end', 'regional']) {
    for (const status of ['previews', 'upcoming', 'announced']) {
      for (const dates of [{}, D, P, { ...D, ...P }]) {
        const [q] = faqs({ status, category, ...dates }).filter((f) => /^(When do|Is X)/.test(f.question));
        const ctx = `${category} ${status} ${JSON.stringify(dates)}: ${q.question} ${q.answer}`;
        if (/^When does X open/.test(q.question)) assert.match(q.answer, /opens on March 4, 2027/, ctx);
        else if (/^When do X previews begin/.test(q.question)) assert.match(q.answer, /Previews begin February 4, 2027/, ctx);
        else assert.match(q.answer, /^Not yet\./, ctx);
        if (dates.openingDate || dates.previewsStartDate) assert.doesNotMatch(q.answer, /Dates have not been set/, ctx);
      }
    }
  }
});

test('an opera whose label is its venue does not name the venue twice in the question', () => {
  const t = text({ status: 'upcoming', category: 'off-broadway', type: 'opera', genre: 'Opera', venue: 'BAM Harvey Theater' });
  assert.doesNotMatch(t, /Where will X play at /);
});

test('a closed show is never asked "When are you going?"', () => {
  assert.match(read('src/components/show-page/ShowHeroRedesign.tsx'), /watchlistEntry && \(!isClosed \|\| watchlistDate\) && \(\s*<WatchlistPlanCard/);
  assert.match(read('src/components/user/ShowPageWatchlistButton.tsx'), /!isClosed \|\| watchlistEntry\.planned_date/);
});

test('only shows that are performing are "playing" somewhere', () => {
  for (const status of ['upcoming', 'announced']) {
    assert.match(text({ status }), /Where will X play on Broadway\? X will play at Shubert Theatre/);
    assert.doesNotMatch(text({ status }), /is playing at/);
  }
  assert.match(text({ status: 'previews' }), /Where is X playing on Broadway\? X is playing at/);
});

test('the date line puts each dot before its part, where a wrapped line clips it', () => {
  assert.match(read('src/components/show-page/ShowHeroRedesign.tsx'), /<DotSeparatedLine className=\{dateClass\}/);
  const line = read('src/components/show-page/DotSeparatedLine.tsx');
  assert.match(line, /overflow-hidden/);
  // The pull-left must equal the padding that holds the dot, or dots peek out / text is cut.
  assert.match(line, /-ml-2\.5/);
  assert.match(line, /relative pl-2\.5"/);
  assert.match(line, /absolute left-0 w-2\.5/);
});

// BRO-9814: a closed show's "worth seeing?" answer spoke as if tickets were on sale ("Don't miss it").
const SCORES = [95, 78, 68, 58, 40];
const scored = (score) => ({ criticScore: { score, reviewCount: 30, tier1Count: 10, tier2Count: 10 } });
const ADVICE = /Don't miss|will have|skip it|Save your|unless you|if you're|is worth seeing|appeals to you|interests you|don't recommend|earning|on the road/i;

test('a closed show is asked about in the past, with no advice to go, at every score and market', () => {
  for (const category of ['broadway', 'off-broadway', 'west-end', 'off-west-end', 'regional', 'tour']) {
    for (const score of SCORES) {
      const over = { category, status: 'closed', closingDate: '2026-01-04', ...scored(score) };
      const ctx = `${category} ${score}`;
      assert.doesNotMatch(text(over), ADVICE, ctx);
      const q = faqs(over).find((f) => /worth seeing\?/.test(f.question));
      assert.equal(q?.question, 'Was X worth seeing?', ctx);
      assert.match(q.answer, new RegExp(`${score}/100 from 30 reviews.*This ${category === 'tour' ? 'tour' : 'production'} closed on January 4, 2026\\.$`), ctx);
      const inSchema = JSON.stringify(generateShowFAQSchema({ id: 'x', slug: 'x', title: 'X', type: 'musical', venue: 'Shubert Theatre', ...over }));
      assert.ok(inSchema.includes(q.answer), `${ctx}: Google data matches the page`);
    }
  }
  assert.match(text({ status: 'closed', ...scored(95) }), /This production has closed\./);
});

test('a show that is playing keeps the present-tense answer', () => {
  for (const status of ['open', 'previews']) {
    const t = text({ status, ...scored(95) });
    if (status === 'open') assert.match(t, /Is X worth seeing\? Absolutely: .*Don't miss it\./);
    assert.doesNotMatch(t, /Was X worth seeing/);
  }
});

test('the search description speaks of a closed show in the past', () => {
  for (const tier of ['Critical Gold', 'Recommended', 'Worth Seeing', 'Mixed', 'Critical Miss']) {
    const closed = metaVerdictSentence(tier, 'X', 70, 30, true);
    assert.doesNotMatch(closed, /\b(rave|earns|say|is|are|gets)\b/, tier);
    assert.match(metaVerdictSentence(tier, 'X', 70, 30, false), /\b(rave|earns|say|are|gets)\b/, tier);
  }
});

test('the closed answer follows each market\'s Critical Gold line', () => {
  const worth = (category, score) => faqs({ category, status: 'closed', ...scored(score) }).find((f) => /worth seeing/.test(f.question)).answer;
  assert.match(worth('broadway', 83), /^Absolutely, .*rave reviews/);
  assert.match(worth('broadway', 82), /^Yes, /);
  assert.match(worth('west-end', 84), /^Yes, /);
  assert.match(worth('west-end', 85), /^Absolutely, /);
  assert.match(worth('tour', 90), /This tour has closed\.$/);
});

test('a closed show offers no tickets in its Google data, even with old ticket links', () => {
  const schema = (status) => generateShowSchema({ id: 'x', slug: 'x', title: 'X', category: 'broadway', type: 'musical', venue: 'Shubert Theatre', openingDate: '2025-10-01', status, ticketLinks: [{ platform: 'Telecharge', url: 'https://www.telecharge.com/x', priceFrom: 59 }] });
  assert.equal(schema('closed').offers, undefined);
  assert.equal(schema('open').offers?.length, 1);
});
