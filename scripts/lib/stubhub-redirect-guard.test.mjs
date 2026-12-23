// BRO-8716: StubHub price refresh. A redirected stored link must be judged by
// the StubHub guard (no paid-provider cascade), a link or page for another act
// must be refused, and the price must come only from this show's city,
// currency and real performances (not parking, not other productions).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  slugMatchesTitle, classifyStubhubPage, extractShowPrice, parseStubhubEventUrl,
} = require('./stubhub-redirect-guard.js');

const page = ({ canonical, events = [] }) => `<html><head>
${canonical ? `<link rel="canonical" href="${canonical}">` : ''}
<script type="application/ld+json">${JSON.stringify({ '@context': 'http://schema.org', '@graph': events })}</script>
</head><body>${'x'.repeat(1200)}</body></html>`;

const ev = (name, city, low, { type = 'TheaterEvent', currency = 'USD', venue = 'Some Theatre' } = {}) => ({
  '@type': type,
  name,
  location: { '@type': 'Place', name: venue, address: { addressLocality: city } },
  offers: low == null ? undefined : { '@type': 'AggregateOffer', priceCurrency: currency, lowPrice: low },
});

test('a stored link for a different act is refused before any fetch (oliver-hazard for "Oliver!")', () => {
  const url = 'https://www.stubhub.com/oliver-hazard-tickets/performer/100276382/london-city/4031';
  assert.equal(slugMatchesTitle(url, 'Oliver!'), false);
  assert.equal(classifyStubhubPage({ storedUrl: url, title: 'Oliver!', html: '' }).verdict, 'stored-link-other-act');
});

test('real show slugs match their titles (generic words like the/musical/tickets ignored)', () => {
  for (const [url, title] of [
    ['https://www.stubhub.com/juliet-tickets/category/50030115', '& Juliet'],
    ['https://www.stubhub.com/jaja-s-african-hair-braiding-tickets/performer/150099007/london-city/4031', "Jaja's African Hair Braiding"],
    ['https://www.stubhub.com/the-mousetrap-london-tickets/performer/712207', 'The Mousetrap'],
    ['https://www.stubhub.com/stranger-things-the-first-shadow-tickets/performer/150063590', 'Stranger Things: The First Shadow'],
    ['https://www.stubhub.com/mamma-mia-the-musical-tickets/grouping/43394', 'Mamma Mia!'],
  ]) assert.equal(slugMatchesTitle(url, title), true, url);
});

test('a same-show redirect (dropped city suffix, grouping page) is accepted as one fetch', () => {
  const stored = 'https://www.stubhub.com/wicked-the-musical-tickets/performer/150289950/london-city/4031';
  const html = page({ canonical: 'https://www.stubhub.com/wicked-the-musical-tickets/grouping/43992/london-city/4031' });
  const v = classifyStubhubPage({ storedUrl: stored, title: 'Wicked', html });
  assert.equal(v.ok, true);
  assert.equal(v.verdict, 'redirect-same-show');
});

test('a redirect to another act is refused (just-in-time -> just-in-time-oldies)', () => {
  const stored = 'https://www.stubhub.com/just-in-time-tickets/performer/150427956';
  const html = page({ canonical: 'https://www.stubhub.com/just-in-time-oldies-tickets/performer/150281261' });
  const v = classifyStubhubPage({ storedUrl: stored, title: 'Just in Time', html });
  assert.equal(v.ok, false);
  assert.equal(v.verdict, 'other-act');
});

test('a redirect off the event pages (search, home) is refused', () => {
  const stored = 'https://www.stubhub.com/hadestown-tickets/performer/1504051';
  const v = classifyStubhubPage({ storedUrl: stored, title: 'Hadestown', html: page({ canonical: 'https://www.stubhub.com/' }) });
  assert.equal(v.verdict, 'not-event-page');
  assert.equal(v.ok, false);
});

test('price ignores parking passes and other cities (Phantom London was a Kansas City parking pass)', () => {
  const html = page({ events: [
    ev('The Phantom of the Opera', 'Kansas City', 17.52),
    ev('PARKING PASSES ONLY The Phantom of the Opera', 'Kansas City', 9.4),
    ev('The Phantom of the Opera', 'London', null),
  ] });
  const r = extractShowPrice(html, 'west-end', "His Majesty's Theatre");
  assert.equal(r.price, null);
  assert.equal(r.reason, 'no-priced-event');
});

