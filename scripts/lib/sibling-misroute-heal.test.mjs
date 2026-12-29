// BRO-9345: reviews already on disk whose right page changed when another run of the same title was added.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture: showsFixture } = require('./shows-json-fixture.js');
const { healProof } = require('./sibling-misroute-heal.js');
const { healPlan, flagCopy } = require('../heal-sibling-misroutes.js');
const { applyMoves } = require('../rehome-listed-reviews.js');
const { buildSiblingIndex, classifyMarketRouting, routingFlagFields } = require('./market-routing.js');

// Real rows, trimmed.
const tour = { id: 'metamorphosis-uk-tour-regional-2023', title: 'Metamorphosis', category: 'regional', venue: 'Theatre Royal, Plymouth (UK Tour)', previewsStartDate: '2023-09-11', openingDate: '2023-09-14', closingDate: '2024-03-02' };
const lyric = { id: 'metamorphosis-off-west-end-2024', title: 'Metamorphosis', category: 'off-west-end', venue: 'Lyric Hammersmith', previewsStartDate: '2024-02-01', openingDate: '2024-02-07', closingDate: '2024-03-02' };
const youngVic = { id: 'death-of-a-salesman-off-west-end-2019', title: 'Death of a Salesman', category: 'off-west-end', venue: 'Young Vic', previewsStartDate: '2019-05-01', openingDate: '2019-05-08', closingDate: '2019-07-13' };
const piccadilly = { id: 'death-of-a-salesman-west-end-2019', title: 'Death of a Salesman', category: 'west-end', venue: 'Piccadilly Theatre', previewsStartDate: '2019-10-24', openingDate: '2019-11-04', closingDate: '2020-01-04' };
const donmar = { id: 'arturo-off-west-end-2017', title: 'Arturo Ui', category: 'off-west-end', venue: 'Donmar Warehouse', openingDate: '2017-05-02', closingDate: '2017-06-17' };
const rsc = { id: 'arturo-regional-2026', title: 'Arturo Ui', category: 'regional', venue: 'Royal Shakespeare Theatre, Stratford-upon-Avon', openingDate: '2026-04-22' };
process.on('exit', showsFixture([tour, lyric, youngVic, piccadilly, donmar, rsc]));
const LYRIC_URL = 'https://theartsdesk.com/theatre/metamorphosis-lyric-hammersmith-review-vivid-images-wheres-drama';
const route = (shows, showId, r) => classifyMarketRouting({ showId, url: r.url, publishDate: r.publishDate, category: shows.find((s) => s.id === showId).category, siblingIndex: buildSiblingIndex(shows) });
const hit = (d) => ({ type: 'reroute', reason: d.reason });

test('adding the second run changes the answer for a review already filed under the first', () => {
  const r = { url: LYRIC_URL, publishDate: '2024-02-07' };
  assert.equal(route([tour], tour.id, r).action, 'accept');
  const now = route([tour, lyric], tour.id, r);
  assert.equal(now.targetShowId, lyric.id);
  assert.equal(healProof(hit(now), r, tour, lyric), 'venue-in-url');
});

test('a date learned after filing: outside this run and inside the other is proof', () => {
  const r = { url: 'https://maninlondon.com/review-death-of-a-salesman/', publishDate: '2019-11-12', dateSource: 'html-page' };
  const d = route([youngVic, piccadilly], youngVic.id, r);
  assert.equal(d.targetShowId, piccadilly.id);
  assert.equal(healProof(hit(d), r, youngVic, piccadilly), 'outside-host-run');
});

