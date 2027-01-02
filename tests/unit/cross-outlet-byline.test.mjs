// BRO-10359: a review credited to another outlet's critic is settled by the page's own printed name, in the run before
// the morning check. Before, the row only listed them and a session had to look each time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([{ id: 'spamalot-2023', title: 'Spamalot', market: 'broadway', openingDate: '2023-11-16' }]));
const B = require('../../scripts/lib/cross-outlet-byline.js');
const { readPage, publishedDoubts } = require('../../scripts/settle-cross-outlet-bylines.js');
const { isTriagedOut } = require('../../scripts/lib/cross-outlet-triage.js');
const { REPAIRS } = require('../../scripts/lib/morning-repairs.js');

const URL_ = 'https://www.newyorktheatreguide.com/reviews/review-of-lobby-hero';
const body = 'Kenneth Lonergan returns to a quiet lobby where a guard cannot keep a secret from the police officers upstairs. '.repeat(8);
const review = (over = {}) => ({ showId: 'lobby-hero-2018', outletId: 'nytg', criticName: 'William Wolf', url: URL_, fullText: body, ...over });
const show = { id: 'lobby-hero-2018', title: 'Lobby Hero', cast: [{ name: 'Michael Cera' }] };
const page = (author, text = body, title = 'Lobby Hero') => `<html><head><title>${title}</title><script type="application/ld+json">{"@type":"NewsArticle","author":{"@type":"Person","name":"${author}"}}</script></head><body><article><h1>${title}</h1><p>${text}</p></article></body></html>`;
const fetching = (html) => async () => ({ content: html });
const NOW = new Date().toISOString(); // the real clock: isUnverifiable lapses after 30 days, so a fixed date would fail in a month

const names = (only, ...more) => ({ names: [only, ...more].filter(Boolean), only });
const none = () => null;

test('the page confirms or corrects the name; an unreadable page never takes a name away', () => {
  assert.equal(B.decide(review(), names('William Wolf'), true), 'confirm');
  assert.equal(B.decide(review(), names('Kathleen Campion'), true), 'correct');
  assert.equal(B.decide(review(), names('Kathleen Campion', 'William Wolf'), true), 'confirm', 'any author on the page counts');
  assert.equal(B.decide(review(), { names: ['Kathleen Campion'], only: null }, true), 'retry', 'a page that may not correct');
  assert.equal(B.decide(review(), null, true), 'retry');
  const tried = B.apply(review(), 'retry', NOW, 'the page did not open');
  assert.equal(B.tooSoon(tried, Date.parse(NOW) + 3_600_000), true, 'an hour later is the same failure');
  assert.equal(B.tooSoon(tried, Date.parse(NOW) + 24 * 3_600_000), false);
  assert.equal(B.decide(tried, null, true), 'unverifiable');
  for (const other of [{ url: 'https://x.com/other' }, { criticName: 'Gillian Russo' }]) {
    assert.equal(B.decide({ ...tried, ...other }, null, true), 'retry', 'a new link or name starts again');
    assert.equal(B.tooSoon({ ...tried, ...other }, Date.parse(NOW)), false);
  }
  assert.equal(B.decide(tried, null, false), 'keep');
  assert.equal(B.apply(tried, 'unverifiable', NOW).criticName, 'William Wolf');
  assert.equal(B.decide(B.apply(review(), 'refused', NOW), null, true), 'retry', 'a refused correction is not a page without a name');
});

test('a settled review no longer counts as a suspect, and keeps the name it had on record', () => {
  assert.equal(isTriagedOut(review(), none), false);
  assert.equal(isTriagedOut(B.apply(review(), 'confirm', NOW), none), true);
  const c = B.corrected(review(), 'Kathleen Campion', NOW);
  assert.equal(isTriagedOut(c, none), true);
  assert.equal(c.crossOutletOriginalCritic, 'William Wolf');
  assert.equal(isTriagedOut(B.copy(review(), 'nytg--kathleen-campion.json', 'Kathleen Campion', NOW), none), true);
  const gone = B.apply(review(), 'unverifiable', NOW);
  assert.equal(isTriagedOut(gone, none), true);
  assert.equal(isTriagedOut({ ...gone, criticName: 'Gillian Russo' }, none), false, 'a later name is a new question');
  assert.equal(isTriagedOut({ ...gone, url: `${URL_}-2` }, none), false);
  assert.equal(isTriagedOut(B.apply(review(), 'retry', NOW), none), false, 'an unread page stays listed');
  assert.equal(isTriagedOut(B.apply(review(), 'refused', NOW), none), false, 'a name the page contradicts stays listed');
  assert.equal(isTriagedOut(review({ criticNameManual: true }), none), true);
});

