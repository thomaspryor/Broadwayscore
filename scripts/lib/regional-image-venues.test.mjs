// BRO-6771: image-only venue table is separate from the feeder-venue classifier.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { imageOnlyVenue, IMAGE_ONLY_VENUES, LISTING_SOURCES, listingSource, slug, ogTitleNamesShow, useHousePageFirst, officialPageNamesShow, officialPageSource, artConfirmed } = require('./regional-image-venues.js');
const { REGIONAL_FEEDER_VENUES } = require('./aggregator-candidate-extract.js');

test('Signature Theatre resolves to its own site', () => {
  assert.equal(imageOnlyVenue('Signature Theatre, Arlington, VA').domain, 'sigtheatre.org');
  assert.equal(imageOnlyVenue('Arena Stage, Washington, DC'), null);
  assert.equal(imageOnlyVenue(undefined), null);
});

test('no image-only venue is also a feeder venue (the two tables must not overlap)', () => {
  // The invariant is per venue STRING (a venue matched by both tables would be classified one way
  // and image-sourced another), not per domain: Egg Theatre shares Theatre Royal Bath's site.
  for (const v of IMAGE_ONLY_VENUES) {
    assert.ok(v.sample, `${v.domain} needs a sample venue string`);
    assert.ok(v.re.test(v.sample), `${v.domain} sample "${v.sample}" must match its own regex`);
    assert.equal(REGIONAL_FEEDER_VENUES.some((f) => f.re.test(v.sample)), false, `${v.sample} is also a feeder venue`);
  }
});

test('imageless UK/Chicago/DC venues (2026-11-03 audit) resolve to a site, and no look-alike is captured', () => {
  for (const [venue, domain] of [
    ['HOME, Manchester', 'homemcr.org'], ['Octagon Theatre, Bolton', 'octagonbolton.co.uk'],
    ['Egg Theatre, Bath', 'theatreroyal.org.uk'], ['Ustinov, Bath', 'theatreroyal.org.uk'],
    ['A Red Orchid Theatre, Chicago, IL', 'aredorchidtheatre.org'], ['The Skokie, Skokie, IL', 'northlight.org'],
    ['Keegan Theatre, Washington, DC', 'keegantheatre.com'], ['Silver Spring Stage, Silver Spring, MD', 'ssstage.org'],
  ]) assert.equal(imageOnlyVenue(venue)?.domain, domain, venue);
  for (const other of ['Home for the Holidays Theatre', 'Hope Mill Theatre, Manchester', 'Steppenwolf Theatre, Chicago, IL', 'The Egg, Albany'])
    assert.equal(imageOnlyVenue(other), null, other);
});

test('Signature page url: season from the opening date, slug from the title', () => {
  const v = imageOnlyVenue('Signature Theatre, Arlington, VA');
  assert.deepEqual(v.pageUrls({ title: 'Pippin', openingDate: '2026-05-23' }), ['https://www.sigtheatre.org/shows-and-events/all-events/2025-2026/pippin']);
  assert.deepEqual(v.pageUrls({ title: "Merrily We Roll Along", openingDate: '2026-09-20' }), ['https://www.sigtheatre.org/shows-and-events/all-events/2026-2027/merrily-we-roll-along']);
  assert.deepEqual(v.pageUrls({ title: 'X' }), []);
  assert.equal(slug("The Colored Museum's Kin"), 'the-colored-museums-kin');
  assert.ok(v.genericImage.test('https://res.cloudinary.com/x/v1/Sig_Building_Email_Header'));
});

test('BRO-7265 DC/LA houses resolve to their own sites; renting houses and look-alikes do not', () => {
  for (const [venue, domain] of [
    ['Olney Theatre Center, Olney, MD', 'olneytheatre.org'], ['Round House Theatre, Bethesda, MD', 'roundhousetheatre.org'],
    ['GALA Hispanic Theatre, Washington, DC', 'galatheatre.org'],
    ['Theatre 40 at The Reuben Cordova Theatre, Beverly Hills, CA', 'theatre40.org'],
    ['Long Beach Playhouse, Long Beach, CA', 'lbplayhouse.org'], ['South Coast Repertory, Costa Mesa, CA', 'scr.org'],
    ['The Road on Magnolia, North Hollywood, CA', 'roadtheatre.org'], ['The Nocturne Theater, Glendale, CA', 'thenocturnetheatre.com'],
    ['Antaeus Theater, Glendale, CA', 'antaeus.org'],
  ]) assert.equal(imageOnlyVenue(venue)?.domain, domain, venue);
  for (const other of ['Woolly Mammoth Theatre, Washington, DC', 'El Portal Theatre, North Hollywood, CA', 'Madnani Theater, Los Angeles, CA',
    'Gunston Arts Center, Arlington, VA', 'Pasadena Playhouse, Pasadena, CA', 'Theatre 4 All', 'Road Runner Stage'])
    assert.equal(imageOnlyVenue(other), null, other);
});

