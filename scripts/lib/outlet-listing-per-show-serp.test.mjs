// BRO-8034: financialtimes was missed by the first pass on The Lives of Others, Cloud 9,
// Desire Under the Elms and Eurotrash. FT URLs are opaque (ft.com/content/<uuid>) and the
// poller ran ONE generic `site:ft.com theater review` query (10 results for the whole outlet),
// so a given show's review was rarely returned. Per-show queries, by title, fix that.
// require()s the real poller + helpers (CLAUDE.md §15). Show records copied from shows.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./shows-json-fixture.js');
const helpers = require('./outlet-listing-helpers.js');
const poller = require('../outlet-listing-poller.js');
const shows = [
  { id: 'cloud-9-national-west-end-2026', title: 'Cloud 9', openingDate: '2026-11-11', status: 'open' },
  { id: 'desire-under-the-elms-off-west-end-2026', title: 'Desire Under the Elms', openingDate: '2026-11-14', status: 'open' },
  { id: 'eurotrash-off-west-end-2026', title: 'Eurotrash', openingDate: '2026-11-17', status: 'open' },
];
// Pin the clock: targets are filtered to openings in the last 14 days, so a real-clock call goes stale (BRO-8469).
const NOW = Date.parse('2026-11-22');
process.on('exit', useShowsFixture([...shows])); // poller/helpers read shows.json at require time (BRO-8107)
const FT = (id) => `https://www.ft.com/content/${id}`; // opaque: nothing in the path names a show

test('financialtimes is a per-show SERP outlet', () => {
  assert.ok(helpers.PER_SHOW_SERP_OUTLETS.has('financialtimes'));
});

test('per-show query carries the quoted title; targets are newest-opening first and capped', () => {
  assert.equal(helpers.buildPerShowSerpQuery('ft.com', shows[2]), 'site:ft.com "Eurotrash" review');
  assert.equal(helpers.perShowSerpTargets(shows, undefined, NOW)[0].id, 'eurotrash-off-west-end-2026');
  assert.equal(helpers.perShowSerpTargets(shows, 2, NOW).length, 2);
});

test('opaque ft.com reviews for each missed show are found and matched to the right show', async () => {
  const hits = {
    '"Cloud 9"': [{ url: FT('a6bec1d4-a9c1-4542-8c9d-95a8a61c48fb'), title: 'Cloud 9 review — Caryl Churchill’s farce at the National' }],
    '"Desire Under the Elms"': [{ url: FT('11111111-aaaa-4bbb-8ccc-222222222222'), title: 'Desire Under the Elms review — O’Neill’s farm tragedy' }],
    '"Eurotrash"': [{ url: FT('688949b0-f395-4d56-82ea-b55789849c33'), title: 'Eurotrash review — Christian Lollike’s comedy' }],
  };
  const queries = [];
  const serp = async (q) => { queries.push(q); return hits[Object.keys(hits).find(k => q.includes(k))] || []; };
  const items = await poller.fetchViaSerpPerShow('financialtimes', 'ft.com', new Date('2026-10-01'), {}, shows, serp, Date.parse('2026-11-22'));
  assert.equal(queries.length, 3, 'one SERP query per show');
  assert.equal(items.length, 3);
  for (const show of shows) {
    const item = items.find(i => i.headline.toLowerCase().includes(show.title.toLowerCase()));
    assert.ok(item, `${show.id}: result returned`);
    const urlSlug = new URL(item.url).pathname;
    const m = helpers.findMatchingShows(item.headline, urlSlug, shows, '', { publishDate: null });
    assert.deepEqual(m.map(x => x.id), [show.id]);
  }
});

test('shows opened more than 14 days ago are not queried', () => {
  const old = { id: 'old', title: 'Old Show', openingDate: '2026-10-01' };
  const t = helpers.perShowSerpTargets([old, ...shows], 25, Date.parse('2026-11-22'));
  assert.ok(!t.some(x => x.id === 'old'));
  assert.equal(t.length, 3);
});

test('priority categories sort ahead of regional shows that opened later', () => {
  const reg = { id: 'reg', title: 'Regional Thing', openingDate: '2026-11-21', category: 'regional' };
  const t = helpers.perShowSerpTargets([reg, { ...shows[2], category: 'off-west-end' }], 25, Date.parse('2026-11-22'));
  assert.deepEqual(t.map(x => x.id), ['eurotrash-off-west-end-2026', 'reg']);
});