test('a nearer opening alone is not proof', () => {
  const h = { type: 'reroute', reason: 'sibling opening 13d from publishDate vs current 154d' };
  const ny = { previewsStartDate: '2026-05-12', openingDate: '2026-05-26', closingDate: '2027-03-14' };
  const london = { venue: 'Underbelly Boulevard', previewsStartDate: '2026-10-07', openingDate: '2026-10-14', closingDate: '2026-11-01' };
  assert.equal(healProof(h, { publishDate: '2026-10-27', url: 'https://x.com/a' }, ny, london), null, 'both runs were playing');
  assert.equal(healProof(h, { publishDate: '2026-10-27', url: 'https://x.com/a' }, { ...ny, closingDate: null }, london), null, 'this run has no known close');
  const h2 = { ...h, reason: 'sibling opening 8d from publishDate vs current 188d' };
  const late = { publishDate: '2019-11-12', url: 'https://x.com/a' };
  assert.equal(healProof(h2, { ...late, dateSource: 'url' }, youngVic, piccadilly), null, 'a date read off the URL is not evidence');
  assert.equal(healProof(h2, { url: 'https://x.com/2019/11/12/a', dateSource: 'html-page' }, youngVic, piccadilly), null, 'nor is one only the URL has');
  assert.equal(healProof(h2, { ...late, _locked: true }, youngVic, piccadilly), null);
  assert.equal(healProof({ ...h2, type: 'ambiguous' }, late, youngVic, piccadilly), null);
  assert.equal(healProof(h2, late, youngVic, undefined), null, 'target not in shows.json');
});

test('a house in the URL is not proof when the review text never names it', () => {
  const h = { type: 'reroute', reason: 'sibling-venue-in-url: "lyric-hammersmith"' };
  const body = 'A long review of the tour at Plymouth. '.repeat(10);
  assert.equal(healProof(h, { url: LYRIC_URL, fullText: body }, tour, lyric), null);
  assert.equal(healProof(h, { url: LYRIC_URL, fullText: `${body} At the Lyric Hammersmith.` }, tour, lyric), 'venue-in-url');
  assert.equal(healProof(h, { url: LYRIC_URL, fullText: 'I saw the touring cast, not the London engagement.' }, tour, lyric), null, 'an excerpt too');
  assert.equal(healProof(h, { url: LYRIC_URL, fullText: 'Metamorphosis at the Lyric Hammersmíth.' }, tour, lyric), 'venue-in-url', 'accents fold');
  const lane = { productionVerified: 'aggregator', openingNightLane: { show: tour.id, night: '2023-09-14', source: 'aggregator', seenAt: '2023-09-14T22:00:00Z' } };
  assert.equal(healProof(h, { showId: tour.id, url: LYRIC_URL, ...lane }, tour, lyric), null, 'an opening-night lane review stays');
});

test('text naming this run\'s own house is left for a person', () => {
  const pad = 'A thoughtful evening with Arthur Miller. '.repeat(8);
  const late = { publishDate: '2019-11-12', url: 'https://x.com/a', fullText: `${pad} I saw it at the Young Vic.` };
  assert.equal(healProof({ type: 'reroute', reason: 'sibling opening 8d from publishDate vs current 188d' }, late, youngVic, piccadilly), null);
  const v = { type: 'reroute', reason: 'sibling-venue-in-url: "piccadilly-theatre"' };
  assert.equal(healProof(v, { url: 'https://x.com/a', fullText: 'Seen at the Young Vic.' }, youngVic, piccadilly), null, 'even a short one');
});