test('each accepted credit gets one read of its page; hand-set and locked ones none', () => {
  const ok = review({ crossOutletVerified: true });
  assert.equal(B.verifiedUnread(ok), true);
  assert.equal(B.verifiedUnread(B.apply(ok, 'keep', NOW)), false);
  assert.equal(B.verifiedUnread({ ...ok, duplicateOf: 'x.json' }), false);
  assert.equal(B.verifiedUnread({ ...ok, criticNameManual: true }), false);
  assert.equal(B.verifiedUnread({ ...ok, _locked: true }), false);
  assert.equal(B.verifiedUnread(review()), false);
});

test('page data never overrides what the outlet rule or the printed credit says', () => {
  assert.deepEqual(B.namesOnPage({ criticName: null, source: 'outlet-rule-none' }, ['David Gordon']), { names: [], only: null }, 'TheaterMania posting editor');
  assert.deepEqual(B.namesOnPage({ criticName: 'Zachary Stewart', source: 'outlet-rule' }, ['David Gordon']), names('Zachary Stewart'));
  assert.deepEqual(B.namesOnPage({ criticName: null, source: null }, ['Kenneth Lonergan'], ['Kenneth Lonergan']), names(null), 'the playwright did not review it');
  assert.equal(B.namesOnPage({ criticName: null, source: null }, ['A Person', 'B Person']).only, null);
  assert.equal(B.namesOnPage({ criticName: 'A Person', source: 'markup', bylineConflict: { visible: 'B Person' } }, []).only, null);
});

test('the name is read off this review\'s page only', async () => {
  const registry = { outlets: { nytg: { domain: 'newyorktheatreguide.com' } } };
  const read = (over, html, opts = {}) => readPage(review(over), show, { registry, fetchPage: fetching(html), ...opts });
  assert.equal((await read({}, page('Kathleen Campion'))).page.only, 'Kathleen Campion');
  // Cult of Love, Hollywood Reporter: the link opens a film still credited to a photo editor.
  assert.equal((await read({}, page('Peter Tomka', 'The Beekeeper Everett H 2024', 'Still 6'))).page, null);
  assert.equal((await read({ fullText: '' }, page('Peter Tomka', 'The Beekeeper Everett H 2024', 'Still 6'))).page, null);
  // Nothing stored to compare: a news item names the show too, so it may confirm and never correct.
  const news = (await read({ fullText: '' }, page('Kathleen Campion'))).page;
  assert.deepEqual([news.only, news.names.includes('Kathleen Campion')], [null, true]);
  assert.equal((await read({ url: 'https://www.broadwayworld.com/article/Review-Roundup-LOBBY-HERO-20180326' }, page('A.A. Cristi'))).page, null, 'a roundup names its compiler');
  assert.equal((await read({ url: 'https://variety.com/2018/lobby-hero' }, page('William Wolf'))).page, null, "another outlet's page says nothing about this one");
});

test('only a page that did not open is worth a paid try', async () => {
  const registry = { outlets: { nytg: { domain: 'newyorktheatreguide.com' } } };
  const blocked = async (fetchPage) => (await readPage(review(), show, { registry, fetchPage })).blocked;
  assert.equal(await blocked(async () => { throw new Error('blocked'); }), true);
  assert.equal(await blocked(fetching(page('Peter Tomka', 'A gallery of film stills from the year, chosen by our photo desk for readers. '.repeat(12), 'Stills'))), false);
  assert.equal(await blocked(fetching(page('Staff'))), false);
});

test('a copy of a review already filed under its real critic points at it', () => {
  const real = review({ criticName: 'Kathleen Campion' });
  assert.equal(B.copyOf(review(), 'Kathleen Campion', [['nytg--kathleen-campion.json', real]]), 'nytg--kathleen-campion.json');
  for (const over of [{ url: `${URL_}-2` }, { outletId: 'variety' }, { duplicateOf: 'y.json' }, { wrongShow: true }, { criticName: 'Gillian Russo' }]) {
    assert.equal(B.copyOf(review(), 'Kathleen Campion', [['a.json', { ...real, ...over }]]), null, JSON.stringify(over));
  }
});

