// BRO-8324 (owner decision 2026-11-25, option A): reviews of preview performances count.
// The anticipatory ingest gate used to reject any review dated more than 2 days before
// openingDate, so Rolandcat's Afronauts review (Nov 17, previews started Nov 14) was
// dropped while Monstagigz's (Nov 15) was counted. These tests pin the gate and make
// sure every caller passes previewsStartDate, so the gate and its re-checks agree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { isAnticipatoryPreviewPost, PREVIEW_START_MAX_LEAD_DAYS, isReviewSlugUrl, venueTokens, textNamesVenue } = require('./content-filters.js');

const WE = { category: 'west-end', previewsStartDate: '2026-11-14' };
const OPEN = '2026-11-23';

test('Afronauts: a review during previews is not anticipatory (Rolandcat, Nov 17)', () => {
  assert.equal(isAnticipatoryPreviewPost('2026-11-17', OPEN, 'rolandcat', WE).rejected, false);
});

test('Afronauts: Monstagigz and Rolandcat get the same verdict', () => {
  const a = isAnticipatoryPreviewPost('2026-11-15', OPEN, 'monstagigz', WE).rejected;
  const b = isAnticipatoryPreviewPost('2026-11-17', OPEN, 'rolandcat', WE).rejected;
  assert.equal(a, b);
});

test('a post dated before the first preview is still rejected', () => {
  const r = isAnticipatoryPreviewPost('2026-11-10', OPEN, 'rolandcat', WE);
  assert.equal(r.rejected, true);
  assert.equal(r.daysBeforeOpening, 13);
});

test('without previewsStartDate the old 2-day grace still applies (no behavior change)', () => {
  assert.equal(isAnticipatoryPreviewPost('2026-11-17', OPEN, 'rolandcat', { category: 'west-end' }).rejected, true);
  assert.equal(isAnticipatoryPreviewPost('2026-11-21', OPEN, 'rolandcat', { category: 'west-end' }).rejected, false);
});

test('preview-heavy outlets keep the strict gate even after previews start', () => {
  const r = isAnticipatoryPreviewPost('2026-11-17', OPEN, 'frontmezzjunkies', WE);
  assert.equal(r.rejected, true);
  assert.equal(r.outletCategory, 'preview-heavy');
});

test('a previewsStartDate far before opening (interrupted run) is ignored', () => {
  const lead = PREVIEW_START_MAX_LEAD_DAYS + 40;
  const ps = new Date(Date.parse(OPEN) - lead * 86400000).toISOString().slice(0, 10);
  const mid = new Date(Date.parse(OPEN) - (lead - 10) * 86400000).toISOString().slice(0, 10);
  assert.equal(isAnticipatoryPreviewPost(mid, OPEN, 'rolandcat', { category: 'west-end', previewsStartDate: ps }).rejected, true);
});

test('a previewsStartDate after openingDate or unparseable is ignored', () => {
  assert.equal(isAnticipatoryPreviewPost('2026-11-17', OPEN, 'x', { category: 'west-end', previewsStartDate: '2026-12-01' }).rejected, true);
  assert.equal(isAnticipatoryPreviewPost('2026-11-17', OPEN, 'x', { category: 'west-end', previewsStartDate: 'nonsense' }).rejected, true);
});

test('humanReviewedEarlyPublish still bypasses everything', () => {
  assert.equal(isAnticipatoryPreviewPost('2026-01-01', OPEN, 'x', { ...WE, humanReviewedEarlyPublish: true }).rejected, false);
});

test('rejection reason names the first preview when the cutoff was lowered', () => {
  const r = isAnticipatoryPreviewPost('2026-11-10', OPEN, 'rolandcat', WE);
  assert.match(r.reason, /before the first preview \(2026-11-14\)/);
});

test('an explicit graceDays override is not lowered by previewsStartDate', () => {
  assert.equal(isAnticipatoryPreviewPost('2026-11-17', OPEN, 'rolandcat', { ...WE, graceDays: 2 }).rejected, true);
});

test('boundaries: first preview day accepted, day before rejected', () => {
  assert.equal(isAnticipatoryPreviewPost('2026-11-14', OPEN, 'x', WE).rejected, false);
  assert.equal(isAnticipatoryPreviewPost('2026-11-13', OPEN, 'x', WE).rejected, true);
});