test('healPlan moves proven files, flags a copy the right page already counts, and leaves the rest', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'misroute-heal-'));
  const put = (show, file, d) => { fs.mkdirSync(path.join(dir, show), { recursive: true }); fs.writeFileSync(path.join(dir, show, file), JSON.stringify({ showId: show, ...d })); };
  const stage = 'https://www.thestage.co.uk/reviews/metamorphosis-review-at-lyric-hammersmith';
  put(tour.id, 'artsdesk--a.json', { outletId: 'artsdesk', url: LYRIC_URL, publishDate: null }); // undated stub
  put(tour.id, 'thestage--unknown.json', { outletId: 'thestage', url: stage, publishDate: null });
  put(tour.id, 'other--b.json', { outletId: 'other', url: 'https://x.com/b', publishDate: '2024-02-08' });
  const live = { publishDate: '2024-02-08', assignedScore: 70, fullText: 'Metamorphosis at the Lyric Hammersmith is a vivid evening of physical theatre. '.repeat(12) };
  // Same article and same file name on the right page, and one whose copy there is itself hidden.
  put(tour.id, 'standard--d.json', { outletId: 'standard', url: `${stage}-d`, publishDate: null });
  put(lyric.id, 'standard--d.json', { ...live, outletId: 'standard', url: `${stage}-d` });
  put(tour.id, 'metro--e.json', { outletId: 'metro', url: `${stage}-e`, publishDate: null });
  put(lyric.id, 'metro--e.json', { ...live, outletId: 'metro', url: `${stage}-e`, wrongProduction: true });
  put(tour.id, 'mail--f.json', { outletId: 'mail', url: `${stage}-f`, publishDate: null });
  put(lyric.id, 'mail--f.json', { ...live, outletId: 'mail', url: `${stage}-f`, isNonReview: true });
  put(lyric.id, 'thestage--c.json', { ...live, outletId: 'thestage', url: stage });
  const venue = 'sibling-venue-in-url: "lyric-hammersmith"';
  const h = (file, reason) => ({ type: 'reroute', showId: tour.id, targetShowId: lyric.id, file, reason });
  const p = healPlan([h('artsdesk--a.json', venue), h('thestage--unknown.json', venue), h('standard--d.json', venue), h('metro--e.json', venue), h('mail--f.json', venue), h('other--b.json', 'sibling opening 1d from publishDate vs current 147d')], [tour, lyric], dir);
  assert.deepEqual(p.moves.map((m) => path.basename(m.from)), ['artsdesk--a.json']);
  assert.deepEqual(p.flags.map((f) => f.rel), [`${tour.id}/thestage--unknown.json`, `${tour.id}/standard--d.json`]);
  assert.deepEqual(p.left.map((l) => path.basename(l.rel)), ['other--b.json', 'metro--e.json', 'mail--f.json'], 'never hide the only copy that counts');
  assert.equal(flagCopy(dir, p.flags[0]), true);
  assert.equal(flagCopy(dir, { rel: `${lyric.id}/thestage--c.json`, targetId: tour.id, target: tour }), false, 'the other copy just stopped counting, so this one stays');
  const flagged = JSON.parse(fs.readFileSync(path.join(dir, tour.id, 'thestage--unknown.json'), 'utf8'));
  assert.equal(flagged.wrongProduction, true);
  assert.match(flagged.wrongProductionReason, /metamorphosis-off-west-end-2024/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a moved file takes its local copies out of the count, and stays put when a copy is another article', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'misroute-copies-'));
  const put = (file, d) => { fs.mkdirSync(path.join(dir, tour.id), { recursive: true }); fs.writeFileSync(path.join(dir, tour.id, file), JSON.stringify({ showId: tour.id, ...d })); };
  const h = { type: 'reroute', showId: tour.id, targetShowId: lyric.id, file: 'artsdesk--a.json', reason: 'sibling-venue-in-url: "lyric-hammersmith"' };
  put('artsdesk--a.json', { outletId: 'artsdesk', url: LYRIC_URL, publishDate: null });
  put('artsdesk--unknown.json', { outletId: 'artsdesk', url: LYRIC_URL, duplicateOf: 'artsdesk--a.json' });
  const p = healPlan([h], [tour, lyric], dir);
  assert.equal(p.moves.length, 1);
  assert.deepEqual(p.flags.map((f) => f.rel), [`${tour.id}/artsdesk--unknown.json`]);
  applyMoves(p.moves);
  assert.equal(flagCopy(dir, p.flags[0]), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, tour.id, 'artsdesk--unknown.json'), 'utf8')).wrongProduction, true);
  fs.rmSync(path.join(dir, lyric.id), { recursive: true });
  put('artsdesk--a.json', { outletId: 'artsdesk', url: LYRIC_URL, publishDate: null });
  put('artsdesk--unknown.json', { outletId: 'artsdesk', url: 'https://x.com/other', duplicateOf: 'artsdesk--a.json' });
  const q = healPlan([h], [tour, lyric], dir);
  assert.deepEqual([q.moves.length, q.flags.length, q.left[0].why], [0, 0, 'has-a-copy-with-another-url']);
  put('artsdesk--unknown.json', { outletId: 'artsdesk', url: LYRIC_URL, duplicateOf: 'artsdesk--a.json', fullText: 'I saw it at the Theatre Royal, Plymouth.' });
  assert.equal(healPlan([h], [tour, lyric], dir).left[0].why, 'a-copy-has-more-text');
  // An opening-night lane copy may not be flagged, so its original stays with it.
  put('artsdesk--unknown.json', { outletId: 'artsdesk', url: LYRIC_URL, duplicateOf: 'artsdesk--a.json', productionVerified: 'aggregator', openingNightLane: { show: tour.id, night: '2023-09-14', source: 'aggregator', seenAt: '2023-09-14T22:00:00Z' } });
  assert.equal(healPlan([h], [tour, lyric], dir).left[0].why, 'has-an-opening-night-copy');
  const laneCopy = JSON.parse(fs.readFileSync(path.join(dir, tour.id, 'artsdesk--unknown.json'), 'utf8'));
  put('artsdesk--unknown.json', { ...laneCopy, wrongProduction: true });
  assert.equal(healPlan([h], [tour, lyric], dir).left[0].why, 'has-an-opening-night-copy', 'even a flagged one');
  fs.rmSync(path.join(dir, tour.id, 'artsdesk--unknown.json'));
  // The push reverts one side of a move when either show is under an opening-night lease.
  for (const id of [tour.id, lyric.id]) assert.equal(healPlan([h], [tour, lyric], dir, { leased: new Set([id]) }).left[0].why, 'opening-night-lease');
  // An undated stub cannot say which of two runs at the Lyric it saw; a dated one can, even with no closing date yet.
  const again = { ...lyric, id: 'metamorphosis-off-west-end-2019', previewsStartDate: '2019-02-01', openingDate: '2019-02-07', closingDate: '2019-03-02' };
  assert.equal(healPlan([h], [tour, lyric, again], dir).left[0].why, 'undated-and-that-house-had-two-runs');
  put('artsdesk--a.json', { outletId: 'artsdesk', url: LYRIC_URL, publishDate: '2024-02-07', dateSource: 'url' });
  assert.equal(healPlan([h], [tour, lyric, again], dir).left[0].why, 'undated-and-that-house-had-two-runs', 'a date off the URL is no date');
  put('artsdesk--a.json', { outletId: 'artsdesk', url: LYRIC_URL, publishDate: '2024-02-07' });
  assert.equal(healPlan([h], [tour, { ...lyric, closingDate: null }, again], dir).moves.length, 1);
  // The same text under a second URL on this page: moving one would strip its text, so neither is touched.
  const fullText = 'Metamorphosis at the Lyric Hammersmith is a vivid evening of physical theatre from Frantic Assembly. '.repeat(12);
  put('artsdesk--a.json', { outletId: 'artsdesk', url: LYRIC_URL, publishDate: null, fullText, assignedScore: 70 });
  put('artsdesk--unknown.json', { outletId: 'artsdesk', url: 'https://theartsdesk.com/node/1', fullText, assignedScore: 70 });
  const t = healPlan([h], [tour, lyric], dir);
  assert.deepEqual([t.moves.length, t.flags.length, t.left[0].why], [0, 0, `same-text-as ${tour.id}/artsdesk--unknown.json`]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('routingFlagFields turns accept-with-flag into fields, and nothing else', () => {
  const d = route([donmar, rsc], donmar.id, { url: 'https://www.thereviewshub.com/arturo-ui-swan-theatre-stratford-upon-avon/' });
  assert.equal(d.action, 'accept');
  const f = routingFlagFields(d);
  assert.equal(f.wrongProductionReason, 'ambiguous-production');
  assert.ok(f.ambiguousProductionSignals.length);
  assert.deepEqual(routingFlagFields({ action: 'accept' }), null);
  assert.deepEqual(routingFlagFields({ action: 'reroute', targetShowId: 'x' }), null);
});

test('the corpus-drift workflow runs the heal before the audits and before the orphan auto-draft', () => {
  const yml = fs.readFileSync(new URL('../../.github/workflows/check-corpus-drift.yml', import.meta.url), 'utf8');
  const heal = yml.indexOf('node scripts/heal-sibling-misroutes.js --apply');
  assert.ok(heal > 0);
  assert.ok(heal < yml.indexOf('node scripts/auto-draft-orphan-productions.js'));
  assert.ok(heal < yml.indexOf('node scripts/check-corpus-drift.js $ARGS'));
});

test('a baselined hit is never healed', () => {
  const { notBaselined } = require('../heal-sibling-misroutes.js');
  // Fixture: the live baseline can empty out as it is pruned (BRO-10134).
  const first = { type: 'reroute', showId: 'show-a', file: 'x--y.json', targetShowId: 'show-b' };
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'misroute-baseline-')), 'baseline.json');
  fs.writeFileSync(file, JSON.stringify({ hits: [first] }));
  const fresh = { ...first, file: 'not-in-the-baseline.json' };
  assert.deepEqual(notBaselined([first, fresh], file), [fresh]);
});

