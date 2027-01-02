// BRO-10559 — London shows that only a review round-up names. 33 with 5 to 16 listed reviews had no page on 2027-01-02.
// Round-ups below are real ones cut down; the catalogue rows are the real neighbours each was mistaken for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';


const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const { parseLondonRoundup, stageRoundupCandidates, cataloguedAs, maybeSameHouse, SOURCE } = require('../../scripts/lib/owe-roundup-staging.js');
const { discoverBestOfTheatreRoundup } = require('../../scripts/lib/bestoftheatre-roundup-discover.js');
const { parseRoundup, runDates, roundupLinksFor } = require('../../scripts/lib/uk-roundup-reviews.js');
const { main, decideOffWestEndVenuePromotion, evaluateCandidates } = require('../../scripts/promote-owe-venue-candidates.js');
const { londonLeft, main: weekly, LONDON_TITLE } = require('../../scripts/uk-show-gaps-weekly.js');

const OUTLETS = [['The Reviews Hub', 'https://www.thereviewshub.com/'], ['Theatre and Tonic', 'https://www.theatreandtonic.co.uk/blog/'], ['West End Best Friend', 'https://www.westendbestfriend.co.uk/news/'], ['LondonTheatre1', 'https://www.londontheatre1.com/reviews/']];
const url = (slug) => `https://www.bestoftheatre.co.uk/blog/post/review-roundup-${slug}`;
const page = (head, line, slug, { date = '2026-12-12', n = 4, body = '' } = {}) => `<title>Review Roundup: ${head} - Best of Theatre News</title><meta property="article:published_time" content="${date}T09:00:00+00:00"><nav>Annie on its UK tour</nav><h1>Review Roundup: ${head}</h1><p>${body}</p>`
  + OUTLETS.slice(0, n).map(([o, u]) => `<div class="review"><div class="rhead"><h4>${o}</h4></div><p class="by">Reviewer: A Critic</p><a class="more" href="${u}${slug}">Read</a></div>`).join('')
  + `<p>${line}</p>&#171; Review Roundup: ANNIE on its UK and Ireland tour`;
const read = (head, line, slug, o) => parseLondonRoundup(page(head, line, slug, o), url(slug));
const CAROL = read('A CHRISTMAS CAROL at the Jack Studio Theatre', 'A Christmas Carol runs at the Jack Studio Theatre until 30 December 2026.', 'a-christmas-carol-jack-studio');
const OLD_VIC = { id: 'a-christmas-carol-west-end-2026', title: 'A Christmas Carol', venue: 'The Old Vic', category: 'west-end', openingDate: '2026-11-25', closingDate: '2027-01-09' };
const PALLADIUM = { id: 'cinderella-west-end-2026', title: 'Cinderella', venue: 'London Palladium', category: 'west-end', openingDate: '2026-12-10', closingDate: '2027-01-10' };
const shows = [OLD_VIC, PALLADIUM];

test('a second A Christmas Carol across town is staged, dated, in the title\'s own casing, with its reviews as evidence', () => {
  const { rows, left } = stageRoundupCandidates([CAROL], { shows });
  assert.equal(left.length, 0);
  assert.equal(rows.length, 1);
  const [r] = rows;
  assert.deepEqual([r.title, r.venue, r.category, r.openingDate, r.closingDate, r.openingDateSource, r.source], ['A Christmas Carol', 'Jack Studio Theatre', 'off-west-end', '2026-12-12', '2026-12-30', 'first-review-date', SOURCE]);
  assert.equal(r.evidence.length, 3);
  assert.equal(stageRoundupCandidates([CAROL], { shows, staged: rows }).rows.length, 0, 'already staged');
  assert.match(stageRoundupCandidates([CAROL], { shows, tombstones: new Set([CAROL.url]) }).left[0].reason, /dropped/);
  assert.equal(stageRoundupCandidates([{ ...CAROL, rows: CAROL.rows.slice(0, 2) }], { shows }).rows.length, 0, 'two reviews is too few');
});