test('Broadway price is the lowest New York performance, not Oslo or parking', () => {
  const html = page({ events: [
    ev('Chicago The Musical', 'New York', 113.84),
    ev('PARKING PASSES ONLY Chicago The Musical', 'New York', 20),
    ev('Chicago', 'Oslo', 95.06),
    ev('Chicago The Musical', 'New York', 135.28),
  ] });
  assert.equal(extractShowPrice(html, 'broadway', 'Ambassador Theatre').price, 114);
});

test('a West End price must be GBP: a USD figure is never shown under a pound sign', () => {
  const usd = page({ events: [ev('Matilda the Musical', 'London', 215.75)] });
  assert.equal(extractShowPrice(usd, 'west-end', 'Cambridge Theatre').reason, 'wrong-currency');
  const gbp = page({ events: [ev('Matilda the Musical', 'London', 215.62, { currency: 'GBP' })] });
  assert.equal(extractShowPrice(gbp, 'west-end', 'Cambridge Theatre').price, 216);
});

test('a music event counts only at the show venue (ABBA Voyage yes, The Devil Wears Prada band no)', () => {
  const abba = page({ events: [ev('ABBA Voyage', 'London', 95, { type: 'MusicEvent', currency: 'GBP', venue: 'ABBA Arena' })] });
  assert.equal(extractShowPrice(abba, 'west-end', 'ABBA Arena').price, 95);
  const band = page({ events: [ev('THE DEVIL WEARS PRADA with special guests', 'London', 40, { type: 'MusicEvent', currency: 'GBP', venue: 'O2 Academy Brixton' })] });
  assert.equal(extractShowPrice(band, 'west-end', 'Dominion Theatre').price, null);
});

test('parseStubhubEventUrl rejects search pages and other hosts', () => {
  assert.equal(parseStubhubEventUrl('https://www.stubhub.com/search?q=Hamilton'), null);
  assert.equal(parseStubhubEventUrl('https://example.com/x-tickets/performer/1'), null);
  assert.equal(parseStubhubEventUrl('https://www.stubhub.com/six-the-musical-tickets/grouping/50022276').kind, 'grouping');
});