test('lead of exactly the max is honoured, one more day is ignored', () => {
  const day = (n) => new Date(Date.parse(OPEN) - n * 86400000).toISOString().slice(0, 10);
  const at = { category: 'west-end', previewsStartDate: day(PREVIEW_START_MAX_LEAD_DAYS) };
  const over = { category: 'west-end', previewsStartDate: day(PREVIEW_START_MAX_LEAD_DAYS + 1) };
  assert.equal(isAnticipatoryPreviewPost(day(PREVIEW_START_MAX_LEAD_DAYS - 1), OPEN, 'x', at).rejected, false);
  assert.equal(isAnticipatoryPreviewPost(day(PREVIEW_START_MAX_LEAD_DAYS - 1), OPEN, 'x', over).rejected, true);
});

test('off-west-end keeps its 14-day grace when previews started later than that', () => {
  const o = { category: 'off-west-end', previewsStartDate: '2026-11-13' }; // 10d before opening
  assert.equal(isAnticipatoryPreviewPost('2026-11-11', OPEN, 'x', o).rejected, false); // 12d, inside 14d grace
  assert.equal(isAnticipatoryPreviewPost('2026-11-03', OPEN, 'x', o).rejected, true); // 20d
});

// BRO-8471: regional opening dates are mostly review-seeded and run late, and regional
// houses have no embargo cadence, so regional gets the 14-day off-Broadway grace.
const BAT_BOY = 'https://stageandcinema.com/2026/10/04/bat-boy-musical-umbrella-stage-review';
const UMBRELLA = { showVenue: 'Umbrella Arts, Concord, MA', text: 'The Umbrella Stage Company in Concord opens its season with Bat Boy.' };
test('regional: a review-slug page 8 days before a review-seeded opening is accepted (Bat Boy, Umbrella Stage)', () => {
  const r = isAnticipatoryPreviewPost('2026-10-05', '2026-10-13', 'stageandcinema', { category: 'regional', url: BAT_BOY, ...UMBRELLA });
  assert.equal(r.rejected, false);
  // Same input under the Broadway default is still rejected: the change is category-scoped.
  assert.equal(isAnticipatoryPreviewPost('2026-10-05', '2026-10-13', 'stageandcinema', { category: 'broadway', url: BAT_BOY, ...UMBRELLA }).rejected, true);
});

test('regional: announcement and preview pages keep the 2-day gate', () => {
  for (const url of [
    'https://picturethispost.com/american-repertory-theater-presents-1972-preview/',
    'https://operawire.com/boston-lyric-opera-to-present-a-streetcar-named-desire',
    'https://manchestersfinest.com/events/king-lear-at-the-royal-exchange-theatre/',
    undefined, // no url: the safe default
  ]) {
    assert.equal(isAnticipatoryPreviewPost('2026-10-05', '2026-10-13', 'x', { category: 'regional', url, ...UMBRELLA }).rejected, true, String(url));
  }
});

test('regional: past the 14-day grace is still rejected, and preview-heavy outlets stay strict', () => {
  assert.equal(isAnticipatoryPreviewPost('2026-09-20', '2026-10-13', 'x', { category: 'regional', url: BAT_BOY, ...UMBRELLA }).rejected, true); // 23d
  assert.equal(isAnticipatoryPreviewPost('2026-10-12', '2026-10-13', 'frontmezzjunkies', { category: 'regional', url: BAT_BOY, ...UMBRELLA }).rejected, true);
});

test('regional: an early review of ANOTHER production (text never names the venue or town) is rejected', () => {
  // nuvo's Actors Theatre of Indiana Little Shop, filed under the Biograph (Chicago) row.
  const o = { category: 'regional', url: 'https://www.nuvo.net/arts/review-atis-little-shop-of-horrors/article_1.html',
    showVenue: 'Biograph Theatre, Chicago, IL', text: 'Actors Theatre of Indiana stages a lively Little Shop in Carmel.' };
  assert.equal(isAnticipatoryPreviewPost('2026-10-29', '2026-11-09', 'nuvo', o).rejected, true);
  assert.equal(isAnticipatoryPreviewPost('2026-10-29', '2026-11-09', 'nuvo', { ...o, text: undefined }).rejected, true);
});