test('a show we have is never added again under another theatre name or title', () => {
  const have = (r, s, reviews = []) => stageRoundupCandidates([r], { shows: [...shows, s], reviews }).rows.length;
  const row = (id, title, venue, openingDate, closingDate, category = 'west-end') => ({ id, title, venue, openingDate, closingDate, category });
  assert.equal(have(read('CLOUD 9 at the National Theatre', 'Cloud 9 is booking at the Lyttelton, National Theatre until 13 January 2027.', 'cloud-9', { date: '2026-11-11' }), row('c', 'Cloud 9', 'Lyttelton Theatre', '2026-11-10', '2027-01-13')), 0);
  assert.equal(have(read('GIRLS at the Young Vic', 'Girls is booking at the Young Vic until 21 November 2026.', 'girls', { date: '2026-10-28' }), row('g', 'Girls', 'The Maria Theatre', '2026-10-27', '2026-11-21', 'off-west-end')), 0);
  // Title and theatre differ in print; the reviews are already on the page.
  const pride = read('PRIDE THE MUSICAL at the Bridge Theatre', 'Pride the Musical is at the Bridge Theatre until 8 May 2027.', 'pride', { date: '2026-11-25' });
  const filed = pride.rows.slice(0, 2).map((x) => ({ showId: 'p', url: `${x.url.replace('www.', '')}/?utm=1` }));
  assert.equal(have(pride, row('p', 'Pride - Bridge Theatre', 'Bridge Theatre', '2026-11-23', '2027-05-08', 'off-west-end'), filed), 0);
  // The same reviews on a page at another theatre: a worker looks.
  const eliot = read('MURDER IN THE CATHEDRAL at the Jack Studio Theatre', 'Murder in the Cathedral runs at the Jack Studio Theatre until 7 November 2026.', 'eliot', { date: '2026-10-20' });
  const r = stageRoundupCandidates([eliot], { shows: [row('m', 'Murder in the Cathedral', 'Orange Tree Theatre', '2026-10-19', '2026-11-07', 'off-west-end')], reviews: eliot.rows.map((x) => ({ showId: 'm', url: x.url })) });
  assert.equal(r.rows.length, 0);
  assert.match(r.left[0].reason, /may be m/);
  // Last year's run at the same theatre is another production; a UK tour of that title may be this one: a worker looks.
  assert.equal(cataloguedAs(CAROL, [row('old', 'A Christmas Carol', 'Jack Studio Theatre', '2025-12-10', '2025-12-30', 'off-west-end')]), null);
  assert.equal(cataloguedAs(CAROL, [{ ...row('t', 'A Christmas Carol', 'Theatre Royal, Bath (UK Tour)', '2026-10-01', '2027-02-01', 'regional'), tags: ['uk-tour'] }]).sure, false);
});

test('a pantomime at a receiving house is added, a tour stop there is not; the "latest" links do not count', async () => {
  const panto = read('CINDERELLA at Fairfield Halls, Croydon', 'Cinderella is at Fairfield Halls, Croydon, until 3 January 2027.', 'cinderella-croydon', { body: 'This pantomime is a joy.' });
  const silent = read('CINDERELLA at Fairfield Halls, Croydon', 'Cinderella is at Fairfield Halls, Croydon, until 3 January 2027.', 'cinderella-croydon');
  assert.match(stageRoundupCandidates([silent], { shows }).left[0].reason, /not clearly its own pantomime/);
  const { rows } = stageRoundupCandidates([panto], { shows });
  assert.equal(rows[0].venue, 'Fairfield Halls, Croydon');
  const tour = read('THE BROWN SUITE at Richmond Theatre', 'The Brown Suite played Richmond Theatre from 30 September to 3 October 2026 before a UK tour.', 'brown-suite', { date: '2026-10-06' });
  assert.match(stageRoundupCandidates([tour], { shows }).left[0].reason, /touring theatre/);
  const pages = new Map(rows[0].evidence.map((e) => [e.url, { url: e.url, text: 'Cinderella at Fairfield Halls review', error: null }]));
  assert.equal(decideOffWestEndVenuePromotion(rows[0], { evidencePages: pages }).confirmed, true);
  assert.match(decideOffWestEndVenuePromotion({ ...rows[0], source: 'todaytix' }, { evidencePages: pages }).reason, /receiving house/, 'every other source is still refused');
});