test('it runs before the Unknown-critic backfill, and the morning repairs name its row', () => {
  const yml = readFileSync(new URL('../../.github/workflows/enrich-reviews.yml', import.meta.url), 'utf8');
  const at = yml.indexOf('node scripts/settle-cross-outlet-bylines.js --apply');
  assert.ok(at > 0 && at < yml.indexOf('node scripts/backfill-unknown-critics.js'));
  assert.ok(REPAIRS.find((r) => r.workflow === 'enrich-reviews.yml').rows.includes('Data quality: cross-outlet attribution drift'));
});

// BRO-7391: the reviews behind the row in November and December 2026 (BRO-6860, 6976, 7038, 10147), each settled by
// hand at the time. On 2026-12-31 the same reader named the right critic on three pages and could not read the others.
const PAST = [
  ['theatrely', 'Christian Lewis', true], ['dctheatrescene', 'Richard Seff', true], ['newsday', 'Joe Dziemianowicz', true],
  ['theatermania', 'Iris Fanger'], ['cervelli-on-stage', 'Joseph Cervelli'], ['curtainup', 'Elizabeth Ahlfors'], ['howlround', 'Jonathan Mandell'],
  ['dailybeast', 'Janice Kaplan'], ['washpost', 'Mark Kennedy'], ['nytg', 'Diandra Rivera'],
];
test('BRO-7391: every past case leaves the list by itself, at the latest on the second night', () => {
  const nights = [new Date(Date.parse(NOW) - 86_400_000).toISOString(), NOW];
  for (const [outletId, criticName, readable] of PAST) {
    const page = readable ? names(criticName) : null;
    let d = review({ outletId, criticName });
    assert.equal(isTriagedOut(d, none), false, `${outletId} starts on the list`);
    let reads = 0;
    for (const at of nights) {
      if (isTriagedOut(d, none)) break;
      assert.equal(B.tooSoon(d, Date.parse(at)), false);
      d = B.apply(d, B.decide(d, page, true), at);
      reads++;
    }
    assert.equal(isTriagedOut(d, none), true, `${outletId}--${criticName} is still listed`);
    assert.equal(reads, readable ? 1 : 2);
    assert.equal(d.criticName, criticName, 'the credit is never lost on the way');
  }
});

// BRO-9183: credits that only look wrong next to what else is published.
const at = (file, outletId, criticName) => ({ file, outletId, criticName });
test('one link published under two critics of one outlet is a question; a spelling difference or another outlet is not', () => {
  const groups = [
    { showId: 'home-2024', key: 'k1', members: [at('a.json', 'vulture', 'Amelia Merrill'), at('b.json', 'vulture', 'Jackson McHenry')] },
    { showId: 'x-2020', key: 'k2', members: [at('a.json', 'variety', 'Marilyn Stasio'), at('b.json', 'variety', 'Marilyn  stasio')] },
    { showId: 'y-2020', key: 'k3', members: [at('a.json', 'variety', 'Marilyn Stasio'), at('b.json', 'nytimes', 'Ben Brantley')] },
    { showId: 'z-2020', key: 'k4', members: [at('a.json', 'variety', 'Marilyn Stasio'), at('b.json', 'variety', 'Unknown'), at('c.json', 'variety', null)] },
  ];
  assert.deepEqual(B.sameLinkTwoCritics(groups), ['home-2024/a.json', 'home-2024/b.json']);
});

