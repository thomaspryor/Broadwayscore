import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readLtdListing, selectLtdShows } from './ltd-rating.js';

const show = { title: 'Curtain', type: 'musical', venue: 'Rose Theatre',
  previewsStartDate: '2026-04-21', openingDate: '2026-05-01', closingDate: '2026-07-02', status: 'open' };
const rating = { ratingValue: 4.7, reviewCount: 40, bestRating: 5, worstRating: 1 };
const product = { '@type': 'Product', name: show.title, aggregateRating: rating };
const event = { '@type': 'TheaterEvent', name: 'Curtain, Rose Theatre, London',
  location: { name: 'Rose Theatre, London' }, startDate: '2026-06-02T19:00:00+01:00' };
const script = (nodes, plus = '&#x2B;') =>
  "<script defer TYPE = 'application/ld" + plus + "json'>" + JSON.stringify(nodes) + '</script>';
const read = (nodes, s = show, plus) => readLtdListing(script(nodes, plus), s);
const listing = (name, place, change = {}) => [
  { ...product, name }, { ...event, name: name + ', ' + place + ', London', location: { name: place + ', London' }, ...change },
];

test('a bounded LTD run reaches playing shows first and retains every eligible entry', () => {
  const closed = { id: 'a', status: 'closed' };
  const preview = { id: 'b', status: 'previews' };
  const unknown = { id: 'c' };
  const open = { id: 'd', status: 'open' };
  const announced = { id: 'e', status: 'announced' };
  const other = { id: 'f', status: 'unknown' };
  const eligible = Object.freeze([closed, preview, unknown, open, announced, other]);
  const result = selectLtdShows(eligible, { budgetEnabled: true });
  const expected = [preview, open, closed, unknown, announced, other];
  assert.equal(result.length, expected.length);
  expected.forEach((entry, i) => assert.equal(result[i], entry));
  for (const group of [[closed, unknown, announced, other], [open, preview, open]]) {
    assert.deepEqual(selectLtdShows(group, { budgetEnabled: true }), group);
  }
  assert.deepEqual(selectLtdShows([], { budgetEnabled: true }), []);
});

test('conflicting rows for one ID never swap write or discovery order', () => {
  const closed = { id: 'x', status: 'closed' };
  const preview = { id: 'y', status: 'previews' };
  const open = { id: 'x', status: 'open' };
  for (const catalog of [[closed, preview, open], [open, closed, preview]]) {
    assert.deepEqual(selectLtdShows(Object.freeze(catalog), { budgetEnabled: true }), catalog);
  }
});

test('two productions checked under one anchor name retain the original validation order', () => {
  const old = { id: 'a', title: 'HAMILTON', status: 'closed' };
  const live = { id: 'b', title: 'Hamilton', status: 'open' };
  const opts = { budgetEnabled: true, anchorNames: ['hamilton', 'wicked'] };
  assert.deepEqual(selectLtdShows([old, live], opts), [old, live]);
  const other = { ...old, title: 'A different show' };
  assert.deepEqual(selectLtdShows([other, live], opts), [live, other]);
});

test('unlimited LTD runs and explicit ID or slug matches keep catalog order', () => {
  const old = { id: 'a', status: 'closed' };
  const current = { id: 'b', slug: 'a', status: 'open' };
  const catalog = Object.freeze([old, current, { id: 'c', status: 'previews' }]);
  assert.deepEqual(selectLtdShows(catalog, { budgetEnabled: false }), catalog);
  for (const budgetEnabled of [false, true]) {
    assert.deepEqual(selectLtdShows(catalog, { budgetEnabled, showFilter: 'a' }), [old, current]);
    assert.deepEqual(selectLtdShows(catalog, { budgetEnabled, showFilter: 'b' }), [current]);
    assert.deepEqual(selectLtdShows(catalog, { budgetEnabled, showFilter: 'none' }), []);
  }
});