test('West End houses, unknown theatres, opera, dance and one-night concerts are not added by themselves', () => {
  const why = (r) => { const x = stageRoundupCandidates([r], { shows }); assert.equal(x.rows.length, 0); return (x.left[0] || {}).reason; };
  assert.match(why(read('STILL LIFE at Theatre Royal Drury Lane', 'Still Life ran at Theatre Royal Drury Lane until 12 September 2026.', 'still-life', { date: '2026-09-09' })), /West End/);
  assert.match(why(read('A PLAY at The Shed Behind the Pub', '', 'a-play')), /not in our list/);
  assert.equal(why(read('THE SONGBOOK at the White Bear Theatre', 'The Songbook played for one night only.', 'songbook')), undefined);
  assert.equal(read('GISELLE at Sadler\'s Wells', '', 'giselle'), null);
  assert.equal(read('ALCINA at the Royal Opera House', '', 'alcina'), null);
});

test('a show whose page is titled differently, and a tour in London for a week, still get their round-up read', async () => {
  const pages = {
    [url('sirocco-finborough-theatre')]: page('SIROCCO at the Finborough Theatre', 'Sirocco runs at the Finborough Theatre until 22 December 2026.', 'sirocco', { date: '2026-12-01' }),
    [url('barnum-new-wimbledon-theatre')]: page('BARNUM at the New Wimbledon Theatre', 'Barnum is at the New Wimbledon Theatre until 5 December 2026.', 'barnum', { date: '2026-12-02' }),
  };
  const fetchPage = async (u) => ({ content: pages[u] || Object.keys(pages).map((l) => `<url><loc>${l}</loc><lastmod>2026-12-02T00:00:00Z</lastmod></url>`).join('') });
  const sirocco = { id: 's', title: "Noël Coward's Sirocco", venue: 'Finborough Theatre', category: 'off-west-end', openingDate: '2026-11-24', closingDate: '2026-12-22' };
  assert.equal((await discoverBestOfTheatreRoundup(sirocco, { fetchPage, log: () => {} })).url, url('sirocco-finborough-theatre'));
  assert.equal(await discoverBestOfTheatreRoundup({ ...sirocco, venue: 'Arcola Theatre' }, { fetchPage, log: () => {} }), null, 'another theatre');
  const barnum = { id: 'b', title: 'Barnum', venue: 'Theatre Royal, Windsor (UK and Ireland Tour)', category: 'regional', tags: ['uk-tour'], openingDate: '2026-09-01', closingDate: '2027-03-01' };
  assert.equal((await roundupLinksFor(barnum, { fetchPage })).length, 4);
});

test('a lookalike theatre, and a tour of the same title elsewhere, are not the show', () => {
  for (const [a, b] of [['Bridge Theatre', 'Bridge House Theatre'], ['Young Vic', 'The Old Vic'], ['Royal Court Theatre', 'Barons Court Theatre'], ['Palace Theatre', 'The Other Palace'], ['Soho Theatre', '@sohoplace'], ['Unicorn Theatre', 'Lion and Unicorn Theatre'], ['Troubadour Wembley Park Theatre', 'Park Theatre']]) assert.equal(maybeSameHouse(a, b), false, `${a} / ${b}`);
  for (const [a, b] of [['The Maria Theatre', 'Young Vic'], ["Shakespeare's Globe", 'Globe Theatre'], ['Royal Court', 'Royal Court Theatre Upstairs'], ['Soho Theatre', 'Soho Theatre Upstairs'], ['Brockley Jack Studio Theatre', 'Jack Studio Theatre']]) assert.equal(maybeSameHouse(a, b), true, `${a} / ${b}`);
  const tour = { id: 't', title: 'Cinderella', venue: 'Theatre Royal, Windsor (UK Tour)', category: 'regional', tags: ['uk-tour'], openingDate: '2026-11-01', closingDate: '2027-01-31' };
  const own = { title: 'Cinderella', house: 'Fairfield Halls, Croydon', date: '2026-12-16', text: 'This pantomime runs until 3 January 2027.' };
  assert.equal(cataloguedAs(own, [tour]).sure, false);
  assert.equal(cataloguedAs({ ...own, house: 'White Bear Theatre', text: 'A solo show.' }, [tour]).sure, false);
  assert.equal(cataloguedAs({ ...own, house: 'White Bear Theatre', text: 'The UK tour continues.' }, [tour]).sure, true);
  assert.equal(cataloguedAs({ ...own, house: 'New Wimbledon Theatre', text: 'A musical.' }, [tour]).sure, true);
});