test('the price script fetches once and judges with this guard (no url_mismatch provider cascade)', () => {
  const src = readFileSync(new URL('../enrich-stubhub-prices.js', import.meta.url), 'utf8');
  assert.match(src, /fetchPage\(shLink\.url, \{ \.\.\.STUBHUB_FETCH_OPTIONS \}\)/);
  assert.equal(require('./stubhub-redirect-guard.js').STUBHUB_FETCH_OPTIONS.skipVerify, true, 'fetch must skip the generic url_mismatch guard that cascades to paid providers');
  assert.match(src, /classifyStubhubPage\(/);
  assert.match(src, /extractShowPrice\(html, show\.market, show\.venue\)/);
  assert.doesNotMatch(src, /"lowPrice"\[:\\s\]/, 'the any-event minimum price rule must not come back');
});

test('a page listing only another act\'s music events is another act (The Devil Wears Prada band)', () => {
  const html = page({ events: [ev('THE DEVIL WEARS PRADA with special guests FUTURE PALACE', 'Newstead', null, { type: 'MusicEvent', venue: 'The Triffid' })] });
  assert.equal(extractShowPrice(html, 'west-end', 'Dominion Theatre').reason, 'other-act-events');
});

test('the price script replaces a wrong link with a StubHub search, never re-fetching it', () => {
  const src = readFileSync(new URL('../enrich-stubhub-prices.js', import.meta.url), 'utf8');
  assert.match(src, /link\.url = stubhubSearchUrl\(show\.title\)/);
  assert.match(src, /reason === 'other-act-events'/);
  assert.doesNotMatch(src, /other-act-events[\s\S]{0,400}repairWrongLink\(/, 'a tour-only music page must not rewrite the link');
  const { stubhubSearchUrl } = require('./stubhub-redirect-guard.js');
  assert.equal(stubhubSearchUrl('Oliver!'), 'https://www.stubhub.com/search?q=Oliver!');
  // The repaired link is a search page, which the script never prices or fetches again.
  assert.match(src, /stubhub\\\.com\\\/search\\b/);
});

test('a slug with part/edition words still matches its title (no unattended rewrite of a good link)', () => {
  assert.equal(slugMatchesTitle('https://www.stubhub.com/harry-potter-and-the-cursed-child-parts-one-and-two-tickets/performer/1', 'Harry Potter and the Cursed Child'), true);
});

test('only deterministic evidence repairs a link; a failed or soft-blocked page and a no-price day keep link and price', () => {
  const src = readFileSync(new URL('../enrich-stubhub-prices.js', import.meta.url), 'utf8');
  // not-event-page (home/queue/error page) must not rewrite the link
  assert.match(src, /if \(verdict\.verdict === 'other-act'\) repairWrongLink\(/);
  // only clearsStoredPrice() clears a stored price: a currency mismatch, or a
  // West End page with no GBP price (never re-set, so no night-to-night flapping)
  assert.match(src, /const clearable = clearsStoredPrice\(show\.market, reason\) && shLink\.priceFrom != null;/);
  // a bounded number of rewrites per run
  assert.match(src, /const MAX_REPAIRS_PER_RUN = \d+;/);
});

test('an apostrophe title matches either slug spelling (hells-kitchen, hell-s-kitchen)', () => {
  for (const slug of ['hells-kitchen', 'hell-s-kitchen']) {
    assert.equal(slugMatchesTitle(`https://www.stubhub.com/${slug}-tickets/performer/1`, "Hell's Kitchen"), true, slug);
  }
});

test('a West End offer with no currency is not shown under a pound sign; an array @type still counts', () => {
  const noCur = page({ events: [{ ...ev('Matilda', 'London', 50), offers: { lowPrice: 50 } }] });
  assert.equal(extractShowPrice(noCur, 'west-end', 'Cambridge Theatre').price, null);
  const bw = page({ events: [{ ...ev('Chicago', 'New York', 80), '@type': ['TheaterEvent', 'Event'], offers: { lowPrice: 80 } }] });
  assert.equal(extractShowPrice(bw, 'broadway', 'Ambassador Theatre').price, 80);
});

test('a recycled performer id serving another act is refused even with the same id', () => {
  const stored = 'https://www.stubhub.com/hadestown-tickets/performer/1504051';
  const html = page({ canonical: 'https://www.stubhub.com/some-band-tickets/performer/1504051' });
  assert.equal(classifyStubhubPage({ storedUrl: stored, title: 'Hadestown', html }).verdict, 'other-act');
});

// ── Budget reach + redirect write-back (BRO-8716 follow-up) ──
const guard = require('./stubhub-redirect-guard.js');

test('the nightly fetch uses two tiers (Scrapingdog, then Bright Data), never Playwright, and its worst case fits the start threshold', () => {
  assert.deepEqual(guard.STUBHUB_FETCH_TIERS, ['scrapingdog', 'brightdata']); // BRO-9801: prepaid first
  // A 4-min budget must leave real time for starting shows, not 1.5 min.
  assert.ok(guard.MIN_REMAINING_MS_TO_START <= 120_000, `threshold ${guard.MIN_REMAINING_MS_TO_START}ms`);
  const src = readFileSync(new URL('../enrich-stubhub-prices.js', import.meta.url), 'utf8');
  assert.match(src, /fetchPage\(shLink\.url, \{ \.\.\.STUBHUB_FETCH_OPTIONS \}\)/);
  // BRO-9801: one Scrapingdog attempt (45s) + Bright Data (45s) fits the deadline; two SD attempts would not.
  assert.deepEqual({ ...guard.STUBHUB_FETCH_OPTIONS }, { skipVerify: true, tiers: ['scrapingdog', 'brightdata'], sdMaxAttempts: 1 });
  assert.ok(guard.FETCH_DEADLINE_MS >= 2 * 45_000);
  assert.doesNotMatch(src, /const MIN_REMAINING_MS_TO_START\s*=/, 'script must use the lib threshold');
  // One show at a time reached 5-7 shows when Bright Data took 20-40s a page.
  const conc = Number(src.match(/const CONCURRENCY = (\d+);/)?.[1]);
  assert.ok(conc >= 2 && conc <= 4, `CONCURRENCY ${conc}`);
  assert.match(src, /Promise\.all\(Array\.from\(\{ length: CONCURRENCY \}, worker\)\)/);
});

test('a same-show redirect is written back to the served page so the next run skips the slow redirect', () => {
  const v = classifyStubhubPage({
    storedUrl: 'https://www.stubhub.com/mamma-mia-tickets/performer/150575167/london-city/4030',
    title: 'Mamma Mia!',
    html: page({ canonical: 'https://www.stubhub.com/mamma-mia-the-musical-tickets/grouping/43394/' }),
  });
  assert.equal(v.verdict, 'redirect-same-show');
  assert.equal(guard.redirectRewrite(v, 'no-priced-event'), 'https://www.stubhub.com/mamma-mia-the-musical-tickets/grouping/43394');
  // host and query are kept as served
  const uk = classifyStubhubPage({
    storedUrl: 'https://www.stubhub.co.uk/mamma-mia-tickets/performer/1',
    title: 'Mamma Mia!',
    html: page({ canonical: 'https://www.stubhub.co.uk/mamma-mia-the-musical-tickets/grouping/43394/?quantity=2#x' }),
  });
  assert.equal(guard.redirectRewrite(uk, 'priced'), 'https://www.stubhub.co.uk/mamma-mia-the-musical-tickets/grouping/43394?quantity=2');
});

test('no write-back for the same page, another act, or a page of another act\'s music events', () => {
  const stored = 'https://www.stubhub.com/wicked-tickets/performer/1/london-city/4031';
  const same = classifyStubhubPage({ storedUrl: stored, title: 'Wicked', html: page({ canonical: stored }) });
  assert.equal(guard.redirectRewrite(same, 'priced'), null);
  const other = classifyStubhubPage({ storedUrl: stored, title: 'Wicked', html: page({ canonical: 'https://www.stubhub.com/oliver-hazard-tickets/performer/100276382' }) });
  assert.equal(other.verdict, 'other-act');
  assert.equal(guard.redirectRewrite(other, 'priced'), null);
  const prada = classifyStubhubPage({
    storedUrl: 'https://www.stubhub.com/the-devil-wears-prada-tickets/performer/150445777/london-city/4031',
    title: 'The Devil Wears Prada',
    html: page({ canonical: 'https://www.stubhub.com/the-devil-wears-prada-tickets/performer/150445777' }),
  });
  assert.equal(prada.verdict, 'redirect-same-show');
  assert.equal(guard.redirectRewrite(prada, 'other-act-events'), null);
  // a slug match with no event in this show's city is not enough evidence
  for (const reason of ['no-events', 'no-event-in-city', 'unknown-market', undefined]) {
    assert.equal(guard.redirectRewrite(prada, reason), null, String(reason));
  }
});

test('a fetch that outlives its deadline fails that show instead of the whole run', async () => {
  assert.ok(guard.FETCH_DEADLINE_MS + 10_000 <= guard.MIN_REMAINING_MS_TO_START);
  await assert.rejects(guard.withDeadline(new Promise(() => {}), 20, 'StubHub fetch'), /exceeded/);
  assert.equal(await guard.withDeadline(Promise.resolve('ok'), 1000), 'ok');
  const src = readFileSync(new URL('../enrich-stubhub-prices.js', import.meta.url), 'utf8');
  assert.match(src, /withDeadline\(fetchPage\(/);
});

test('a West End page with no GBP price drops the stored price; a Broadway page with none keeps it', () => {
  assert.equal(guard.clearsStoredPrice('west-end', 'no-priced-event'), true);
  assert.equal(guard.clearsStoredPrice('west-end', 'wrong-currency'), true);
  assert.equal(guard.clearsStoredPrice('broadway', 'wrong-currency'), true);
  assert.equal(guard.clearsStoredPrice('broadway', 'no-priced-event'), false);
  // a page that did not show this city's events is no evidence either way
  for (const r of ['no-events', 'no-event-in-city', 'other-act-events']) {
    assert.equal(guard.clearsStoredPrice('west-end', r), false, r);
  }
  const src = readFileSync(new URL('../enrich-stubhub-prices.js', import.meta.url), 'utf8');
  assert.match(src, /const clearable = clearsStoredPrice\(show\.market, reason\)/);
});

// BRO-9143: GitHub fires the nightly refresh after the Bright Data bulk breaker
// usually trips; the refresh must be an exempt caller or it fetches nothing.
test('BRO-9143: the StubHub refresh is a breaker-exempt Bright Data caller', () => {
  const caps = require('./brightdata-caps');
  assert.equal(caps.isExemptCaller('enrich-stubhub-prices.js', caps.resolveExemptScripts({})), true);
});