test('BRO-7878 theatreWashington listing: DC shows only, slug with and without the leading article, original upload url', () => {
  const l = listingSource({ venue: 'Arena Stage, Washington, DC' });
  assert.equal(l.name, 'theatreWashington');
  assert.deepEqual(l.pageUrls({ title: 'The Motion' }), ['https://theatrewashington.org/shows/the-motion', 'https://theatrewashington.org/shows/motion']);
  assert.deepEqual(l.pageUrls({ title: 'A Fine Madness' }), ['https://theatrewashington.org/shows/a-fine-madness', 'https://theatrewashington.org/shows/fine-madness']);
  assert.deepEqual(l.pageUrls({ title: 'Hamlet' }), ['https://theatrewashington.org/shows/hamlet']);
  for (const v of ['Signature Theatre, Arlington, VA', 'Olney Theatre Center, Olney, MD', 'Pasadena Playhouse, Pasadena, CA', undefined])
    assert.equal(listingSource({ venue: v }), null, String(v));
  assert.equal(listingSource({ venue: 'Keegan Theatre, Washington, DC' }).name, 'theatreWashington');
  let html = '<meta property="og:image:alt" content="x"><img src="/themes/custom/backstage/dist/img/favicon-120.png"><img src="/sites/default/files/styles/landscape_810x405/public/2026-06/AFM%20KEY%20ART.jpg?itok=abc">';
  assert.equal(l.extractImage(html, 'https://theatrewashington.org/shows/fine-madness'), 'https://theatrewashington.org/sites/default/files/2026-06/AFM%20KEY%20ART.jpg');
  assert.equal(l.extractImage('<p>no art</p>', 'https://theatrewashington.org/shows/x'), null);
  const show = { title: 'A Fine Madness', venue: 'Woolly Mammoth Theatre, Washington, DC' };
  html = html.replace('<meta', '<meta name="description" content="Woolly Mammoth Company"><meta');
  assert.equal(l.extractImage(html + '<h1>A Fine Madness</h1>', 'https://theatrewashington.org/shows/x', show), 'https://theatrewashington.org/sites/default/files/2026-06/AFM%20KEY%20ART.jpg');
  assert.equal(l.extractImage(html, 'https://theatrewashington.org/shows/x', show), null, 'page not about this show');
  assert.equal(l.extractImage(html + 'A Fine Madness', 'https://theatrewashington.org/shows/x', { ...show, venue: 'Studio Theatre, Washington, DC' }), null, 'same title at another house');
  assert.equal(l.extractImage('<h1>A Fine Madness</h1>Woolly Mammoth<img src="https://theatrewashington.org/sites/default/files/a.jpg"><img src="/sites/default/files/logo.png">', 'https://theatrewashington.org/shows/x', show), 'https://theatrewashington.org/sites/default/files/a.jpg');
  for (const s of LISTING_SOURCES) assert.ok(s.city.test(s.sample), `${s.name} sample must match its own city`);
});

test('BRO-6836 ogTitleNamesShow accepts only the show itself, never an old production or a house page', () => {
  const page = (t) => `<head><meta property="og:title" content="${t}" /></head>`;
  for (const [ogTitle, title] of [
    ['Who The F*** Are You? - The Other Palace Theatre', 'Who The F*** Are You?'], ['The Graddys: London Semi-Finals - The Other Palace Theatre', 'The Graddys London Semi Finals'],
    ['It&#8217;s Unlikely - The Other Palace Theatre', 'Its Unlikely'], ['Michael | Kiln Theatre', 'Michael'],
    ['Boobytrapped - Riverside Studios', 'boobytrapped'], ['Wanton - Southwark Playhouse Borough', 'Wanton'], ['Aladdin - Lyric', 'Aladdin'],
  ]) assert.equal(ogTitleNamesShow(page(ogTitle), { title }), true, ogTitle);
  for (const [ogTitle, title] of [['Aladdin 2021 - Lyric', 'Aladdin'], ['Aladdin - 2021 - Lyric', 'Aladdin'], ["What's On | Riverside Studios", 'boobytrapped'], ['Page not found', 'Uncle Vanya'], ['Lyric', 'Aladdin']])
    assert.equal(ogTitleNamesShow(page(ogTitle), { title }), false, ogTitle);
  assert.equal(ogTitleNamesShow('', { title: 'Michael' }), false);
  assert.equal(ogTitleNamesShow(page('Michael'), {}), false);
});

