import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { venuePageUrls, pageNamesShow, extractVenueSynopsis } = require('./venue-page-synopsis.js');

const DESC = 'Two sisters return to their childhood home in Pitlochry to settle their late mother\'s affairs, and find the secrets she left behind. A new play about memory, land and what families owe each other.';
const page = (title, h1, desc) => `<html><head><title>${title}</title><meta property="og:description" content="${desc}"></head><body><h1>${h1}</h1></body></html>`;
const show = { id: 'ill-be-seeing-you-pitlochry-festival-regional-2026', title: "I'll Be Seeing You", ticketLinks: [{ platform: 'Venue Box Office', url: 'https://pitlochryfestivaltheatre.com/whats-on/ill-be-seeing-you' }, { platform: 'TodayTix', url: 'https://www.todaytix.com/x' }], officialUrl: 'https://pitlochryfestivaltheatre.com/' };

test('own pages only: aggregator hosts and non-https are skipped, duplicates removed', () => {
  assert.deepEqual(venuePageUrls(show), ['https://pitlochryfestivaltheatre.com/whats-on/ill-be-seeing-you', 'https://pitlochryfestivaltheatre.com/']);
  assert.deepEqual(venuePageUrls({ officialUrl: 'http://x.org/' }), []);
  assert.deepEqual(venuePageUrls({}), []);
});

test('a page that names the show yields its description', () => {
  assert.equal(extractVenueSynopsis(page("I&#039;ll Be Seeing You | Pitlochry", "I'll Be Seeing You", DESC), show), DESC);
});

test('a season home page that does not name the show yields nothing (wrong-show guard)', () => {
  assert.equal(extractVenueSynopsis(page('Pitlochry Festival Theatre', 'Our 2026 season', DESC), show), null);
  assert.equal(pageNamesShow('<title>Seeing You Again</title>', "I'll Be Seeing You"), false);
});

test('short, missing or refusal descriptions are rejected', () => {
  assert.equal(extractVenueSynopsis(page("I'll Be Seeing You", "I'll Be Seeing You", 'Book now'), show), null);
  assert.equal(extractVenueSynopsis('', show), null);
  assert.equal(extractVenueSynopsis(page("I'll Be Seeing You", "I'll Be Seeing You", "I do not have enough information about the specific plot of this production to provide a factual synopsis for it, sorry."), show), null);
});

test('JSON-LD description is used when meta tags are absent', () => {
  const html = `<title>I'll Be Seeing You</title><script type="application/ld+json">{"@graph":[{"@type":"TheaterEvent","description":${JSON.stringify(DESC)}}]}</script>`;
  assert.equal(extractVenueSynopsis(html, show), DESC);
});

test('production-page search needs a venue, and search hits skip aggregator hosts', () => {
  const { productionPageQuery, isOwnPageUrl } = require('./venue-page-synopsis.js');
  assert.equal(productionPageQuery({ title: 'Grim', venue: 'La Jolla Playhouse' }), '"Grim" "La Jolla Playhouse"');
  assert.equal(productionPageQuery({ title: 'Grim' }), null);
  assert.equal(isOwnPageUrl('https://lajollaplayhouse.org/show/grim/'), true);
  assert.equal(isOwnPageUrl('https://www.todaytix.com/x'), false);
  assert.equal(isOwnPageUrl('https://en.wikipedia.org/wiki/Grim'), false);
  assert.equal(isOwnPageUrl('http://insecure.org/'), false);
});

test('an event-listing blurb with a date and venue is not a synopsis', () => {
  const blurb = 'Oct 4 · Woolly Mammoth Theatre Company, Washington. Yasmin Elhady takes the stage in a one-woman show about a nun who is not exactly a nun, and the audience that follows her.';
  assert.equal(extractVenueSynopsis(page('Not Exactly a Nun', 'Not Exactly a Nun', blurb), { title: 'Not Exactly a Nun' }), null);
});