test('a critic\'s stray review for an outlet in a year spent at another is listed (Isherwood at Variety, 2007); a shared year is not', () => {
  const row = (showId, outletId, criticName, publishDate) => ({ showId, outletId, criticName, publishDate });
  const times = [1, 2, 3, 4].map((n) => row(`t${n}-2007`, 'nytimes', 'Charles Isherwood', `2007-0${n}-01`));
  const stray = row('cyrano-de-bergerac-2007', 'variety', 'Charles Isherwood', 'November 1, 2007');
  const keys = B.loneCredits([...times, stray, row('old-1999', 'variety', 'Charles Isherwood', '1999-01-01'), row('u-2007', 'variety', 'Unknown', '2007-01-01')]);
  assert.deepEqual([...keys], [B.creditKey('cyrano-de-bergerac-2007', 'variety', 'Charles Isherwood')]);
  assert.equal(B.loneCredits([...times.slice(0, 3), stray]).size, 0, 'three reviews a year do not make a home outlet');
  const three = [1, 2, 3].map((n) => row(`v${n}-2007`, 'variety', 'Charles Isherwood', '2007-05-01'));
  assert.equal(B.loneCredits([...times, ...three]).size, 0, 'three at the second outlet is a second job');

  const file = { outletId: 'variety', criticName: 'Charles Isherwood', url: URL_ };
  const unread = (over) => B.loneUnread({ ...file, ...over }, 'cyrano-de-bergerac-2007', keys);
  assert.equal(unread({}), true);
  assert.equal(unread(B.apply(file, 'confirm', NOW)), false, 'read once');
  assert.equal(unread({ criticNameManual: true }), false);
  assert.equal(unread({ duplicateOf: 'x.json' }), false);
  assert.equal(unread({ url: null }), false);
  assert.equal(B.loneUnread(file, 'other-2007', keys), false);
  const outage = B.apply(file, 'keep', NOW);
  const later = (days) => B.loneUnread(outage, 'cyrano-de-bergerac-2007', keys, Date.parse(NOW) + days * 86400000);
  assert.deepEqual([later(1), later(31)], [false, true], 'a page that would not open is tried again a month on');
});

test("a page that shortens the credited name settles nothing and never replaces it (Mildly Bitter's 'Nicole S')", () => {
  const d = review({ criticName: 'Nicole Serratore' });
  for (const n of ['Nicole S', 'Nicole S.', 'Nicole', 'Serratore', 'S']) assert.equal(B.decide(d, { names: [n], only: n }, true), 'retry', n);
  for (const n of ['Nicole T', 'Nick S', 'Nicole Smith']) assert.equal(B.decide(d, { names: [n], only: n }, true), 'correct', n);
});

test('a doubt the page already settled is not read again', () => {
  assert.equal(B.settled(review()), false);
  assert.equal(B.settled(B.apply(review(), 'confirm', NOW)), true);
  assert.equal(B.settled(B.apply(review(), 'unverifiable', NOW)), true);
  assert.equal(B.settled(B.apply(review(), 'unverifiable', NOW), Date.parse(NOW) + 31 * 86400000), false);
  assert.equal(B.settled(B.apply(review(), 'retry', NOW)), false);
  assert.equal(B.settled({ ...B.apply(review(), 'confirm', NOW), criticName: 'Gillian Russo' }), false);
});

test('the copy is found when the two links differ by http and www only (Time and the Conways, Deadline)', () => {
  const d = review({ url: 'http://deadline.com/2017/10/time-and-the-conways-review-1202185719/', outletId: 'deadline' });
  const right = { ...d, url: 'https://www.deadline.com/2017/10/time-and-the-conways-review-1202185719/', criticName: 'Jeremy Gerard' };
  assert.equal(B.copyOf(d, 'Jeremy Gerard', [['deadline--jeremy-gerard.json', right]]), 'deadline--jeremy-gerard.json');
  assert.equal(B.copyOf(d, 'Jeremy Gerard', [['deadline--jeremy-gerard.json', right]], () => false), null, 'a file the site hides keeps nothing');
  assert.equal(B.copyOf(d, 'Jeremy Gerard', [['deadline--jeremy-gerard.json', { ...right, url: 'https://deadline.com/2017/10/other-1202185720/' }]]), null);
});

