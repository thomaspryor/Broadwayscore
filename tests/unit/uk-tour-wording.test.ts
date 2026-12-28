// BRO-10023: a UK tour's page never says it is playing at the house it opened in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { marketLabel as diaryMarketLabel, withoutTourTown } from '../../src/lib/diary-show-types';
import { readdirSync, readFileSync } from 'node:fs';
import { generateItemListSchema, generateShowSchema, getShowFAQs, theTitle } from '../../src/lib/seo';
import { getRegionalLabel, getUkTourOpeningHouse } from '../../src/lib/market-utils';
import type { ComputedShow } from '../../src/lib/engine';

const show = (over: Record<string, unknown> = {}) => ({
  id: 'x-uk-tour-regional-2026', slug: 'x-uk-tour-regional-2026', title: 'Example', category: 'regional',
  venue: 'Opera House, Manchester (UK and Ireland Tour)', status: 'open', openingDate: '2026-02-23', closingDate: '2027-01-30', ...over,
}) as unknown as ComputedShow;
const faqText = (s: ComputedShow) => getShowFAQs(s).map((f) => `${f.question} ${f.answer}`).join('\n');

test('an open UK tour is touring, and its opening house is only where it opened', () => {
  const text = faqText(show());
  assert.doesNotMatch(text, /playing at Opera House/);
  assert.doesNotMatch(text, /Tour\)/);
  assert.match(text, /is touring theaters around the UK and Ireland\. The tour opened at Opera House, Manchester on February 23, 2026\./);
});

test('a closed UK tour has ended, it did not "play at" one house', () => {
  const text = faqText(show({ status: 'closed', closingDate: '2026-07-05' }));
  assert.match(text, /No, the Example UK tour has ended\. It closed on July 5, 2026\./);
  assert.doesNotMatch(text, /It played at/);
});

test('a UK regional house keeps its own wording', () => {
  const text = faqText(show({ venue: 'Leeds Playhouse, Leeds' }));
  assert.match(text, /is playing at Leeds Playhouse, Leeds/);
  assert.equal(getUkTourOpeningHouse(show({ venue: 'Leeds Playhouse, Leeds' })), undefined);
});

test('search data gives a tour no single theater, and labels read UK Tour', () => {
  const schema = generateShowSchema(show()) as { location: { '@type': string; name: string }; organizer?: unknown };
  assert.equal(schema.location['@type'], 'Place');
  assert.equal(schema.location.name, 'UK Tour');
  assert.equal(schema.organizer, undefined);
  assert.equal(getRegionalLabel(show()), 'UK Tour');
  assert.equal(getUkTourOpeningHouse(show()), 'Opera House, Manchester');
});

test('a list of shows gives a tour no single theater either', () => {
  const list = (venue: string) => (generateItemListSchema([
    { name: 'Example', url: 'https://example.com/show/x', category: 'regional', venue, status: 'open', startDate: '2026-02-23' },
  ], 'List') as unknown as { itemListElement: { item: { location: { '@type': string; name: string } } }[] }).itemListElement[0].item.location;
  assert.equal(list('Opera House, Manchester (UK Tour)')['@type'], 'Place');
  assert.equal(list('Opera House, Manchester (UK Tour)').name, 'UK Tour');
  assert.equal(list('Leeds Playhouse, Leeds')['@type'], 'PerformingArtsTheater');
});

test('a tour still in previews opens later, and one with no house on file names none', () => {
  assert.match(faqText(show({ status: 'previews', openingDate: '2027-02-23' })), /The tour opens at Opera House, Manchester on February 23, 2027/);
  const none = faqText(show({ venue: '(UK Tour)' }));
  assert.doesNotMatch(none, /undefined/);
  assert.match(none, /is touring theaters around the UK\./);
});