test('the LTD CLI filters out other markets and future runs before prioritizing a bounded batch', () => {
  const shows = [
    { id: 'old', status: 'closed' },
    { id: 'later', status: 'previews', previewsStartDate: '2999-01-01' },
    { id: 'ny', status: 'open', category: 'broadway' },
    { id: 'now', status: 'open', category: 'off-west-end', slug: 'old' },
    { id: 'preview', status: 'previews' },
  ].map(s => ({ title: s.id, category: 'west-end', ...s }));

  // Isolate I/O in a child. A no-rating page exercises the real loop without discovery.
  const code = `
    const fs = require('node:fs'), read = fs.readFileSync;
    const data = require('node:path').resolve('../../data/shows.json');
    fs.readFileSync = (f, ...args) => f === data ? process.argv[1] : read(f, ...args);
    // Avoid loading provider credentials, even on a developer's checkout.
    require.cache[require.resolve('./serp-slug-discovery')] = {
      loaded: true, exports: { batchDiscoverSlugs() { throw new Error('Unexpected slug discovery'); } },
    };
    require('./audience-page-fetch').fetchAudiencePage = async () => '<html></html>';
    global.setTimeout = (fn, ms) => { console.log('wait', ms); fn(); };
    require('../scrape-ltd-audience');
  `;
  function run(...flags) {
    const out = execFileSync(process.execPath, ['-e', code, JSON.stringify({ shows }), '--dry-run', ...flags], {
      cwd: fileURLToPath(new URL('.', import.meta.url)), env: {}, encoding: 'utf8', timeout: 10000,
    });
    const items = [...out.matchAll(/^\[\d+\/\d+\] \w+ \((\w+)\)$/gm)].map(m => m[1]);
    assert.deepEqual(out.match(/^wait \d+/gm), items.slice(1).map(() => 'wait 2000'));
    return items;
  }
  assert.deepEqual(run('--time-budget-min=22'), ['now', 'preview', 'old']);
  assert.deepEqual(run('--time-budget-min=0'), ['old', 'now', 'preview']);
  // One ID and one slug match. Neither targeted result should jump the queue.
  assert.deepEqual(run('--time-budget-min=22', '--show=old'), ['old', 'now']);

  // Different IDs, same lowercase anchor. Preserve which one is checked last.
  shows[0].title = 'HAMILTON';
  shows[3].title = 'Hamilton';
  assert.deepEqual(run('--time-budget-min=22'), ['old', 'now', 'preview']);
});

test('the weekly LTD job can read a rating with only Node and repository files', () => {
  // update-ltd.yml runs the scraper with no npm install. Use a fresh process
  // to prevent a test runner's package cache from masking dependencies.
  const code = [
    "const mod = require('node:module'), load = mod._load;",
    "mod._load = function(k, ...args) {",
    "  if (!mod.isBuiltin(k) && !k.startsWith('.') && !k.startsWith('/')) throw new Error('Needs package ' + k);",
    "  return load.call(this, k, ...args);",
    "};",
    "const { readLtdListing } = require('./ltd-rating');",
    "const listing = readLtdListing(process.argv[1], JSON.parse(process.argv[2]));",
    "require('node:assert/strict').equal(listing.data?.reviewCount, 40);",
  ].join('\n');
  execFileSync(process.execPath, ['-e', code, script([product, event]), JSON.stringify(show)], {
    cwd: fileURLToPath(new URL('.', import.meta.url)), encoding: 'utf8', stdio: 'pipe',
  });
});

test('LTD numeric and ordinary MIME types work with graphs. FAQ and unrelated Place nodes cannot supply a rating', () => {
  for (const plus of ['+', '&#x2b;', '&#x2B;', '&#43;', '&#0043;']) {
    const html = script({ '@type': 'FAQPage' }, '+')
      + script({ '@graph': [product, event, { '@type': 'Place', name: 'Other' }] }, plus);
    assert.deepEqual(readLtdListing(html, show), { data: { showName: show.title, ...rating } });
  }
  for (const plus of ['%', '&#xZB;', '&#44;', '++', '']) assert.ok(!read([product, event], show, plus).data);
  assert.ok(!readLtdListing('<script data-type="application/ld+json">' + JSON.stringify(product) + '</script>', show).data);
  assert.ok(!readLtdListing('<script data-x=" type=\'application/ld+json\'">' + JSON.stringify(product) + '</script>', show).data);
  assert.ok(!readLtdListing('<!--' + script(product, '+') + '-->', show).data);
  assert.ok(!readLtdListing('<script type="application/ld+json">{broken}</script>', show).data);
});

test('the reader uses JSON data only and retains the ordinary no-event path', () => {
  assert.equal(read(product, show, '+').data.reviewCount, 40);
  assert.ok(!read(product).data);
  assert.ok(!readLtdListing(script(product) + script(event), show).data);
  assert.ok(!read([product, product, event]).data);
  assert.ok(!readLtdListing(script([product, event]) + script({ ...product, name: 'Another' }), show).data);
  const name = 'A &amp; B';
  assert.equal(read(listing(name, show.venue), { ...show, title: 'A & B' }).data.showName, name);
});