test('a shown file under the wrong name takes the right one from the file held as its copy', () => {
  const { copyOfShown } = require('../../scripts/lib/held-out-settlement.js');
  const { isHeldCopy } = require('../../scripts/lib/same-url-live-groups.js');
  const d = review({ criticName: 'William Wolf' });
  const right = review({ criticName: 'Kathleen Campion', wrongProduction: true });
  const held = copyOfShown(right, 'H', 'nytg--william-wolf.json');
  const take = (sib) => B.takeName(d, 'nytg--william-wolf.json', 'Kathleen Campion', [['nytg--kathleen-campion.json', sib]], isHeldCopy);
  const t = take(held);
  assert.equal(t.shown.criticName, 'Kathleen Campion');
  assert.equal(t.shown.crossOutletOriginalCritic, 'William Wolf');
  assert.equal(B.settled(t.shown), true, 'not read again tomorrow');
  assert.deepEqual([t.twin, t.twinRecord.duplicateOf, t.twinRecord.wrongProduction], ['nytg--kathleen-campion.json', 'nytg--william-wolf.json', true]);
  assert.equal(take(right), null, 'held for a reason of its own: left alone');
  assert.equal(take({ ...held, url: 'https://www.newyorktheatreguide.com/reviews/other' }), null);
  // Already marked a copy of the shown file (Vulture's Home, 2024): the name moves over and it stays the copy.
  const copyAlready = { ...right, duplicateOf: 'nytg--william-wolf.json' };
  assert.deepEqual([take(copyAlready).shown.criticName, take(copyAlready).twinRecord.duplicateOf], ['Kathleen Campion', 'nytg--william-wolf.json']);
  assert.equal(take({ ...right, duplicateOf: 'nytg--other.json' }), null, 'a copy of some other file says nothing here');
});

