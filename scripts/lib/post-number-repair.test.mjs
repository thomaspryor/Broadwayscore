import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { findLivePost, canLookUpPost } = require('./post-number-repair.js');
const { isSoft404Body } = require('./soft-404-body.js');

const OLD = 'https://www.theatermania.com/news/review-in-clay-molds-a-forgotten-legacy-into-something-resonant_1760431/';
const NEW = OLD.replace('1760431', '1817329');
const SLUG = 'review-in-clay-molds-a-forgotten-legacy-into-something-resonant';
const GONE = '<p>It seems we can&rsquo;t find what you&rsquo;re looking for. Perhaps searching can help.</p>';
const listing = (posts) => { const f = async (u) => { f.asked.push(u); return posts; }; f.asked = []; return f; };

test('a wrong post number resolves to the live address by headline', async () => {
  const f = listing([{ slug: SLUG, link: NEW }]);
  assert.equal(await findLivePost(OLD, GONE, f), NEW);
  assert.match(f.asked[0], new RegExp(`slug=${SLUG}`));
});

test('a page that is alive is never looked up', async () => {
  const f = listing([{ slug: SLUG, link: NEW }]);
  assert.equal(await findLivePost(OLD, '<p>In Clay is a delight.</p>', f), null);
  assert.equal(f.asked.length, 0);
});

test('no match, two matches, another slug, the same id or another site all give null', async () => {
  for (const posts of [
    [], null, { code: 'rest_error' },
    [{ slug: SLUG, link: NEW }, { slug: SLUG, link: NEW }],
    [{ slug: 'review-other', link: 'https://www.theatermania.com/news/review-other_5/' }],
    [{ slug: SLUG, link: OLD }],
    [{ slug: SLUG, link: `https://example.com/news/${SLUG}_9/` }],
  ]) assert.equal(await findLivePost(OLD, GONE, listing(posts)), null);
});

test('bare show titles, other sites and addresses without a post number are left alone', () => {
  assert.equal(canLookUpPost(OLD), true);
  // Bare show titles: gutenberg-2023 would have taken the 2007 production's review.
  assert.equal(canLookUpPost('https://www.theatermania.com/broadway/reviews/gutenberg-the-musical_96847.html'), false);
  assert.equal(canLookUpPost('https://www.theatermania.com/broadway/reviews/nice-work-if-you-can-get-it_52849.html'), false);
  assert.equal(canLookUpPost('https://www.theatermania.com/news/review-evita_57088/'), false);
  assert.equal(canLookUpPost('https://www.theatermania.com/tags/fly-goddess'), false);
  assert.equal(canLookUpPost('https://variety.com/2025/legit/reviews/x_1/'), false);
  assert.equal(canLookUpPost('not a url'), false);
});

test('the collector reads the same template as "not found", never as a failed review', () => {
  assert.equal(isSoft404Body('It seems we can’t find what you’re looking for. Perhaps searching can help. ©1999-2026 TheaterMania.com, Inc. All Rights Reserved.'), true);
  assert.equal(isSoft404Body(`It seems we can't find what you're looking for in a revival, but this one comes close. ${'The cast is superb. '.repeat(200)}`), false);
});

test('the weekly link repair uses it when a page answers 200', () => {
  const src = readFileSync(new URL('../rediscover-review-urls.js', import.meta.url), 'utf8');
  assert.match(src, /await relinkWrongPostNumber\(c, body\)/);
  assert.match(src, /findLivePost\(c\.url, body, fetchListingJson\)/);
});

// Runs the real script on a throwaway review folder; a stub stands in for the site.
function runRepair(files, ledger) {
  const dir = mkdtempSync(join(tmpdir(), 'relink-'));
  const show = join(dir, 'data/review-texts/in-clay-regional-2025');
  mkdirSync(show, { recursive: true });
  for (const [name, data] of Object.entries(files)) writeFileSync(join(show, name), JSON.stringify(data));
  writeFileSync(join(dir, 'data/review-texts/failed-fetches.json'), JSON.stringify(ledger));
  const stub = join(dir, 'stub.cjs');
  writeFileSync(stub, `globalThis.fetch = async (u) => String(u).includes('wp-json')
    ? new Response(${JSON.stringify(JSON.stringify([{ slug: SLUG, link: NEW }]))}) : new Response(${JSON.stringify(GONE)});`);
  const env = { ...process.env, CI: '', GITHUB_ACTIONS: '' };
  const out = execFileSync(process.execPath, ['--require', stub, fileURLToPath(new URL('../rediscover-review-urls.js', import.meta.url)), '--phase=2'], { cwd: dir, env, encoding: 'utf8' });
  const read = (n) => JSON.parse(readFileSync(join(show, n), 'utf8'));
  const result = { out, stub: read('theatermania--unknown.json'), ledger: JSON.parse(readFileSync(join(dir, 'data/review-texts/failed-fetches.json'), 'utf8')) };
  rmSync(dir, { recursive: true, force: true });
  return result;
}
const REVIEW = { showId: 'in-clay-regional-2025', outletId: 'theatermania', outlet: 'TheaterMania', criticName: 'Unknown', url: OLD, incompleteReason: 'scraper_garbage', fetchDiscoveryAbandoned: true, fetchRetryAfter: '2099-01-01T00:00:00Z' };
const LEDGER = [{ reviewId: 'in-clay-regional-2025/theatermania--unknown.json', url: OLD, failureReason: 'garbage_content', failureCount: 3 }];

test('the repair corrects the link and lets the review be fetched again', () => {
  const r = runRepair({ 'theatermania--unknown.json': REVIEW }, LEDGER);
  assert.equal(r.stub.url, NEW);
  assert.equal(r.stub.fetchDiscoveryAbandoned, undefined);
  assert.equal(r.stub.fetchRetryAfter, undefined);
  assert.deepEqual(r.ledger, []);
});

test('a live link another critic already holds is refused, and nothing is written', () => {
  const r = runRepair({
    'theatermania--unknown.json': { ...REVIEW, criticName: 'Pat Example' },
    'theatermania--sam-sample.json': { ...REVIEW, criticName: 'Sam Sample', url: NEW, fullText: 'x'.repeat(2000), incompleteReason: undefined },
  }, LEDGER);
  assert.equal(r.stub.url, OLD);
  assert.equal(r.ledger.length, 1);
  assert.match(r.out, /Refused \(skippedUrlOwnedByOtherCritic\)/);
});