test('the missed openings are queried and future openings are not (fixture, not live shows.json: BRO-8469)', () => {
  const list = [...shows, { id: 'future-show-2026', title: 'Future Show', openingDate: '2026-12-20', status: 'previews' }];
  const t = helpers.perShowSerpTargets(list, 30, Date.parse('2026-11-22T12:00:00Z'));
  assert.ok(t.length > 0 && t.length <= 30);
  assert.ok(t.every(s => s.openingDate <= '2026-11-23'), 'no show that has not opened yet');
  for (const id of ['eurotrash-off-west-end-2026', 'desire-under-the-elms-off-west-end-2026']) assert.ok(t.some(s => s.id === id), id);
  assert.ok(!t.some(s => s.id === 'future-show-2026'));
});

test('a failing query for one show does not drop the others', async () => {
  let n = 0;
  // Each hit's headline names the queried show, so one hit per show ends that show's query loop.
  const serp = async (q) => { n++; if (n === 1) throw new Error('boom'); return [{ url: FT(`id-${n}`), title: `${q.match(/"([^"]+)"/)[1]} review` }]; };
  const items = await poller.fetchViaSerpPerShow('financialtimes', 'ft.com', new Date(), {}, shows, serp, Date.parse('2026-11-22'));
  assert.equal(items.length, 2, 'the other two shows are still found');
});

// ---------------------------------------------------------------------------
// BRO-8034 second pass: Adriana Mater - English National Opera (opened 2026-11-28) was missed with the first
// version live. Each fake SERP below answers exactly as the live Scrapingdog probes did on 2026-12-08:
// a query only returns the FT review for the phrasing that found it live, and nothing otherwise.
// ---------------------------------------------------------------------------
const live = [
  { id: 'adriana-mater-english-national-opera-west-end-2026', title: 'Adriana Mater - English National Opera', venue: 'London Coliseum', category: 'west-end', openingDate: '2026-11-28', status: 'open' },
  { id: 'the-lives-of-others-west-end-2026', title: 'The Lives of Others', venue: 'Hampstead Theatre', category: 'west-end', openingDate: '2026-10-29', status: 'open' },
  { id: 'desire-under-the-elms-off-west-end-2026', title: 'Desire Under the Elms', venue: 'Almeida Theatre', category: 'off-west-end', openingDate: '2026-11-14', status: 'open' },
  { id: 'eurotrash-off-west-end-2026', title: 'Eurotrash', venue: 'Young Vic', category: 'off-west-end', openingDate: '2026-11-17', status: 'open' },
];
const LIVE_HITS = {
  'site:ft.com "Adriana Mater"': { url: FT('e732cc28-2796-453f-886b-6cceca85503d'), title: 'Adriana Mater, English National Opera — a tough-minded portrayal ...' },
  'site:ft.com "The Lives of Others"': { url: FT('a6bec1d4-a9c1-4542-8c9d-95a8a61c48fb'), title: 'Keira Knightley-starring surveillance drama The Lives of Others is ...' },
  'site:ft.com "Desire Under the Elms" "Almeida"': { url: FT('120080ce-e654-46cf-94f0-a458ece5d5fd'), title: 'Desire Under the Elms — an imaginative but overwrought staging of ...' },
  'site:ft.com "Eurotrash" review': { url: FT('688949b0-f395-4d56-82ea-b55789849c33'), title: 'Eurotrash theatre review — Ben Whishaw and Kathryn Hunter lead ...' },
};
// Live, a query with no FT hit came back with off-domain pages (Google ignored site:).
const liveSerp = (queries) => async (q) => { queries.push(q); return LIVE_HITS[q] ? [LIVE_HITS[q], { url: 'https://www.ft.com/news-feed', title: 'News Feed | Financial Times' }] : [{ url: 'https://www.instagram.com/p/x/', title: 'Adriana Mater at ENO' }]; };

for (const show of live) {
  test(`${show.id}: the first pass finds the FT review the live SERP returns, matched to the show`, async () => {
    const queries = [];
    const items = await poller.fetchViaSerpPerShow('financialtimes', 'ft.com', new Date('2026-10-01'), {}, [show], liveSerp(queries), Date.parse(show.openingDate) + 3 * 864e5);
    const hit = items.find((i) => i.url.includes('/content/'));
    assert.ok(hit, `no FT review among ${JSON.stringify(items)} (queries: ${queries.join(' | ')})`);
    const m = helpers.findMatchingShows(hit.headline, new URL(hit.url).pathname, live, '', { publishDate: null });
    assert.deepEqual(m.map((x) => x.id), [show.id]);
    assert.ok(queries.length <= 3, 'at most three phrasings per show');
    assert.ok(!items.some((i) => !/ft\.com/.test(new URL(i.url).hostname)), 'off-domain results are dropped');
  });
}