test('isReviewSlugUrl: review/reviews/critic count, preview does not', () => {
  assert.equal(isReviewSlugUrl('https://thirdcoastreview.com/2022/07/16/review-haven-get-out-alive/'), true);
  assert.equal(isReviewSlugUrl('https://www.chicagotribune.com/entertainment/theater/reviews/ct-ent-x'), true);
  assert.equal(isReviewSlugUrl('https://www.broadwayworld.com/chicago/article/Review-Shattered-Globe'), true);
  assert.equal(isReviewSlugUrl('https://x.com/previews/thing'), false);
  assert.equal(isReviewSlugUrl('https://x.com/a-new-production-preview'), false);
  assert.equal(isReviewSlugUrl(null), false);
});

test('isReviewSlugUrl: a preview path, a query string or an events page is not a review page', () => {
  for (const u of ['https://x.com/preview-review-of-x', 'https://x.com/theatre-reviews/previews/x',
    'https://x.com/preview/reviews/a', 'https://x.com/whats-new?q=review', 'https://x.com/events/review-night/',
    'https://x.com/tickets/the-review-musical/']) assert.equal(isReviewSlugUrl(u), false, u);
  assert.equal(isReviewSlugUrl('https://x.com/reviews/bat-boy?p=1'), true);
});

test('textNamesVenue: the town alone does not count, the house name does', () => {
  const v = 'Umbrella Arts, Concord, MA';
  assert.equal(textNamesVenue('Another company in Concord stages it too.', v), false);
  assert.equal(textNamesVenue("Umbrella Stage's new season opens strong.", v), true);
  assert.deepEqual(venueTokens(v, { nameOnly: true }), ['Umbrella']);
  assert.deepEqual(venueTokens('Lyric Stage - Boston', { nameOnly: true }), ['Lyric']);
});

test('textNamesVenue: accents fold, hyphenated names split, object and null venues', () => {
  assert.equal(textNamesVenue('An evening at the Cafe Theatre', 'Café Théâtre, Montréal'), true);
  assert.equal(textNamesVenue('An evening at the Café Théâtre', 'Cafe Theatre, Montreal'), true);
  assert.equal(textNamesVenue('Mixed Blood stages a revival', 'Mixed-Blood Theatre, Minneapolis, MN'), true);
  assert.equal(textNamesVenue('The Umbrella stage', { name: 'Umbrella Arts, Concord, MA' }), true);
  assert.equal(textNamesVenue('The Umbrella stage', null), false);
  assert.equal(textNamesVenue('The Umbrella stage', { city: 'Concord' }), false);
});

test('textNamesVenue (BRO-8493): a common single-word house needs proper-noun form plus a house word or the town', () => {
  const court = 'Court Theatre, Chicago, IL';
  assert.equal(textNamesVenue('The court ruled the victory was fair.', court), false);
  assert.equal(textNamesVenue('Court of public opinion weighs in on the revival.', court), false);
  assert.equal(textNamesVenue('A court theatre in Boston staged it.', court), false);
  assert.equal(textNamesVenue('Revival at Court Theatre runs through June.', court), true);
  assert.equal(textNamesVenue('Court opens in Chicago this fall.', court), true);
  const vic = 'Victory Theatre, Burbank, CA';
  assert.equal(textNamesVenue('A victory for the cast.', vic), false);
  assert.equal(textNamesVenue('Victory lap in Boston.', vic), false);
  assert.equal(textNamesVenue('Victory Theatre presents it.', vic), true);
  const alliance = 'Alliance Theatre, Atlanta, GA';
  assert.equal(textNamesVenue('An alliance of players, the Signature moment.', alliance), false);
  assert.equal(textNamesVenue('At the Alliance Stage now.', alliance), true);
  assert.equal(textNamesVenue('The Supreme Court ruled. ' + 'x '.repeat(200) + 'Weather in Chicago.', court), false);
  assert.equal(textNamesVenue('COURT THEATRE REVIEW', court), true);
  assert.equal(textNamesVenue('Revival at Court Theatre', 'COURT THEATRE, CHICAGO, IL'), true);
  assert.equal(textNamesVenue('The floor of the Crucible is covered in dirt.', 'Crucible Theatre, Sheffield'), true);
  assert.equal(textNamesVenue('Premiere at The Old Globe tonight.', 'The Old Globe (Shiley Stage), San Diego, CA'), true);
  assert.equal(textNamesVenue('The Supreme Court heard it. The court ruled.', court), false);
  assert.equal(textNamesVenue('It plays at TimeLine until June.', 'TimeLine Theatre Company, Chicago, IL'), true);
  assert.equal(textNamesVenue('Heard at the Supreme Court. Next in the Supreme Court too.', court), false);
  assert.equal(textNamesVenue('He lives in Alliance, Ohio, near Victory Road.', alliance), false);
  assert.equal(textNamesVenue('Adjourned.\nCourt was adjourned. "Court is in session."', court), false);
  assert.equal(textNamesVenue('Seen at the Goodman last night.', 'Goodman Theatre, Chicago, IL'), true);
  assert.equal(textNamesVenue('Theatre West opens', 'Theatre West, Los Angeles, CA'), true);
});

