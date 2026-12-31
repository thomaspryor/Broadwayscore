// BRO-8618: the first pass kept missing Theatre Weekly's Off-West End reviews (Cranford, Nine Night, Club NVRLND).
// Its RSS feed holds only the 10 newest posts (news included), so reviews fell off before the run read them.
// The opening-window lane must read the posts API (100 newest) instead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// Fixtures, not live core data: an empty critic registry (fixed at module load) and a shows.json with only the shows below.
const registryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8618-registry-'));
fs.writeFileSync(path.join(registryDir, 'critic-registry.json'), JSON.stringify({ critics: {} }));
process.env.BSC_CRITIC_REGISTRY_PATH = path.join(registryDir, 'critic-registry.json');
process.on('exit', () => fs.rmSync(registryDir, { recursive: true, force: true }));
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const { useShowsFixture: installShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
const ow = require('../../scripts/lib/outlet-opening-window.js');
const poller = require('../../scripts/outlet-listing-poller.js');

const URLS = [
  'https://theatreweekly.com/review-cranford-at-orange-tree-theatre/',
  'https://theatreweekly.com/review-nine-night-at-kiln-theatre',
  'https://theatreweekly.com/review-club-nvrlnd-at-the-vaults/',
];

test('Theatre Weekly is a wp-api window feed, page-confirmed, not the 10-item RSS', () => {
  const cfg = poller.WP_API_CONFIG['theatre-weekly'];
  assert.ok(cfg, 'theatre-weekly needs a WP_API_CONFIG entry');
  assert.match(cfg.params, /per_page=100/);
  assert.equal(cfg.pageConfirmAll, true);
  assert.equal(cfg.keepCensus, true);
  for (const u of URLS) assert.ok(cfg.urlFilter.test(u), u);
  assert.ok(!cfg.urlFilter.test('https://theatreweekly.com/first-look-rehearsal-images-released-for-new-revival-of-nine-night-at-kiln-theatre/'));
  assert.equal(ow.windowStrategyFor('theatre-weekly', poller.OUTLET_STRATEGY_CONFIG, poller.WP_API_CONFIG), 'wp-api');
});

test('an Off-West End opening selects theatre-weekly for the window run', () => {
  const NOW = Date.parse('2026-11-04T09:00:00Z');
  const day = (n) => new Date(NOW - n * 86400000).toISOString().slice(0, 10);
  const show = { id: 'cranford-off-west-end-2026', category: 'off-west-end', openingDate: day(1), status: 'open' };
  const past = [1, 2].map((i) => ({ id: `owe-${i}`, category: 'off-west-end', openingDate: day(20 * i), status: 'open' }));
  const reviews = past.map((s) => ({ outletId: 'theatre-weekly', showId: s.id }));
  const sel = ow.selectWindowOutlets({
    windowShows: [show], allShows: [show, ...past], allReviews: reviews,
    outletStrategyConfig: poller.OUTLET_STRATEGY_CONFIG, wpApiConfig: poller.WP_API_CONFIG, skipOutlets: poller.SKIP_OUTLETS, now: NOW,
  });
  assert.ok(sel.outlets.includes('theatre-weekly'), sel.outlets.join(','));
});

// Replayed 2026-12-31 on the state of each press night: the run read and page-confirmed the review, then refused to file it,
// because a "First look images" page (filed by the gap audit, rejected as not_a_review) already held theatre-weekly--unknown.json.
const base = { status: 'open', category: 'off-west-end', market: 'west-end', cast: [], creativeTeam: [] };
const CASES = [
  { show: { ...base, id: 'nine-night-off-west-end-2026', title: 'Nine Night', venue: 'Kiln Theatre', previewsStartDate: '2026-11-12', openingDate: '2026-11-20', closingDate: '2027-01-09' },
    headline: 'Review: Nine Night at Kiln Theatre', url: 'https://theatreweekly.com/review-nine-night-at-kiln-theatre/', date: '2026-11-20', critic: 'Ke Meng', house: 'Kiln Theatre',
    news: 'https://theatreweekly.com/first-look-rehearsal-images-released-for-new-revival-of-nine-night-at-kiln-theatre/' },
  { show: { ...base, id: 'club-nvrlnd-off-west-end-2026', title: 'Club NVRLND', venue: 'The Vaults Theatre', previewsStartDate: '2026-11-14', openingDate: '2026-11-26', closingDate: '2027-03-28' },
    headline: 'Review: Club NVRLND at The Vaults', url: 'https://theatreweekly.com/review-club-nvrlnd-at-the-vaults/', date: '2026-11-26', critic: 'Greg Stewart', house: 'The Vaults Theatre',
    news: 'https://theatreweekly.com/first-look-production-images-released-for-immersive-nightclub-musical-club-nvrlnd-at-the-vaults/' },
  { show: { ...base, id: 'cranford-off-west-end-2026', title: 'Cranford', venue: 'Orange Tree Theatre', previewsStartDate: '2026-11-03', openingDate: '2026-11-13', closingDate: '2027-01-16' },
    headline: 'Review: Cranford at Orange Tree Theatre', url: 'https://theatreweekly.com/review-cranford-at-orange-tree-theatre/', date: '2026-11-13', critic: "Maggie O'Shea", house: 'Orange Tree Theatre',
    news: 'https://theatreweekly.com/first-look-production-images-released-for-orange-tree-theatres-cranford-starring-tamsin-greig/' },
];
process.on('exit', installShowsFixture(CASES.map((c) => c.show)));
const { collisionBylineRetry } = require('../../scripts/lib/outlet-listing-helpers.js');
const { createOrMergeReviewFile } = require('../../scripts/lib/review-file-writer.js');
const { namedNonReviewReason, submissionNonReviewReason, classifyGapCandidateUrl } = require('../../scripts/lib/non-review-url-patterns.js');
const page = (c, house = c.house) => `<html><head><meta name="author" content="${c.critic}" /></head><body><h1>${c.headline}</h1><p>${c.show.title} is now playing at ${house}. ${'A fine evening. '.repeat(40)}</p></body></html>`;

function slotHeldByNews(t, c) {
  const dir = makeTmpDir(t, 'bro8618-');
  fs.mkdirSync(path.join(dir, c.show.id));
  fs.writeFileSync(path.join(dir, c.show.id, 'theatre-weekly--unknown.json'), JSON.stringify({
    showId: c.show.id, outletId: 'theatre-weekly', outlet: 'Theatre Weekly', criticName: 'Staff Writer', url: c.news, source: 'submit-review-form', rejectionReason: 'not_a_review',
  }));
  const write = (critic) => createOrMergeReviewFile(c.show.id, {
    outletId: 'theatre-weekly', outlet: 'Theatre Weekly', criticName: critic, url: c.url, source: 'outlet-listing-poller', publishDate: c.date, fields: { publishDate: c.date },
  }, { reviewTextsDir: dir, knownShowIds: new Set([c.show.id]) });
  const retry = (over = {}) => collisionBylineRetry({
    show: c.show, url: c.url, headline: c.headline, outletId: 'theatre-weekly', publishDate: c.date, fetchHtml: async () => page(c),
    slotCritic: (name) => poller.stubCriticName(c.show.id, 'theatre-weekly', name, c.url, dir), write, ...over,
  });
  return { dir, write, retry };
}

for (const c of CASES) {
  test(`${c.show.title}: a rejected news page in the slot no longer blocks the real review`, async (t) => {
    const { dir, write, retry } = slotHeldByNews(t, c);
    assert.equal(write('Unknown').reason, 'flagged-filename-collision'); // the miss
    const r = await retry();
    assert.equal(r.retried, true, JSON.stringify(r));
    assert.equal(r.result.action, 'new');
    const files = fs.readdirSync(path.join(dir, c.show.id)).map((f) => JSON.parse(fs.readFileSync(path.join(dir, c.show.id, f), 'utf8')));
    assert.deepEqual(files.map((f) => f.url).sort(), [c.news, c.url].sort());
  });
}

test('the "Review: <Title> at <House>" headline alone never files: page, date and title must prove this show', async (t) => {
  const { retry } = slotHeldByNews(t, CASES[1]);
  const write = () => { throw new Error('must not write'); };
  assert.equal((await retry({ write, fetchHtml: async () => page(CASES[1], 'Leeds Playhouse') })).reason, 'page-not-confirmed');
  assert.equal((await retry({ write, publishDate: '2024-11-26' })).reason, 'not-dated-in-run');
  for (const headline of ['Review: Club NVRLND Christmas Special at The Vaults', 'Club NVRLND at The Vaults', 'Review: Club NVRLND at The Vaults extends run']) {
    assert.equal((await retry({ write, headline })).retried, false, headline);
  }
});

test('a review of the title at another house is refused even when its page names our cast', async (t) => {
  const c = { ...CASES[2], show: { ...CASES[2].show, cast: [{ name: 'Tamsin Greig' }] } };
  const { dir, retry } = slotHeldByNews(t, c);
  const html = `${page(c, 'The Lowry')}<p>Tamsin Greig led the recent Orange Tree Theatre staging of Cranford.</p>`;
  const fetchHtml = async () => html;
  for (const headline of ['Review: Cranford at The Lowry', 'Cranford at The Lowry – review', 'Review: Cranford at Lemon Tree Theatre', 'Review: Cranford at Orange Tree Theatre Bolton']) {
    assert.deepEqual([(await retry({ headline, fetchHtml })).retried, fs.readdirSync(path.join(dir, c.show.id)).length], [false, 1], headline);
  }
  assert.equal((await retry({ headline: 'Review: Cranford at the Orange Tree', fetchHtml })).retried, true);
});

test('a news page flagged isNonReview gives its slot to the review, under the review critic', (t) => {
  const c = CASES[0];
  const { dir } = slotHeldByNews(t, c);
  const file = path.join(dir, c.show.id, 'theatre-weekly--unknown.json');
  fs.writeFileSync(file, JSON.stringify({ showId: c.show.id, outletId: 'theatre-weekly', outlet: 'Theatre Weekly', criticName: 'Unknown', url: c.news, publishDate: '2026-11-03', wrongShow: true, isNonReview: true, contentTier: 'invalid' }));
  createOrMergeReviewFile(c.show.id, {
    outletId: 'theatre-weekly', outlet: 'Theatre Weekly', criticName: c.critic, url: c.url, source: 'submit-review-form', fields: { fullText: 'Nine Night review text. '.repeat(60), publishDate: c.date },
  }, { reviewTextsDir: dir, knownShowIds: new Set([c.show.id]), show: c.show });
  const filed = fs.readdirSync(path.join(dir, c.show.id)).map((f) => JSON.parse(fs.readFileSync(path.join(dir, c.show.id, f), 'utf8'))).filter((f) => f.url === c.url);
  assert.deepEqual(filed.map((f) => [f.criticName, !!f.isNonReview]), [[c.critic, false]]);
});

test('cousin: "<Title> at <House> – review" (WhatsOnStage, The Afronauts) is read on its page too', async (t) => {
  const { retry } = slotHeldByNews(t, CASES[1]);
  assert.equal((await retry({ headline: 'Club NVRLND at The Vaults – review' })).retried, true);
});

test('Theatre Weekly news, photo and interview posts are refused as reviews; its reviews are not', () => {
  const news = [...CASES.map((c) => c.news),
    'https://theatreweekly.com/orange-tree-theatre-reveals-full-cast-for-cranford-starring-tamsin-greig/', // the 2026-11-04 Cranford "miss"
    'https://theatreweekly.com/interview-tom-powell-on-the-silence-and-the-noise-at-park-theatre/',
    'https://theatreweekly.com/first-look-production-images-released-as-club-nvrlnd-begins-previews/',
    // The only matching phrase starts the slug.
    'https://theatreweekly.com/first-look-at-club-nvrlnd/',
    'https://theatreweekly.com/full-cast-for-cranford/',
    'https://theatreweekly.com/cast-announced-for-nine-night/',
    'https://theatreweekly.com/cranford-extends-run-after-rave-reviews/',
    'https://theatreweekly.com/mother-russia-extends-hampstead-theatre-run-after-selling-out-before-opening/'];
  for (const u of news) {
    assert.equal(submissionNonReviewReason(u), 'outlet-news-not-review', u);
    assert.equal(classifyGapCandidateUrl(u).ok, false, u);
  }
  // Older reviews carry no "review" in the slug.
  for (const u of [...URLS, 'https://theatreweekly.com/ragtime-charing-cross-theatre/', 'https://theatreweekly.com/review-first-look-at-the-vaults/']) assert.equal(namedNonReviewReason(u), null, u);
});