test('review ledes, UK-style listing dates, site-wide JSON-LD and entities are handled', () => {
  const html = (d) => page("I'll Be Seeing You", "I'll Be Seeing You", d);
  const long = ' Two sisters return to their childhood home to settle their late mother\'s affairs and find the secrets she left behind.';
  assert.equal(extractVenueSynopsis(html('A blistering, heartbreaking production: Jane Doe gives the performance of the year as a widow. Five stars.' + long), show), null);
  assert.equal(extractVenueSynopsis(html('4 October - 12 November 2026.' + long), show), null);
  assert.equal(extractVenueSynopsis(html('Sat 4 Oct 2026.' + long), show), null);
  assert.equal(extractVenueSynopsis(html('Two sisters return to their childhood home to settle their late mother&#x27;s affairs &mdash; and find the secrets she left behind&hellip; A play.'), show),
    'Two sisters return to their childhood home to settle their late mother\'s affairs — and find the secrets she left behind... A play.');
  const ld = `<title>I'll Be Seeing You</title><script type="application/ld+json">{"@graph":[{"@type":"Organization","description":${JSON.stringify('Pitlochry Festival Theatre is Scotland\'s Theatre in the Hills, producing new drama every summer and autumn.')}}]}</script>`;
  assert.equal(extractVenueSynopsis(ld, show), null);
  const { siteWideDescriptions } = require('./venue-page-synopsis.js');
  assert.equal(extractVenueSynopsis(html(DESC), show, { exclude: siteWideDescriptions(html(DESC)) }), null);
});

test('every outlet domain in url-discovery is refused as a production page', () => {
  const { OUTLET_DOMAINS } = require('./url-discovery.js');
  const { isOwnPageUrl } = require('./venue-page-synopsis.js');
  const bad = Object.entries(OUTLET_DOMAINS).filter(([, d]) => d && isOwnPageUrl(`https://www.${String(d).replace(/^www\./, '')}/x`));
  assert.deepEqual(bad.slice(0, 10), [], `outlet domains not in SKIP_HOSTS: ${bad.map(b => b[1]).join(', ')}`);
});

test('BRO-8138 review follow-ups: aggregators, internal hosts, review-titled pages, and venue .ma / x hosts', () => {
  const { isOwnPageUrl, extractVenueSynopsis } = require('./venue-page-synopsis.js');
  for (const u of ['https://theatre.reviews/x', 'https://www.stagedoorapp.com/x', 'https://www.bbc.co.uk/x', 'https://localhost/x', 'https://169.254.169.254/x', 'https://intranet/x', 'https://x.com/y']) assert.equal(isOwnPageUrl(u), false, u);
  for (const u of ['https://everymanplayhouse.ma/x', 'https://pitlochryfestivaltheatre.com/x']) assert.equal(isOwnPageUrl(u), true, u);
  const d = 'A widow returns to her late husband\'s fishing village and discovers the boat he never finished, and the debts that tied him to everyone she knew.';
  const mk = (t) => `<title>${t}</title><meta property="og:description" content="${d}"><h1>Grim</h1>`;
  assert.equal(extractVenueSynopsis(mk('Review: Grim at La Jolla Playhouse'), { title: 'Grim' }), null);
  assert.equal(extractVenueSynopsis(mk('Grim | La Jolla Playhouse'), { title: 'Grim' }), d);
});

test('BRO-8138: an accented title matches its page title (diacritics are folded)', () => {
  const { pageNamesShow } = require('./venue-page-synopsis.js');
  assert.equal(pageNamesShow('<title>Les Misérables | Theatre</title>', 'Les Miserables'), true);
  assert.equal(pageNamesShow('<title>Les Miserables | Theatre</title>', 'Les Misérables'), true);
});

test('BRO-8138 live finding: a parking/ticket-commerce page that names the show is not a synopsis', () => {
  const { extractVenueSynopsis, isOwnPageUrl } = require('./venue-page-synopsis.js');
  const d = 'SpotHero can help you find and book parking for events, too! Including Vape: The Grease Parody tickets and nearby garages with guaranteed spots.';
  assert.equal(extractVenueSynopsis(`<title>Vape: The Grease Parody</title><meta name="description" content="${d}"><h1>Vape: The Grease Parody</h1>`, { title: 'Vape: The Grease Parody' }), null);
  assert.equal(isOwnPageUrl('https://spothero.com/x'), false);
});

test('BRO-8138 first live run: box-office ads and site-chrome copy are not synopses', () => {
  const { extractVenueSynopsis } = require('./venue-page-synopsis.js');
  const mk = (title, d) => `<title>${title}</title><meta name="description" content="${d}"><h1>${title}</h1>`;
  assert.equal(extractVenueSynopsis(mk('Mamma Mia!', 'Book London theatre tickets direct with the box office for MAMMA MIA! at Novello Theatre. Best prices across all performances.'), { title: 'Mamma Mia!' }), null);
  assert.equal(extractVenueSynopsis(mk('Goblin', "Binge Fringe Award-Winner 'Goblin' Brings Darkly Comic Nostalgia to Park Theatre This November. Explore insightful articles on StageLync, your go-to resource for performing artists and industry professionals."), { title: 'Goblin' }), null);
});