test('venueTokens drops generic words and state codes', () => {
  assert.deepEqual(venueTokens('Umbrella Arts, Concord, MA'), ['Umbrella', 'Concord']);
  assert.deepEqual(venueTokens({ name: 'The Theatre at Center Stage' }), []);
  assert.equal(textNamesVenue('no house named here', 'The Theatre at Center Stage'), false);
  // short names need the whole name (BRO-8471: Theater Wit, The Den Theatre)
  assert.equal(textNamesVenue('at Theater Wit through June', 'Theater Wit, Chicago, IL'), true);
  assert.equal(textNamesVenue('at The Den Theatre', 'The Den Theatre, Chicago, IL'), true);
  assert.equal(textNamesVenue('a wit and a den in Chicago', 'Theater Wit, Chicago, IL'), false);
  assert.equal(textNamesVenue('the theatre', 'Theatre, Chicago'), false);
});

// Class guard: any caller that forgets previewsStartDate would re-reject (or re-flag on
// rebuild) the reviews this gate now admits. Scan every non-test caller. The two page
// classifiers (non-review-url-patterns, reddit-review-judge) opt out on purpose and say so
// with a BRO-8324-STRICT marker.
test('every isAnticipatoryPreviewPost caller passes previewsStartDate', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const files = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(js|cjs|mjs)$/.test(e.name) && !/\.test\./.test(e.name)) files.push(p);
    }
  })(root);
  const offenders = [];
  const urlOffenders = [];
  const orderOffenders = [];
  let calls = 0;
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    if (f.endsWith('content-filters.js')) continue; // the definition
    const re = /isAnticipatoryPreviewPost\(/g;
    let m;
    while ((m = re.exec(src))) {
      const before = src.slice(Math.max(0, m.index - 3), m.index);
      if (/function\s*$/.test(src.slice(Math.max(0, m.index - 20), m.index))) continue;
      // skip comment mentions: line starts with // or *
      const lineStart = src.lastIndexOf('\n', m.index) + 1;
      if (/^\s*(\/\/|\*|\/\*)/.test(src.slice(lineStart, m.index))) continue;
      calls++;
      const window = src.slice(m.index, m.index + 900);
      if (!/previewsStartDate|BRO-8324-STRICT/.test(window)) offenders.push(`${path.relative(root, f)}:${src.slice(0, m.index).split('\n').length}`);
      // BRO-8471: an eligibility caller (not a STRICT page classifier) must pass the page url, or
      // regional review pages silently fall back to the 2-day rule there.
      else if (!/BRO-8324-STRICT/.test(window) && !(/\burl:/.test(window) && /\btext:/.test(window) && /\bshowVenue\b/.test(window))) urlOffenders.push(`${path.relative(root, f)}:${src.slice(0, m.index).split('\n').length}`);
      // The current body comes first everywhere: if rebuild read the parked wrongFullText
      // first, an old wrong-production body naming the venue could clear a flag that
      // collect, reading the current fullText, would keep (BRO-8471 review).
      else if (!/BRO-8324-STRICT/.test(window) && !/\btext:\s*[\w?.]*?\bfullText\b/.test(window)) orderOffenders.push(`${path.relative(root, f)}:${src.slice(0, m.index).split('\n').length}`);
    }
  }
  assert.ok(calls >= 5, `expected to find the known callers, found ${calls}`);
  assert.deepEqual(offenders, [], `callers missing previewsStartDate (or a BRO-8324-STRICT marker): ${offenders.join(', ')}`);
  assert.deepEqual(urlOffenders, [], `eligibility callers missing url/text/venue (BRO-8471): ${urlOffenders.join(', ')}`);
  assert.deepEqual(orderOffenders, [], `callers must pass text: <x>.fullText || <x>.wrongFullText (BRO-8471): ${orderOffenders.join(', ')}`);
});