test('publishedDoubts lists both files of a shared link and both of one critic at two outlets, and nothing else', () => {
  const dir = mkdtempSync(join(tmpdir(), 'doubts-'));
  try {
    const put = (showId, file, rec) => { mkdirSync(join(dir, showId), { recursive: true }); writeFileSync(join(dir, showId, file), JSON.stringify({ showId, ...rec })); };
    const link = 'https://www.vulture.com/article/home-review-2024.html';
    put('home-2024', 'vulture--amelia-merrill.json', { outletId: 'vulture', criticName: 'Amelia Merrill', url: link, fullText: body, contentTier: 'complete' });
    put('home-2024', 'vulture--jackson-mchenry.json', { outletId: 'vulture', criticName: 'Jackson McHenry', url: link, fullText: body, contentTier: 'complete' });
    put('home-2024', 'variety--frank-rizzo.json', { outletId: 'variety', criticName: 'Frank Rizzo', url: 'https://variety.com/2024/home-1/', fullText: body, contentTier: 'complete' });
    put('oslo-2017', 'rollingstone--jesse-green.json', { outletId: 'rollingstone', criticName: 'Jesse Green', url: 'https://rollingstone.com/oslo/' });
    put('oslo-2017', 'vulture--jesse-green.json', { outletId: 'vulture', criticName: 'Jesse Green', url: 'https://vulture.com/oslo.html' });
    put('oslo-2017', 'ew--other-person.json', { outletId: 'ew', criticName: 'Other Person', url: 'https://ew.com/oslo/' });
    const rows = ['rollingstone', 'vulture'].map((outletId) => ({ showId: 'oslo-2017', outletId, outlet: outletId, criticName: 'Jesse Green', url: `https://${outletId}.com/oslo` }));
    // Held only because the other file shows the link, and under another name: the shown one still has to be read.
    const held = require('../../scripts/lib/held-out-settlement.js').copyOfShown({ outletId: 'theatermania', criticName: 'Cy Dee', url: 'https://theatermania.com/how/', contentTier: 'complete', wrongShow: true }, 'H', 'theatermania--a-b.json');
    put('how-2023', 'theatermania--a-b.json', { outletId: 'theatermania', criticName: 'Ann Bee', url: 'https://theatermania.com/how/', contentTier: 'complete' });
    put('how-2023', 'theatermania--c-d.json', held);
    put('how-2023', 'theatermania--e-f.json', { ...held, criticName: 'Ed Eff', url: 'https://theatermania.com/how/?a=1', fullText: body }); // changed since it was held
    assert.deepEqual([...publishedDoubts(rows, dir)].sort(), [
      'home-2024/vulture--amelia-merrill.json', 'home-2024/vulture--jackson-mchenry.json', 'how-2023/theatermania--a-b.json', 'how-2023/theatermania--c-d.json',
      'oslo-2017/rollingstone--jesse-green.json', 'oslo-2017/vulture--jesse-green.json']);
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

test('a shown review whose own copy names someone else is read; other copies raise no question', () => {
  const shown = review({ outletId: 'nytimes', outlet: 'The New York Times', criticName: 'Calum Marsh' });
  const copy = { ...shown, criticName: 'Jesse Green', duplicateOf: 'a.json' };
  const ask = (s, c) => B.copyDisputes([['a.json', s], ['b.json', c]]);
  assert.deepEqual(ask(shown, copy), ['a.json']);
  assert.deepEqual(ask(shown, { ...copy, criticName: 'Calum Marsh' }), []);
  assert.deepEqual(ask(shown, { ...copy, criticName: 'The New York Times' }), [], 'the outlet is not a person');
  assert.deepEqual(ask(shown, { ...copy, criticName: 'Unknown' }), []);
  assert.deepEqual(ask(shown, { ...copy, url: 'https://www.nytimes.com/other' }), [], 'another article');
  assert.deepEqual(ask(shown, { ...copy, url: shown.url.replace('https://www.', 'http://') }), ['a.json'], 'the same link spelled another way');
  assert.deepEqual(ask({ ...shown, duplicateOf: 'c.json' }, copy), [], 'the file itself is hidden');
  assert.deepEqual(ask(B.apply(shown, 'confirm'), copy), [], 'its page was read');
});

test('a house name on the page never replaces a person', () => {
  const d = review({ criticName: 'Nilgün Yusuf' });
  const page = (only) => ({ names: [only], only });
  assert.equal(B.decide(d, page('The Reviews Hub - London'), true), 'retry');
  assert.equal(B.decide(d, page('Jane Darcy'), true), 'correct');
  assert.equal(B.decide({ ...d, criticName: 'The Reviews Hub - London' }, page('Nilgün Yusuf'), true), 'correct');
  assert.equal(B.decide({ ...d, criticName: 'The Reviews Hub - London' }, page('The Reviews Hub - London'), false), 'keep', 'printing the house name proves no writer');
});

test('the kept file never points back at its copy, through the real write guard (Spamalot, Vulture)', () => {
  const { safeWriteReview } = require('../../scripts/lib/review-write-guard.js');
  const dir = join(mkdtempSync(join(tmpdir(), 'keeper-')), 'review-texts', 'spamalot-2023');
  mkdirSync(dir, { recursive: true });
  try {
    const url = 'https://www.vulture.com/2023/11/spamalot.html';
    const kept = { ...review({ outletId: 'vulture', criticName: 'Sara Holdren', url }), showId: 'spamalot-2023', duplicateTextOf: 'vulture--jackson-mchenry.json' };
    const copy = B.copy({ ...kept, criticName: 'Jackson McHenry', duplicateTextOf: undefined }, 'vulture--sara-holdren.json', 'Sara Holdren');
    const files = [['vulture--sara-holdren.json', kept], ['vulture--jackson-mchenry.json', copy]];
    for (const [n, r] of files) writeFileSync(join(dir, n), JSON.stringify(r));
    const [[name, freed]] = B.bothWays(files);
    assert.equal(name, 'vulture--sara-holdren.json');
    assert.equal(safeWriteReview(join(dir, name), freed, { force: true }).wrote, true);
    const now = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    assert.equal(now.duplicateTextOf, undefined, 'the guard does not put the pointer back');
    assert.deepEqual(B.bothWays([[name, now], files[1]]), []);
    assert.equal(B.freeKeeper({ ...kept, duplicateTextOf: 'vulture--other.json' }, 'vulture--jackson-mchenry.json'), null, 'a pointer at another file stays');
    // Marking the copy frees the kept file first, whichever of the two is kept.
    const d = { ...copy, duplicateOf: undefined, duplicateReason: undefined };
    const writes = B.retire(d, files[1][0], name, kept, 'Sara Holdren');
    assert.deepEqual(writes.map(([n]) => n), [name, files[1][0]]);
    assert.equal(writes[0][1].duplicateTextOf, undefined);
    assert.equal(B.retire(d, files[1][0], name, now, 'Sara Holdren').length, 1);
    const taken = B.takeName({ ...d, duplicateTextOf: name }, files[1][0], 'Sara Holdren', [[name, { ...now, duplicateOf: files[1][0] }]], () => false);
    assert.equal(taken.shown.duplicateTextOf, undefined, 'the shown file is freed too');
    // A file set by hand is never rewritten, and its pair is left whole.
    const locked = { ...kept, _locked: true };
    assert.deepEqual(B.bothWays([[name, locked], files[1]]), []);
    assert.deepEqual(B.retire(d, files[1][0], name, locked, 'Sara Holdren'), []);
  } finally { rmSync(join(dir, '..', '..'), { recursive: true, force: true, maxRetries: 5 }); }
});

test('a name held by a second file is tried again in the next run, a page that failed is not (Home, Vulture)', () => {
  const at = '2027-01-01T20:14:52.144Z';
  const now = Date.parse(at) + 3600e3;
  const d = review({ outletId: 'vulture', criticName: 'Amelia Merrill', url: 'https://www.vulture.com/article/home.html' });
  const stamped = (why) => B.apply(d, 'refused', at, why);
  assert.equal(B.tooSoon(stamped('the page names Jackson McHenry: named-file-exists'), now), false);
  assert.equal(B.tooSoon(stamped('the page names Ltr: implausible-name'), now), true);
});

test('a label is no critic, and a news story that carries the review further down names nobody else (Maryland Theatre Guide, Daily Mail)', async () => {
  const d = review({ criticName: 'Teniola Ayoola' });
  for (const n of ['Posted By', 'Staff', 'Time Out']) assert.equal(B.decide(d, { names: [n], only: n }, false), 'keep', n);
  assert.equal(B.namesOnPage({ criticName: 'Charlotte Dean', source: 'json-ld' }, ['Charlotte Dean', 'Adam Levy']).only, null);
  assert.equal(B.namesOnPage({ criticName: 'Linda Emmanuel', source: 'printed-credit' }, ['Michael Holland', 'Staff Reporter']).only, 'Linda Emmanuel');
  const body = 'Slave Play is a long and troubling evening about three couples and their weekend of therapy. '.repeat(12);
  const read = async (author, extra) => (await readPage(
    review({ outletId: 'vulture', criticName: 'Patrick Marmion', url: 'https://www.vulture.com/2024/07/slave-play.html', fullText: body }), { title: 'Slave Play' },
    { registry: { outlets: { vulture: { domain: 'vulture.com' } } }, fetchPage: async () => ({ content: `<html><head><script type="application/ld+json">{"@type":"NewsArticle","author":{"@type":"Person","name":"${author}"}}</script></head><body><article><p>${extra}</p><p>${body}</p></article></body></html>` }) })).page;
  assert.equal((await read('Charlotte Dean', 'The play opened in London last night.')).only, 'Charlotte Dean');
  assert.equal((await read('Charlotte Dean', 'Patrick Marmion was there for us and gives his verdict.')).only, null);
});

test('a name held only by another production\'s hidden file goes onto the record in place (Cabaret 2014)', () => {
  const B = require('../../scripts/lib/cross-outlet-byline.js');
  const d = { outletId: 'theatermania', criticName: 'Jesse Green', url: 'https://www.theatermania.com/news/cabaret_68370/' };
  const other = { outletId: 'theatermania', criticName: 'Zachary Stewart', url: 'https://www.theatermania.com/news/review-cabaret-returns_1737827/', wrongProduction: true };
  const rec = B.nameInPlace(d, 'Zachary Stewart', [['z.json', other]]);
  assert.equal(rec.criticName, 'Zachary Stewart');
  assert.equal(rec.crossOutletOriginalCritic, 'Jesse Green');
  assert.equal(B.nameInPlace(d, 'Zachary Stewart', [['z.json', { ...other, wrongProduction: false }]]), null);
  assert.equal(B.nameInPlace(d, 'Zachary Stewart', [['z.json', { ...other, url: d.url }]]), null);
  // The file already has the right file name and only the credit inside is wrong.
  assert.equal(B.nameInPlace(d, 'Zachary Stewart', [['x.json', { ...other, criticName: 'Jo Bloggs' }]]).criticName, 'Zachary Stewart');
});

test('a shown review whose words another outlet holds under another name earns a read (All My Sons 2019)', () => {
  const B = require('../../scripts/lib/cross-outlet-byline.js');
  const shown = { outletId: 'nyt-theater', criticName: 'Raven Snook', url: 'https://newyorktheater.me/a/' };
  const held = { outletId: 'dctheatrescene', criticName: 'Jonathan Mandell', url: 'https://dctheatrescene.com/a/', duplicateTextOf: 's.json' };
  assert.deepEqual(B.copyDisputes([['s.json', shown], ['h.json', held]]), ['s.json']);
  assert.deepEqual(B.copyDisputes([['s.json', shown], ['h.json', { ...held, criticName: 'Raven Snook' }]]), []);
  assert.deepEqual(B.copyDisputes([['s.json', shown], ['h.json', { ...held, outletId: 'nyt-theater' }]]), []);
});