test('an excerpt counts as text, and a held copy or a poorer target keeps the review where it is', () => {
  const h = { type: 'reroute', showId: tour.id, targetShowId: lyric.id, file: 'artsdesk--a.json', reason: 'sibling-venue-in-url: "lyric-hammersmith"' };
  assert.equal(healProof(h, { url: LYRIC_URL, bwwExcerpt: 'The touring cast shine.' }, tour, lyric), null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'misroute-held-'));
  const put = (show, file, d) => { fs.mkdirSync(path.join(dir, show), { recursive: true }); fs.writeFileSync(path.join(dir, show, file), JSON.stringify({ showId: show, ...d })); };
  put(tour.id, 'artsdesk--a.json', { outletId: 'artsdesk', url: LYRIC_URL, publishDate: '2024-02-07' });
  put(tour.id, 'artsdesk--unknown.json', { outletId: 'artsdesk', url: LYRIC_URL, duplicateOf: 'artsdesk--a.json', wrongProductionManualClear: true });
  assert.equal(healPlan([h], [tour, lyric], dir).left[0].why, 'has-a-held-copy');
  fs.rmSync(path.join(dir, tour.id, 'artsdesk--unknown.json'));
  put(tour.id, 'artsdesk--a.json', { outletId: 'artsdesk', url: LYRIC_URL, publishDate: '2024-02-07', originalScore: '4/5' });
  put(lyric.id, 'artsdesk--b.json', { outletId: 'artsdesk', url: LYRIC_URL, bwwExcerpt: 'A fine evening at the Lyric Hammersmith.' });
  assert.equal(healPlan([h], [tour, lyric], dir).flags.length, 0, 'the scored copy is not hidden behind a stub');
  for (const only of [{ aggregatorStars: 4 }, { originalScoreNormalized: 80 }, { bwwExcerpt: 'At the Lyric Hammersmith.' }]) {
    put(tour.id, 'artsdesk--a.json', { outletId: 'artsdesk', url: LYRIC_URL, publishDate: '2024-02-07', ...only });
    put(lyric.id, 'artsdesk--b.json', { outletId: 'artsdesk', url: LYRIC_URL });
    assert.equal(healPlan([h], [tour, lyric], dir).flags.length, 0, Object.keys(only)[0]);
  }
});