test('every place the show page words a regional show asks whether it is a tour first', () => {
  const src = (f: string) => readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');
  const page = src('src/app/show/[slug]/page.tsx');
  const fold = src('src/components/show-page/ShowPageBelowFold.tsx');
  const trust = src('src/components/show-page/ShowTrustLines.tsx');
  assert.match(page, /isUkTour\(show\) \|\| isTourMeta \? ` \$\{label\} on tour\.`/);
  assert.match(page, /isUkTour\(show\) \? 'UK Tour' : 'Regional'/);
  assert.match(fold, /isUkTour\(show\) \? 'on tour'/);
  assert.match(fold, /'Opens at' : 'Opened at'/);
  assert.match(trust, /isUkTour\(show\) \? 'UK tour'/);
  assert.match(trust, /isUkTour\(show\) \? ': a touring production/);
  for (const f of ['src/app/show/[slug]/page.tsx', 'src/components/show-page/ShowHeroRedesign.tsx', 'src/components/show-cards/ShowListCard.tsx']) {
    assert.match(src(f), /<CategoryBadge category=\{(show\.)?category\}[^>]*ukTour=\{isUkTour\(show\)\}/, f);
  }
});

// 2026-12-27: Hamilton's page listed its UK tour as "Regional · 2023–25" under Other Productions, because the
// label was asked for without the venue, and only the venue says a regional show is a tour. Every caller in src
// passes it, except these, which only ever list Broadway or London shows.
const NO_REGIONAL_SHOWS = new Set([
  ...['rush', 'lotteries', 'standing-room', 'best-value'].flatMap(p => [`src/app/${p}/page.tsx`, `src/app/west-end/${p}/page.tsx`]),
  'src/app/nvp/NVPClient.tsx',
  'src/components/show-page/WhereItRanks.tsx',
]);
test('every list that can hold a tour passes the venue when it asks for a market label', () => {
  const root = new URL('../../', import.meta.url);
  let checked = 0;
  for (const rel of readdirSync(new URL('src/', root), { recursive: true }) as string[]) {
    const f = `src/${rel}`;
    if (!/\.tsx$/.test(f) || NO_REGIONAL_SHOWS.has(f)) continue;
    const body = readFileSync(new URL(f.split('/').map(encodeURIComponent).join('/'), root), 'utf8');
    for (const m of body.matchAll(/getMarketLabel\(([^)]*)\)/g)) {
      checked++;
      // The import list asks without a venue only for the four fixed markets, in its own switch case.
      if (f.endsWith('ImportShows.tsx') && m[1] === 's.category') continue;
      assert.match(m[1], /,\s*\w+\.venue$/, `${f}: ${m[0]}`);
    }
  }
  assert.ok(checked >= 7, `only ${checked} calls found`);
  const imp = readFileSync(new URL('src/app/my-shows/ImportShows.tsx', root), 'utf8');
  assert.match(imp, /s\.city \|\| diaryMarketLabel\(s\.category \?\? null, s\.venue\)/);
});

test('a show known only from diaries gets its real market, from the category and the venue', () => {
  assert.equal(diaryMarketLabel('tour', 'North American Tour'), 'Tour');
  assert.equal(diaryMarketLabel('regional', 'Theatre Royal, Windsor (UK Tour)'), 'UK Tour');
  assert.equal(diaryMarketLabel('regional', 'Arena Stage, Washington, DC'), 'Regional');
  assert.equal(diaryMarketLabel('off-west-end', 'Arcola Theatre'), 'Off-West End');
  // Cats (1982, Winter Garden) and 1,068 other Broadway shows read "Regional" here.
  assert.equal(diaryMarketLabel('broadway', 'Winter Garden Theatre'), 'Broadway');
  assert.equal(diaryMarketLabel('off-broadway'), 'Off-Broadway');
  assert.equal(diaryMarketLabel('west-end'), 'West End');
  assert.equal(diaryMarketLabel('uk-regional', 'Lyceum Theatre'), 'Regional (UK)');
  assert.equal(diaryMarketLabel(null), 'Regional');
  for (const venue of ['UK TOUR', 'Tour - Mayflower Theatre', 'Marlowe Theatre (tour)']) {
    assert.equal(diaryMarketLabel('uk-regional', venue), 'UK Tour', venue);
    assert.equal(withoutTourTown({ category: 'uk-regional', venue, city: 'Bristol' } as { category: string; venue: string; city: string | null })?.city, null, venue);
  }
  assert.equal(withoutTourTown({ category: 'uk-regional', venue: 'Bristol Old Vic', city: 'Bristol' } as { category: string; venue: string; city: string | null })?.city, 'Bristol');
  const client = readFileSync(new URL('../../src/app/diary-show/[id]/DiaryShowClient.tsx', import.meta.url), 'utf8');
  assert.match(client, /marketLabel\(show\.category, show\.venue\)/);
});

// Live on Dec 28, 2026: "No, the The Car Man UK tour has ended."
test('a title that starts with "The" does not get a second "the"', () => {
  assert.match(faqText(show({ title: 'The Car Man', status: 'closed' })), /No, the Car Man UK tour has ended/);
  const national = { ...show({ title: 'The Outsiders', category: 'tour', venue: 'North American Tour', criticScore: { score: 90, reviewCount: 9 } }) } as ComputedShow;
  const leg = { venue: 'Orpheum', city: 'Omaha', start: '2026-12-20', end: '2026-12-30' };
  const text = getShowFAQs(national, null, { now: leg, next: leg } as never).map((f) => `${f.question} ${f.answer}`).join('\n');
  assert.match(text, /The Outsiders national tour is playing/);
  assert.match(text, /the Outsiders national tour/);
  assert.doesNotMatch(text, /the The/i);
  assert.equal(theTitle('Hamilton'), 'the Hamilton');
  assert.equal(theTitle('Theatre People'), 'the Theatre People');
  // Any new sentence of this shape goes through theTitle().
  assert.doesNotMatch(readFileSync(new URL('../../src/lib/seo.ts', import.meta.url), 'utf8'), /\bthe \$\{show\.title\}/i);
});