test('same title at a different theatre, another room and an adult edition are distinct productions', () => {
  for (const [title, ourVenue, name, place] of [
    ['Jack and the Beanstalk', 'Hackney Empire', 'Jack and the Beanstalk', 'Lyric Hammersmith'],
    ['Peter Pan', 'Polka Theatre', 'Peter Pan', 'Rose Theatre'],
    ['Dick Whittington', "King's Head Theatre", 'Dick Whittington - Adult', "King's Head Theatre"],
    ['A Carol', 'The Studio (Main)', 'A Carol', 'The Studio (Room B)'],
    ['A Carol', 'Royal Court Theatre Upstairs', 'A Carol', 'Royal Court Theatre Downstairs'],
    ['A Carol', 'Royal Court Theatre', 'A Carol', 'Royal Court Theatre Upstairs'],
    ['A Carol', 'Soho Theatre Upstairs', 'A Carol', 'Soho Theatre Downstairs'],
    ['A Carol', 'The Other Palace - Studio', 'A Carol', 'The Other Palace'],
    ['A Carol', 'Alexandra Palace', 'A Carol', 'Alexandra Palace Theatre'],
    ['A Carol', 'Alexandra Palace Theatre', 'A Carol', 'Alexandra Palace'],
    ['A Carol', 'Gielgud Theatre', 'A Carol', 'Globe Theatre'],
    ['It', 'Rose Theatre', 'Titanic', 'Rose Theatre'],
    ['Curtain', 'Rose Theatre', 'Curtain (Kids)', 'Rose Theatre'],
    ['Curtain', 'Rose Theatre', 'Curtain: In Concert', 'Rose Theatre'],
    ['Curtain: Part Two', 'Rose Theatre', 'Curtain: Part One', 'Rose Theatre'],
  ]) assert.ok(!read(listing(name, place), { ...show, title, venue: ourVenue }).data, name);
});

test('established renames, accents, punctuation and a musical suffix can match the entire name', () => {
  for (const [title, ourVenue, name, place] of [
    ['Rent', "Duke of York’s Theatre", 'RENT', 'Tom Stoppard Theatre'],
    ['Les Misérables', 'Noël Coward Theatre', 'Les Miserables', 'Noel Coward Theatre'],
    ['Beetlejuice', 'Prince Edward Theatre', 'Beetlejuice The Musical', 'Prince Edward Theatre'],
    ['SIX the Musical', 'Vaudeville Theatre', 'Six', 'Vaudeville Theatre'],
    ['A Carol', 'The Old Vic', 'A Carol', 'Old Vic Theatre'],
    ['Another', 'Rose Theatre', 'Another - Rose Theatre', 'Rose Theatre'],
    ['Another', 'Rose Theatre', 'Another the Musical - Rose Theatre', 'Rose Theatre'],
    ['Magic Mike Live', 'London Hippodrome (Over 18s Only)', 'Magic Mike Live', 'Hippodrome Casino (Over 18s Only)'],
  ]) assert.equal(read(listing(name, place), { ...show, title, venue: ourVenue }).data?.reviewCount, 40, title);
});

test('a run needs matching dates and location, including the first preview and closing date', () => {
  const check = (change, s = show) => read([product, { ...event, ...change }], s);
  for (const startDate of [show.previewsStartDate, show.closingDate]) assert.ok(check({ startDate }).data);
  for (const startDate of [null, '', '2026-02-30', '2025-06-02', '2026-07-03', '2026-06-01bad', '2026-06-01Tbad']) {
    assert.ok(!check({ startDate }).data);
  }
  assert.ok(!check({}, { ...show, venue: '' }).data);
  assert.ok(!check({}, { ...show, status: 'closed', closingDate: null }).data);
  assert.ok(!check({ name: 'A different musical, Rose Theatre, London' }).data);
  assert.ok(!check({ location: null }).data);
  assert.ok(!check({ location: [event.location, { name: 'Another Theatre' }] }).data);
  assert.ok(!read([product, event, { ...event, startDate: '2027-05-04' }]).data);
  assert.ok(!read([product, event, { ...event, location: { name: 'Another Theatre' } }]).data);
});

test('invalid or empty ratings cannot replace saved data', () => {
  for (const patch of [{ ratingValue: 6 }, { ratingValue: null }, { ratingValue: '4' }, { bestRating: 1 },
    { reviewCount: 0 }, { reviewCount: -1 }, { reviewCount: 2.5 }, { reviewCount: 1e25 }]) {
    assert.ok(!read([{ ...product, aggregateRating: { ...rating, ...patch } }, event]).data);
  }
  assert.ok(!read([{ ...product, name: '' }, event]).data);
  assert.ok(!read([{ ...product, aggregateRating: null }, event]).data);
});