test('run lines: weekdays, "from X to Y", and a title that really is in capitals', () => {
  assert.deepEqual(runDates('It ran at The Cockpit from 2 to 5 September 2026.', '2026-09-03'), { opens: '2026-09-02', closes: '2026-09-05' });
  assert.deepEqual(runDates('It played Soho Theatre Walthamstow on 2 and 3 December 2026.', '2026-12-07'), { opens: '2026-12-02', closes: '2026-12-03' });
  assert.equal(runDates('X runs at the Jermyn Street Theatre until Saturday 14 November 2026.').closes, '2026-11-14');
  assert.deepEqual(runDates('It plays from 20 December to 9 January 2027.', '2026-12-22'), { opens: '2026-12-20', closes: '2027-01-09' });
  assert.equal(read('HAM at Soho Theatre', 'HAM runs at Soho Theatre Upstairs, until Saturday 31 October 2026.', 'ham', { date: '2026-10-06', body: 'Ham is eaten.' }).title, 'HAM');
});

test('the "until" line beats a later stop, and a round-up with no closing date is not added', () => {
  assert.equal(runDates("Singin' in the Rain is at the Crucible, Sheffield, until 16 January 2027. It plays Sadler's Wells from 9 June to 3 July 2027.", '2026-12-20').closes, '2027-01-16');
  assert.equal(runDates('It then plays the Coliseum from 1 July to 18 September 2027.', '2026-12-20').closes, null);
  const tom = read('TOM AT THE FARM at the White Bear Theatre', 'It opened a five-night London run on Tuesday 13 October.', 'tom', { date: '2026-10-17' });
  const r = stageRoundupCandidates([tom], { shows });
  assert.equal(r.rows.length, 0);
  assert.match(r.left[0].reason, /no closing date/);
  assert.equal(parseRoundup(page('A PLAY at Leicester Square Theatre', '', 'lst'), url('lst')), null, 'not Leicester');
});

test('an Opera House outside London is a theatre, not an opera', () => {
  const r = parseRoundup(page('DICK WHITTINGTON at the Opera House, Manchester', 'Dick Whittington is at the Opera House, Manchester, until 3 January 2027.', 'dw'), url('dw'));
  assert.equal(r.town, 'manchester');
  assert.equal(parseLondonRoundup(page('DICK WHITTINGTON at the Opera House, Manchester', '', 'dw'), url('dw')), null);
  // Passed over by the regional reader for another reason, and still not London.
  for (const h of ['A PLAY at Underbelly, Edinburgh', 'A PLAY at Pleasance Theatre, Edinburgh', 'LONDON ROAD at Leicester Curve']) assert.equal(read(h, '', 'x'), null, h);
  for (const h of ['A PLAY at Pleasance Theatre', 'A PLAY at Theatre Royal Stratford East', 'A PLAY at the Duke of York\u2019s Theatre', 'A PLAY at Leicester Square Theatre']) assert.ok(read(h, '', 'x'), h);
});

