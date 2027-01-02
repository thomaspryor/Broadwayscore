/**
 * BRO-10515: a show several outlets reviewed at ONE theatre outside London must be noticed. 41 of them had no page on
 * 2027-01-01. Headlines, addresses and standfirst openings are the real ones.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { missingShows, findProductions } = require('../../scripts/lib/uk-show-gaps.js');
const { findTours } = require('../../scripts/lib/uk-tour-gaps.js');
const { buildPlan, cardNotes, main, CARD_TITLE } = require('../../scripts/uk-show-gaps-weekly.js');
const { unlistedShows } = require('../../scripts/discover-mailplus-reviews.js');
const { extractGuardianReview, parseGuardianReviewsRss, guardianReadable, guardianReaderBlind, isCandidateStillMissing, buildShowTitleIndex } = require('../../scripts/lib/reverse-discovery.js');
const { ukVenueEntry } = require('../../scripts/lib/uk-regional-guardian.js');
const { stageOweGuardianCandidates } = require('../../scripts/lib/owe-guardian-staging.js');
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');

const row = (o, d, h, slug = o) => ({ o, d, h, u: `https://example.com/${slug}` });
const NIGHT_MUSIC = [
  row('thereviewshub', '2026-12-12', 'A Little Night Music – Royal Exchange Theatre, Manchester'),
  row('whatsonstage', '2026-12-11', 'A Little Night Music at the Royal Exchange Theatre, Manchester – review'),
  row('guardian', '2026-12-13', 'Green Wing’s Michelle Gomez dazzles in A Little Night Music, Sondheim’s waltz of sex and power', 'a-little-night-music-royal-exchange-theatre-manchester'),
];
const PAGE = { id: 'n', title: 'A Little Night Music', category: 'regional', tags: ['regional'], venue: 'Royal Exchange Theatre, Manchester', openingDate: '2026-12-11', closingDate: '2027-01-30' };

test('a show at one theatre is found from three outlets, and its house is known', () => {
  const [g, ...rest] = missingShows(NIGHT_MUSIC, []);
  assert.equal(rest.length, 0);
  assert.equal(g.title, 'A Little Night Music');
  assert.equal(g.town, 'manchester');
  assert.equal(g.entry.idKey, 'royal-exchange');
  assert.equal(missingShows(NIGHT_MUSIC.slice(1), []).length, 0, 'two outlets cannot make a score');
});

test('a show with a page is not listed, whatever else shares its title', () => {
  assert.equal(missingShows(NIGHT_MUSIC, [PAGE]).length, 0);
  assert.equal(missingShows(NIGHT_MUSIC, [{ ...PAGE, openingDate: '2019-03-01', closingDate: '2019-04-01' }]).length, 1, 'an older staging');
  assert.equal(missingShows(NIGHT_MUSIC, [{ ...PAGE, category: 'west-end', venue: 'Menier Chocolate Factory' }]).length, 1, 'a London run');
  assert.equal(missingShows(NIGHT_MUSIC, [{ ...PAGE, tags: ['regional', 'uk-tour'], venue: 'Leeds Playhouse, Leeds (UK Tour)' }]).length, 0, 'a stop of a listed tour');
});

test('the same panto title in two towns is two shows', () => {
  const rows = ['Nottingham Playhouse', 'King’s Theatre, Glasgow'].flatMap((house, i) => [
    row('thereviewshub', '2026-11-29', `Aladdin – ${house}`, `h${i}`), row('whatsonstage', '2026-11-29', `Aladdin at ${house} – review`, `w${i}`)]);
  assert.deepEqual(findProductions(rows).map((g) => g.town).sort(), ['glasgow', 'nottingham']);
});

test('a tour hides its own stops from this card, and a tour that ended long ago hides nothing', () => {
  const at = (title, h, day, n) => [row('thereviewshub', day, `${title} – ${h}`, `t${n}`), row('whatsonstage', day, `${title} at ${h} – review`, `u${n}`), row('thestage', day, `${title} review at ${h}`, `v${n}`)];
  const towns = (rows) => buildPlan({ rows, listings }, [{ ...PAGE, title: 'Other' }], RUN).shows.map((g) => g.town);
  assert.deepEqual(towns(['Leeds Playhouse', 'Nottingham Playhouse', 'Birmingham Hippodrome'].flatMap((h, i) => at('Hamilton', h, `2026-11-1${i}`, i))), []);
  const old = ['Leeds Playhouse', 'Nottingham Playhouse', 'Birmingham Hippodrome'].flatMap((h, i) => at('Hamilton', h, `2025-03-1${i}`, i));
  assert.deepEqual(towns([...old, ...at('Hamilton', 'Leeds Playhouse', '2026-12-10', 'n')]), ['leeds']);
});

test('a London house named like a town, a casting item and a Fringe venue are not missing shows', () => {
  const three = (h, d = '2026-12-10') => ['whatsonstage', 'thestage', 'theguardian'].map((o, i) => row(o, d, h, `${i}${h.length}`));
  const listed = (rows) => buildPlan({ rows, listings }, [{ ...PAGE, title: 'Other' }], RUN).shows.map((g) => `${g.key} | ${g.town}`);
  assert.deepEqual(listed(three('Teeth n Smiles review Duke of York s Theatre')), []);
  assert.deepEqual(listed(three('Matilda review at Cambridge Theatre')), []);
  assert.deepEqual(listed(three('Linus Karp review at Underbelly, Edinburgh')), []);
  const real = [row('whatsonstage', '2026-12-10', 'Some New Play review at Salford Lowry', 'a'), row('thestage', '2026-12-10', 'Some New Play review at Salford Lowry', 'b')];
  assert.deepEqual(listed([real[0], row('thereviewshub', '2026-12-10', 'Some New Play confirms casting – The Lowry, Salford', 'c')]), []);
  assert.equal(listed([...real, row('thereviewshub', '2026-12-10', 'Some New Play – The Lowry, Salford', 'c')]).length, 1);
});

test('the house table answers to either way round of a theatre name', () => {
  assert.equal(ukVenueEntry('Lyceum Theatre, Sheffield')?.idKey, 'sheffield-lyceum');
  assert.equal(ukVenueEntry('Sheffield Lyceum Theatre')?.idKey, 'sheffield-lyceum');
  assert.equal(ukVenueEntry('Royal Lyceum Theatre')?.idKey, 'royal-lyceum');
  assert.equal(ukVenueEntry('Lyceum Theatre'), undefined);
});

test('the Guardian alarm sounds when the theatre line disappears, not only when titles go unread', () => {
  assert.equal(guardianReaderBlind({ stage: 18, seen: 0, read: 0 }), true);
  assert.equal(guardianReaderBlind({ stage: 20, seen: 17, read: 16 }), false);
  assert.equal(guardianReaderBlind({ stage: 3, seen: 0, read: 0 }), false);
});

test('a person in front of a one-word title is never read as the show', () => {
  const r = extractGuardianReview({ title: 'Eddie Redmayne is a thrilling host', link: 'https://www.theguardian.com/stage/2026/dec/01/eddie-redmayne-cabaret-royal-exchange-theatre-manchester', description: '<p><strong>Royal Exchange theatre, Manchester</strong><br>A dark night</p>', categories: ['Theatre', 'Stage'] });
  assert.equal(r, null);
});

const RUN = { now: '2027-01-01T12:00:00Z' };
const listings = Object.fromEntries(['thereviewshub', 'whatsonstage', 'guardian', 'thestage', 'telegraph', 'standard', 'artsdesk', 'british-theatre'].map((o) => [o, '2027-01-01T10:00:00Z']));

test('weekly plan: lists the show, respects a decision, and a blind week is not a clean week', () => {
  const plan = buildPlan({ rows: NIGHT_MUSIC, listings }, [{ ...PAGE, title: 'Other' }], RUN);
  assert.equal(plan.shows.length, 1);
  assert.match(cardNotes(plan), /A Little Night Music at Royal Exchange Theatre \(house key royal-exchange\)/);
  const key = 'little night music|manchester';
  assert.ok(cardNotes(plan).includes(`key: ${key}`));
  assert.equal(buildPlan({ rows: NIGHT_MUSIC, listings }, [{ ...PAGE, title: 'Other' }], { ...RUN, dispositions: { [key]: { decision: 'x', decidedAt: '2026-12-31' } } }).shows.length, 0);
  const { thereviewshub, ...noHub } = listings;
  assert.equal(buildPlan({ rows: NIGHT_MUSIC, listings: noHub }, [PAGE], RUN).ok, false);
  assert.equal(buildPlan({ rows: NIGHT_MUSIC, listings, incomplete: ['thereviewshub'] }, [PAGE], RUN).ok, false);
});

test('a Daily Mail review of a show we do not list is the third outlet', () => {
  const leads = unlistedShows([
    { id: 1, headline: 'Send in the clowns', section: 'A Little Night Music', venue: 'Royal Exchange, Manchester', url: 'https://m.example/1', outlet: 'daily-mail', date: '2026-12-18' },
    { id: 2, headline: 'GIANT', why: 'no review heading or show title found' },
  ]);
  assert.equal(leads.length, 1);
  const two = NIGHT_MUSIC.slice(0, 2);
  assert.deepEqual(buildPlan({ rows: two, listings, leads }, [{ ...PAGE, title: 'Other' }], RUN).shows[0].outlets.sort(), ['daily-mail', 'thereviewshub', 'whatsonstage']);
});

test('two listed outlets are a lead to search on, one is not', () => {
  const plan = buildPlan({ rows: NIGHT_MUSIC.slice(0, 2), listings }, [{ ...PAGE, title: 'Other' }], RUN);
  assert.equal(plan.shows.length, 1);
  assert.match(cardNotes(plan), /search the web for more reviews first/);
  assert.equal(buildPlan({ rows: NIGHT_MUSIC.slice(0, 1), listings }, [{ ...PAGE, title: 'Other' }], RUN).shows.length, 0);
});

test('one show written two ways is one show: "&" lost in an address, an author in front', () => {
  const owain = [
    row('whatsonstage', '2026-11-18', 'Owain & Henry review – Michael Sheen leads the charge in a monumental production'),
    row('telegraph', '2026-11-19', 'owain and henry wales millennium centre'),
    row('thestage', '2026-11-19', 'owain henry review wales millennium centre cardiff'),
  ];
  const [o] = missingShows(owain, []);
  assert.deepEqual([o?.town, o?.outlets.length], ['cardiff', 3]);
  const mirror = [
    row('thereviewshub', '2026-09-13', 'Agatha Christie’s The Mirror Crack’d – Mill at Sonning'),
    row('thestage', '2026-09-13', 'the mirror crackd review mill at sonning miss marple liza goddard'),
    row('west-end-best-friend', '2026-09-14', 'Review: THE MIRROR CRACK’D, The Mill at Sonning'),
  ];
  assert.deepEqual(missingShows(mirror, []).map((g) => g.outlets.length), [3]);
  const tour = ['Norwich Theatre Royal', 'Lowry, Salford', 'Leeds Playhouse'].map((h, i) => row('thereviewshub', `2026-10-0${i + 1}`, `Owain & Henry – ${h}`, `hub${i}`));
  const [t] = findTours([...tour, row('thestage', '2026-10-03', 'owain henry review leeds playhouse')], { minOutlets: 2 });
  assert.deepEqual(t?.outlets.sort(), ['thereviewshub', 'thestage']);
  const mixed = [...tour.slice(0, 2), row('thereviewshub', '2026-10-03', 'Owain Henry – Leeds Playhouse'), row('thestage', '2026-10-03', 'owain henry review leeds playhouse')];
  assert.equal(findTours(mixed, { minOutlets: 2 })[0]?.houses.length, 3);
});

test('a theatre name other towns share proves no town, and a town named beside it wins', () => {
  const at = (h) => findProductions([row('whatsonstage', '2026-11-01', `Dracula review – ${h}`)])[0]?.town;
  assert.equal(at('Corn Exchange, Cambridge'), 'cambridge');
  assert.equal(at('King’s Theatre, Edinburgh'), 'edinburgh');
  assert.equal(at('Lyric Theatre'), undefined, 'London and New York have one too');
  assert.equal(at('Corn Exchange, Newbury'), 'newbury');
  assert.equal(at('Curve'), 'leicester');
});

test('a tour or a decision written with "and" still covers the show when an outlet drops it', () => {
  const towns = ['Norwich Theatre Royal', 'Lowry, Salford', 'Leeds Playhouse'];
  const hub = towns.map((h, i) => row('thereviewshub', `2026-12-0${i + 1}`, `Owain & Henry – ${h}`, `hub${i}`));
  const rows = [...hub, row('thestage', '2026-12-02', 'owain henry review norwich theatre royal'), row('whatsonstage', '2026-12-02', 'Owain & Henry review – Norwich Theatre Royal')];
  const listed = (rs, dispositions) => buildPlan({ rows: rs, listings }, [PAGE], { ...RUN, dispositions }).shows.map((g) => g.key);
  assert.deepEqual(listed(rows), [], 'the tour card has it');
  const one = rows.filter((r) => /norwich/i.test(r.h));
  assert.equal(listed(one).length, 1);
  assert.deepEqual(listed(one, { 'owain and henry|norwich': { decision: 'not-added', decidedAt: '2026-12-30' } }), []);
});

test('the command files one card, and fails loudly when the Mail leads are missing', (t) => {
  const dir = makeTmpDir(t, 'uk-gaps-');
  const by = (o) => NIGHT_MUSIC.filter((r) => r.o === o).map((r) => ({ url: r.u, headline: r.h, publishDate: r.d }));
  for (const [outletId, generatedAt] of Object.entries(listings)) writeFileSync(join(dir, `${outletId}.manifest.json`), JSON.stringify({ outletId, generatedAt, items: by(outletId) }));
  const shows = join(dir, 'shows.json');
  writeFileSync(shows, JSON.stringify([{ ...PAGE, title: 'Other' }]));
  const cards = [];
  const args = ['--card', `--reports-dir=${dir}`, `--shows=${shows}`, `--now=${RUN.now}`, `--dispositions=${join(dir, 'none')}`];
  const file = (c) => { cards.push(c); return { action: 'created' }; };
  assert.equal(main(args, file), 0);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].title, CARD_TITLE);
  assert.equal(main([...args, `--leads=${join(dir, 'missing.json')}`], file), 1);
  // Too few listings: a card of its own, not silence.
  cards.length = 0;
  assert.equal(main([...args, `--now=2027-02-01T12:00:00Z`, `--reports-dir=${dir}`], file), 1);
  assert.equal(cards.length, 0, 'the tour finder reports a stale Reviews Hub');
  for (const o of Object.keys(listings).slice(1)) writeFileSync(join(dir, `${o}.manifest.json`), JSON.stringify({ outletId: o, generatedAt: '2026-11-01', items: by(o) }));
  assert.equal(main(args, file), 1);
  assert.match(cards[0].title, /could not read/);
});

// ── The Guardian's sentence headlines ──
const item = (title, slug, lead, rest, ...tags) => ({ title, link: `https://www.theguardian.com/stage/2026/dec/13/${slug}`, description: `&lt;p&gt;&lt;strong&gt;${lead}&lt;br&gt;&lt;/strong&gt;${rest}&lt;/p&gt; &lt;a href="x"&gt;Continue reading...&lt;/a&gt;`, categories: ['Theatre', 'Stage', ...tags] });
const SENTENCES = [
  [item('Green Wing’s Michelle Gomez dazzles in A Little Night Music, Sondheim’s waltz of sex and power', 'a-little-night-music-royal-exchange-theatre-manchester', 'Royal Exchange theatre, Manchester', 'The musical inspired by an Ingmar Bergman film', 'Stephen Sondheim'), 'A Little Night Music', 'uk-regional'],
  [item('You’ve been sleighed! The RSC’s merry Three Musketeers goes all in for glam rock', 'the-three-musketeers-review-royal-shakespeare-theatre-stratford-upon-avon-told-by-an-idiot', 'Royal Shakespeare theatre, Stratford-upon-Avon', 'Trumpet rapiers in Told By an Idiot’s anarchic take', 'Told By An Idiot'), 'The Three Musketeers', 'uk-regional'],
  [item('French and Saunders, reunited after 17 years, playing Cinderella’s ultra-lewd ugly sisters? Oh yes it is!', 'cinderella-london-palladium-review-french-and-saunders', 'London Palladium', 'The script is bluer than Prince Charming’s blood', 'Dawn French'), 'Cinderella', 'west-end'],
  [item('Elvis has left the cemetery in zany body-snatching caper The King’s Ransom', 'elvis-presley-the-kings-ransom-donmar-warehouse-london', 'Donmar Warehouse, London', 'An extraordinary real-life plot', 'Elvis Presley'), 'The King’s Ransom', 'west-end'],
  [item('Bamboozled by toothpaste and fillet-o-fish, Gorby’s liberated Russians try to make a killing', 'mother-russia-review-hampstead-theatre-lauren-yee-soviet-perestroika', 'Hampstead theatre, London', 'Lauren Yee’s parody-stuffed Mother Russia follows a shell-suited arriviste', 'Russia'), 'Mother Russia', 'west-end'],
  [item('In One Day’s musical makeover, a lifetime of love flies past – it needs to slow down', 'one-day-the-musical-garrick-theatre-london', 'Garrick theatre, London', 'David Nicholls’ beloved romance is back', 'David Nicholls'), 'One Day the Musical', 'west-end'],
];

test('Guardian sentence headlines give up the title and the theatre', () => {
  for (const [it, title, market] of SENTENCES) {
    const r = extractGuardianReview(it);
    assert.deepEqual([r?.title, r?.market], [title, market], it.link);
  }
});

test('no title is better than a wrong one', () => {
  const none = [
    item('Dylan Moran goes looking for trouble and disappears off the beaten track', 'dylan-moran-looking-for-trouble-review', 'Royal & Derngate, Northampton', 'Baffling'),
    item('Dr Seuss’s Grinch steals Christmas – and every single scene – in a cheeky musical treat', 'dr-seusss-how-the-grinch-stole-christmas-the-musical-leeds-playhouse', 'Leeds Playhouse', 'A treat'),
    item('You will not stop laughing at Thick & Tight’s fab cabaret', 'thick-tight-cabaret-camp-as-christmas-southbank', 'Southbank Centre, London', 'The duo’s Camp as Christmas is a gloriously silly blend'),
  ];
  for (const it of none) assert.equal(extractGuardianReview(it), null, it.link);
  // A feature has no theatre line.
  assert.equal(extractGuardianReview({ ...SENTENCES[0][0], description: '&lt;p&gt;The folk hero leads musical action&lt;/p&gt;' }), null);
  // Stand-up at a theatre is not a show of ours.
  assert.equal(extractGuardianReview({ ...SENTENCES[0][0], categories: ['Comedy', 'Stage'] }), null);
});

test('the theatre line outranks a company tag: an RSC tour stop is not filed at Stratford', () => {
  const it = item('Hamlet review – a stormy night', 'hamlet-review', 'Theatre Royal, Newcastle', 'The RSC on tour', 'Royal Shakespeare Company');
  assert.equal(extractGuardianReview(it), null);
});

test('a theatre line with no town leaves the market to the tags', () => {
  const old = item('Tru review – sharp', 'tru-review', 'Old Vic', 'x', 'Old Vic');
  assert.equal(extractGuardianReview(old)?.market, 'west-end');
  assert.equal(extractGuardianReview(item('Tru review – sharp', 'tru-review', 'Booth theatre, Broadway', 'x'))?.market, 'nyc');
});

test('a name the Guardian tags in front still matches the page that carries it', () => {
  const r = extractGuardianReview(item('Smutty carols, dancing trees and a Velvet Underground song about Santa', 'taylor-mac-holiday-sauce-review', 'Soho Theatre Walthamstow, London', 'Taylor Mac and co’s maximalist festive show Holiday Sauce', 'Taylor Mac'));
  assert.equal(r.title, 'Holiday Sauce');
  const shows = [{ id: 't', title: 'Taylor Mac: Holiday Sauce', slug: 't', status: 'open', category: 'off-west-end', openingDate: '2026-12-17' }];
  const ctx = { shows, nycIndex: buildShowTitleIndex([], 'nyc'), weIndex: buildShowTitleIndex(shows, 'we'), ukShows: [], isSameProduction: () => false };
  const c = { ...r, source: 'guardian-review', url: 'x', date: '2026-12-18' };
  assert.equal(isCandidateStillMissing(c, ctx), false);
  assert.equal(isCandidateStillMissing({ ...c, alsoAs: undefined }, ctx), true);
});

test('a London review whose address has no "-review-" is staged from its theatre line', () => {
  const it = item('Political thriller Global Majority is wild, weird and leaves you well and truly foxed', 'global-majority-bush-theatre-london', 'Bush theatre, London', 'An interrogation');
  const c = { ...extractGuardianReview(it), source: 'guardian-review', url: it.link, date: '2026-12-06T12:00:00Z' };
  assert.equal(stageOweGuardianCandidates([c], { shows: [] }).rows[0]?.title, 'Global Majority');
});

test('the reader says when it goes blind, even if a few headlines still say "review"', () => {
  const unreadable = (n) => item(`Headline ${n} says nothing about it`, `something-else-${n}-soho`, 'Soho theatre, London', 'x');
  const feed = [item('Hamlet review – stormy', 'hamlet-review', 'Old Vic, London', 'x'), item('Tru review – sharp', 'tru-review', 'Menier, London', 'x'), ...[1, 2, 3, 4, 5, 6].map(unreadable)];
  const read = feed.map(guardianReadable);
  assert.equal(guardianReaderBlind({ seen: read.filter((r) => r.seen).length, read: read.filter((r) => r.read).length }), true);
  const good = SENTENCES.map(([it]) => guardianReadable(it));
  assert.equal(guardianReaderBlind({ seen: good.length, read: good.filter((r) => r.read).length }), false);
  const xml = '<item><title>T</title><link>l</link><description>&lt;p&gt;&lt;strong&gt;Old Vic&lt;/strong&gt;&lt;/p&gt;</description></item>';
  assert.match(parseGuardianReviewsRss(xml)[0].description, /Old Vic/);
});