test('BRO-6836 an imageless off-West-End show with no TodayTix page uses its house page first', () => {
  const show = { title: 'First Notes', category: 'off-west-end', venue: 'The Other Palace', images: { thumbnail: null, poster: null, hero: null } };
  assert.equal(useHousePageFirst(show), true);
  assert.equal(useHousePageFirst(show, { hasTodayTix: true }), false);
  assert.equal(useHousePageFirst({ ...show, images: { thumbnail: '/t.jpg' } }), false, 'art already there is kept');
  assert.equal(useHousePageFirst({ ...show, venue: 'Soho Theatre' }), false);
  assert.equal(useHousePageFirst({ ...show, category: 'west-end' }), false);
  assert.deepEqual(imageOnlyVenue('The Other Palace').pageUrls(show), ['https://theotherpalace.co.uk/first-notes/']);
  const src = fs.readFileSync(new URL('../fetch-show-images-auto.js', import.meta.url), 'utf8');
  assert.match(src, /useHousePageFirst\(show, \{ hasTodayTix: Boolean\(apiData \|\| \(todayTixInfo && todayTixInfo\.id\)\) \}\)/, 'the fetcher asks before its generic chain');
  assert.match(src, /namesShowOnly && !src\.archivePath && !require\('\.\/lib\/regional-image-venues'\)\.ogTitleNamesShow\(html, show\)/, 'the page title is checked before its art is used');
  assert.match(src, /if \(src\.find\) \{ src\.url = await src\.find\(\)/, 'the paid search runs only when the direct page gave no art');
});

// BRO-10576: posters for one-house UK shows come from the official page on the row.
test('official page: real venue titles pass, another season or a theatre home page does not', () => {
  const page = (t, h1 = '') => `<title>${t}</title><h1>${h1}</h1>`;
  const show = { title: 'Jack and the Beanstalk', openingDate: '2026-12-04', closingDate: '2027-01-03', officialUrl: 'https://example-theatre.co.uk/whats-on/jack' };
  const ok = (html, s = show, url = s.officialUrl) => officialPageNamesShow(html, s, url);
  assert.equal(ok(page('Jack and the Beanstalk Pantomime - Blackpool Grand')), true);
  assert.equal(ok(page('Jack and the Beanstalk 2026 | The Mercury')), true);
  assert.equal(ok(page('Jack and the Beanstalk 2024 | The Mercury')), false);
  assert.equal(ok(page('Pantomime 2027/28: Cinderella')), false);
  assert.equal(ok(page("What's On | The Mercury", 'Jack and the Beanstalk'), show, 'https://example-theatre.co.uk/'), true, 'an h1 that is the show');
  assert.equal(ok(page('Chopin Theatre presents Jack and the Beanstalk'), show, 'https://example-theatre.co.uk/'), false);
  assert.equal(ok(page('1984 at Bath'), { title: '1984', openingDate: '2026-10-01', officialUrl: 'https://x.co.uk/1984' }), true);
  const apos = { title: 'Santa’s New Sleigh', openingDate: '2026-12-01', officialUrl: 'https://santa.co.uk/' };
  assert.equal(ok(page("Santa's New Sleigh | Official site"), apos), true, 'an apostrophe title on its own site root');
  assert.equal(ok(''), false);
});

test('official page source: own pages and ATG, never an aggregator, a paper or http', () => {
  assert.equal(officialPageSource({ title: 'Aladdin', officialUrl: 'https://www.atgtickets.com/shows/aladdin/kings-theatre/' }).confirm, true);
  assert.equal(officialPageSource({ title: 'Aladdin', officialUrl: 'https://www.curveonline.co.uk/whats-on/shows/aladdin/' }).label, 'official page');
  for (const u of ['https://www.whatsonstage.com/shows/aladdin', 'https://www.theguardian.com/stage/x', 'http://curveonline.co.uk/a', 'https://127.0.0.1/a', '', null])
    assert.equal(officialPageSource({ title: 'Aladdin', officialUrl: u }), null, String(u));
  assert.equal(useHousePageFirst({ category: 'off-west-end', venue: 'Small House', title: 'Small Play', officialUrl: 'https://smallhouse.co.uk/x' }), true);
  assert.equal(useHousePageFirst({ category: 'off-west-end', venue: 'Small House', title: 'Elf', officialUrl: 'https://smallhouse.co.uk/elf' }), false);
});

test('official page art needs a real yes: an outage, a missing key or an unclear answer is not one', () => {
  assert.equal(artConfirmed({ match: true, confidence: 'high', issues: [] }), true);
  for (const v of [{ match: true, issues: ['api_error'] }, { match: true, skipped: true, issues: [] }, { match: null, issues: [] }, { match: false }, null])
    assert.equal(artConfirmed(v), false);
});