test('the promoter reads the round-ups, adds the show once a review page names it, and survives a failed read', async (t) => {
  const dir = makeTmpDir(t, 'owe-roundup-');
  const f = (n) => path.join(dir, n);
  fs.writeFileSync(f('shows.json'), JSON.stringify({ shows }));
  fs.writeFileSync(f('reviews.json'), JSON.stringify({ reviews: [] }));
  fs.writeFileSync(f('staging.json'), JSON.stringify({ candidates: [] }));
  const lines = [];
  const io = { showsPath: f('shows.json'), stagingPath: f('staging.json'), lastPromotionFile: f('last.json'), promotionLogPath: f('log.jsonl'), retiredEntries: [], log: (l) => lines.push(l),
    fetchPage: async () => ({ content: '<p>A Christmas Carol at the Jack Studio is a joy.</p>' }), now: () => new Date('2026-12-20T12:00:00Z') };
  const r = await main(['--dry-run'], { ...io, readRoundups: async () => ({ roundups: [CAROL], failed: [] }) });
  assert.equal(r.promoted.length, 1);
  assert.deepEqual([r.promoted[0].entry.id, r.promoted[0].entry.venue, r.promoted[0].entry.closingDate], ['a-christmas-carol-off-west-end-2026', 'Jack Studio Theatre', '2026-12-30']);
  // The same title is on at another theatre: both get a page, the new one named after its theatre.
  const other = { ...OLD_VIC, id: 'a-christmas-carol-off-west-end-2026', slug: 'a-christmas-carol-off-west-end', category: 'off-west-end', venue: 'Omnibus Theatre' };
  fs.writeFileSync(f('shows.json'), JSON.stringify({ shows: [...shows, other] }));
  const second = await main(['--dry-run'], { ...io, readRoundups: async () => ({ roundups: [CAROL], failed: [] }) });
  assert.deepEqual(second.promoted.map((p) => [p.entry.id, p.entry.slug]), [['a-christmas-carol-jack-studio-off-west-end-2026', 'a-christmas-carol-jack-studio-off-west-end']]);
  const broken = await main(['--dry-run'], { ...io, readRoundups: async () => { throw new Error('sitemap empty'); } });
  assert.equal(broken.promoted.length, 0);
  assert.ok(lines.some((l) => /staging skipped: sitemap empty/.test(l)));
});

test('a dropped round-up row leaves a tombstone', async () => {
  const [c] = stageRoundupCandidates([CAROL], { shows }).rows;
  const log = [];
  await evaluateCandidates([c], { existingCandidates: [{ ...c, id: 'there' }], existingIds: new Set(), logEntry: (l) => log.push(l), retiredEntries: [] });
  assert.deepEqual([log[0].kind, log[0].sourceUrl, log[0].pruned], ['skip-duplicate', CAROL.url, true]);
  // A tour of the same title is not the theatre's own pantomime, which the article settled before the row was staged.
  const own = { ...c, title: 'Cinderella', venue: 'Fairfield Halls, Croydon', sourceUrl: url('cinderella-croydon') };
  const tour = { id: 't', title: 'Cinderella', venue: 'Theatre Royal, Windsor (UK Tour)', category: 'regional', tags: ['uk-tour'], openingDate: '2026-11-01', closingDate: '2027-01-31' };
  const log2 = [];
  await evaluateCandidates([own], { existingCandidates: [], allShows: [tour], existingIds: new Set(), logEntry: (l) => log2.push(l), retiredEntries: [], evidencePages: new Map() });
  assert.ok(!log2.some((l) => l.kind === 'skip-duplicate'), JSON.stringify(log2));
});

test('the weekly card lists what the daily step could not place, until it has a page or a decision', async (t) => {
  const still = read('STILL LIFE at Theatre Royal Drury Lane', 'Still Life ran at Theatre Royal Drury Lane until 12 September 2026.', 'still-life');
  const o = { now: '2026-12-20T12:00:00Z' };
  assert.deepEqual(londonLeft([still, CAROL], shows, [], o).map((l) => l.roundup.title), ['Still Life', 'A Christmas Carol']);
  assert.equal(londonLeft([still], shows, [], { now: '2026-12-13T12:00:00Z' }).length, 0, 'three days for the daily step first');
  assert.equal(londonLeft([still], shows, [], { ...o, dispositions: { 'london|review-roundup-still-life': { decision: 'not-added' } } }).length, 0);
  const dir = makeTmpDir(t, 'uk-gaps-london-');
  fs.writeFileSync(path.join(dir, 'shows.json'), JSON.stringify({ shows }));
  const cards = [];
  const args = ['--card', `--reports-dir=${dir}`, `--shows=${path.join(dir, 'shows.json')}`, `--dispositions=${path.join(dir, 'none')}`, `--now=${o.now}`];
  await weekly(args, (c) => { cards.push(c); return { action: 'created' }; }, async () => [], async () => [still]);
  const card = cards.find((c) => c.title === LONDON_TITLE);
  assert.match(card.notes, /Still Life at Theatre Royal Drury Lane \(key: london\|review-roundup-still-life/);
});