test('query phrasing: suffix qualifier dropped, one-word base quoted in parts, generic title keeps "review" first', () => {
  assert.equal(helpers.buildPerShowSerpQuery('ft.com', live[0]), 'site:ft.com "Adriana Mater"');
  assert.equal(helpers.buildPerShowSerpQuery('ft.com', { title: 'Tosca - English National Opera' }), 'site:ft.com "Tosca" "English National Opera"');
  assert.equal(helpers.buildPerShowSerpQuery('ft.com', { title: 'Eurotrash' }), 'site:ft.com "Eurotrash" review');
  assert.deepEqual(helpers.buildPerShowSerpQueries('ft.com', live[2]), [
    'site:ft.com "Desire Under the Elms"', 'site:ft.com "Desire Under the Elms" review', 'site:ft.com "Desire Under the Elms" "Almeida"',
  ]);
  assert.deepEqual(helpers.buildPerShowSerpQueries('ft.com', { title: '' }), []);
});

test('a hit that names the show stops the loop; one that does not tries the next phrasing', async () => {
  const queries = [];
  await poller.fetchViaSerpPerShow('financialtimes', 'ft.com', new Date('2026-10-01'), {}, [live[0]], liveSerp(queries), Date.parse('2026-12-01'));
  assert.deepEqual(queries, ['site:ft.com "Adriana Mater"']);
  const q2 = [];
  await poller.fetchViaSerpPerShow('financialtimes', 'ft.com', new Date('2026-10-01'), {}, [live[2]], liveSerp(q2), Date.parse('2026-11-17'));
  assert.equal(q2.length, 3);
});

test('an outlet hit that does not name the queried show is dropped (FT podcast matched to KEVIN!!!!!, dry run 2026-12-08)', async () => {
  const warsh = { url: FT('ee3ba72b-1c34-4bba-9289-c1d92fe27459'), title: 'Transcript: Will Kevin Warsh ruin Christmas? - Financial Times' };
  const serp = async (q) => (q.includes('"Adriana Mater"') ? [warsh, LIVE_HITS['site:ft.com "Adriana Mater"']] : []);
  const items = await poller.fetchViaSerpPerShow('financialtimes', 'ft.com', new Date('2026-10-01'), {}, [live[0]], serp, Date.parse('2026-12-01'));
  assert.deepEqual(items.map((i) => i.url), [LIVE_HITS['site:ft.com "Adriana Mater"'].url]);
});

test('the fallback phrasings are capped per run; every show keeps its first query', async () => {
  const queries = [];
  const many = Array.from({ length: 6 }, (_, i) => ({ id: `s${i}`, title: `Show Number ${i}`, venue: `Venue ${i}`, openingDate: '2026-11-20', status: 'open' }));
  await poller.fetchViaSerpPerShow('financialtimes', 'ft.com', new Date('2026-10-01'), {}, many, async (q) => { queries.push(q); return []; }, Date.parse('2026-11-22'), 9);
  assert.equal(queries.length, 9, '6 first queries + 3 fallbacks, not 18');
  for (const s of many) assert.ok(queries.includes(`site:ft.com "${s.title}"`), `${s.id} keeps its first query`);
});

test('a vendor error ends that show\'s phrasings (a failing SERP fails every one)', async () => {
  const queries = [];
  await poller.fetchViaSerpPerShow('financialtimes', 'ft.com', new Date('2026-10-01'), {}, [live[2]], async (q) => { queries.push(q); throw new Error('quota'); }, Date.parse('2026-11-17'));
  assert.equal(queries.length, 1);
});

test('the headline gate normalizes like the matcher and wants only the main title', () => {
  assert.ok(helpers.perShowHeadlineNamesShow('Tosca review — English National Opera’s political production', { title: 'Tosca - English National Opera' }));
  assert.ok(helpers.perShowHeadlineNamesShow('Romeo and Juliet review', { title: 'Romeo &amp; Juliet' }));
  assert.ok(helpers.perShowHeadlineNamesShow('It&#39;s a Wonderful Life review', { title: 'It’s a Wonderful Life: A Live Radio Play' }));
  assert.ok(!helpers.perShowHeadlineNamesShow('Transcript: Will Kevin Warsh ruin Christmas?', live[0]));
  assert.ok(!helpers.perShowHeadlineNamesShow('Cloud 99 problems', { title: 'Cloud 9' }), 'whole words only');
});
