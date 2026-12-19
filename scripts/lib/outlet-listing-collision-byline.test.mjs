// BRO-7821: a byline-less feed stub ("<outlet>--unknown.json") refused because that slot already holds a
// FLAGGED file with another url (flagged-filename-collision, BRO-3182). The Reviews Hub's "Jack and the
// Beanstalk – Hackney Empire, London" (posted 2026-12-04 17:12 UTC) was refused by every window run behind
// the wrong-production Newcastle stub, and audit-aggregator-gap filed it the next day. Real writer, real
// slot rule (stubCriticName), real byline extractor; only the page fetch is a fixture.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { makeTmpDir } = require('./tmpdir-for-tests.js');
// Fixtures, not live core data (live-data-lane): an empty critic registry (read through the writer's
// test path, fixed at module load, so set before the require) and a shows.json holding only this show.
const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro7821-registry-'));
fs.writeFileSync(path.join(fixtureDir, 'critic-registry.json'), JSON.stringify({ critics: {} }));
process.env.BSC_CRITIC_REGISTRY_PATH = path.join(fixtureDir, 'critic-registry.json');
process.on('exit', () => fs.rmSync(fixtureDir, { recursive: true, force: true }));
const { useShowsFixture } = require('./shows-json-fixture.js');
const { collisionBylineRetry } = require('./outlet-listing-helpers.js');
const { createOrMergeReviewFile } = require('./review-file-writer.js');
const { stubCriticName, isSameUrlFlaggedTarget } = require('../outlet-listing-poller.js');

const show = { id: 'jack-and-the-beanstalk-off-west-end-2026', title: 'Jack and The Beanstalk', venue: 'Hackney Empire', openingDate: '2026-12-03', previewsStartDate: '2026-11-21', closingDate: '2027-01-10', status: 'open', category: 'off-west-end', market: 'west-end', cast: [], creativeTeam: [] };
process.on('exit', useShowsFixture([show]));
const HACKNEY = 'https://www.thereviewshub.com/26-jack-and-the-beanstalk-hackney-empire-london-2/';
const HACKNEY_HEADLINE = 'Jack and the Beanstalk – Hackney Empire, London';
const NEWCASTLE = 'https://www.thereviewshub.com/jack-and-the-beanstalk-newcastle-theatre-royal/';
const GREENWICH = 'https://www.thereviewshub.com/jack-and-the-beanstalk-greenwich-theatre-london/';
// The page's byline block as the site serves it (house meta author, then the "Reviewer:" line).
const page = (who) => `<html><head><meta name="author" content="The Reviews Hub - London" /></head><body><h1 class="post-title">${HACKNEY_HEADLINE}</h1><div class="sub-title">Reviewer: ${who}</div><a href="/author/trh_london/" rel="author">The Reviews Hub - London</a><div class="entry-content"><p>${'Pantomime. '.repeat(40)}</p></div></body></html>`;

function setup(t) {
  const dir = makeTmpDir(t, 'bro7821-');
  fs.mkdirSync(path.join(dir, show.id));
  fs.writeFileSync(path.join(dir, show.id, 'thereviewshub--unknown.json'), JSON.stringify({
    showId: show.id, outletId: 'thereviewshub', outlet: 'The Reviews Hub', criticName: 'Unknown', url: NEWCASTLE,
    publishDate: '2026-11-27', wrongProduction: true, wrongProductionProvenance: 'content', rejectionReason: 'wrong_production',
    // As on the real file: also marked a duplicate of the named Newcastle copy, which keeps the writer's
    // flagged-slot supersede (BRO-4956) from moving it aside.
    duplicateOf: 'thereviewshub--mark-clegg.json', duplicateReason: 'url-collision-detected-at-write',
  }, null, 2));
  return dir;
}
const writeAs = (dir, url) => (critic) => createOrMergeReviewFile(show.id, {
  outletId: 'thereviewshub', outlet: 'The Reviews Hub', criticName: critic, url, source: 'outlet-listing-poller', publishDate: '2026-12-04', fields: { publishDate: '2026-12-04' },
}, { reviewTextsDir: dir, knownShowIds: new Set([show.id]) });

test('the unresolved-byline write of the Hackney review is refused by the flagged Newcastle slot (the miss)', (t) => {
  const dir = setup(t);
  const r = writeAs(dir, HACKNEY)('Unknown');
  assert.equal(r.action, 'skipped');
  assert.equal(r.reason, 'flagged-filename-collision');
  assert.equal(isSameUrlFlaggedTarget(show.id, 'thereviewshub', HACKNEY, dir), false);
});

test('Hackney review: retried under the page byline and filed as a new file; the flagged slot is untouched', async (t) => {
  const dir = setup(t);
  const retry = await collisionBylineRetry({
    show, url: HACKNEY, headline: HACKNEY_HEADLINE, outletId: 'thereviewshub', publishDate: '2026-12-04',
    fetchHtml: async () => page('Clare Doyle'),
    slotCritic: (name) => stubCriticName(show.id, 'thereviewshub', name, HACKNEY, dir),
    write: writeAs(dir, HACKNEY),
  });
  assert.equal(retry.retried, true, JSON.stringify(retry));
  assert.equal(retry.criticName, 'Clare Doyle');
  assert.equal(retry.result.action, 'new');
  const filed = JSON.parse(fs.readFileSync(path.join(dir, show.id, 'thereviewshub--clare-doyle.json'), 'utf8'));
  assert.equal(filed.url, HACKNEY);
  const flagged = JSON.parse(fs.readFileSync(path.join(dir, show.id, 'thereviewshub--unknown.json'), 'utf8'));
  assert.equal(flagged.url, NEWCASTLE);
  assert.equal(flagged.wrongProduction, true);
});

test('another production of the title (Greenwich, house not named) is not retried and the page is never fetched', async (t) => {
  const dir = setup(t);
  let fetched = 0;
  const retry = await collisionBylineRetry({
    show, url: GREENWICH, headline: 'Jack and the Beanstalk – Greenwich Theatre, London',
    fetchHtml: async () => { fetched++; return page('Someone Else'); },
    slotCritic: (name) => stubCriticName(show.id, 'thereviewshub', name, GREENWICH, dir),
    write: writeAs(dir, GREENWICH),
  });
  assert.deepEqual([retry.retried, retry.reason, fetched], [false, 'not-title-at-venue', 0]);
});

test('another production at the SAME house (a different title at Hackney Empire) is not retried', async (t) => {
  const dir = setup(t);
  let fetched = 0;
  const url = 'https://www.thereviewshub.com/cinderella-hackney-empire-london/';
  const retry = await collisionBylineRetry({
    show, url, headline: 'Cinderella – Hackney Empire, London', outletId: 'thereviewshub', publishDate: '2026-12-04',
    fetchHtml: async () => { fetched++; return page('Clare Doyle'); },
    slotCritic: (name) => stubCriticName(show.id, 'thereviewshub', name, url, dir),
    write: () => { throw new Error('must not write'); },
  });
  assert.deepEqual([retry.retried, retry.reason, fetched], [false, 'not-title-at-venue', 0]);
});

test('the house named only in the URL slug, not the headline, is not retried (no metadata from URLs)', async (t) => {
  const dir = setup(t);
  let fetched = 0;
  const retry = await collisionBylineRetry({
    show, url: HACKNEY, headline: 'Jack and the Beanstalk review', outletId: 'thereviewshub', publishDate: '2026-12-04',
    fetchHtml: async () => { fetched++; return page('Clare Doyle'); },
    slotCritic: (name) => stubCriticName(show.id, 'thereviewshub', name, HACKNEY, dir),
    write: () => { throw new Error('must not write'); },
  });
  assert.deepEqual([retry.retried, retry.reason, fetched], [false, 'not-title-at-venue', 0]);
});

test('news or interview items naming the house are not retried', async (t) => {
  for (const [headline, url] of [
    ['Jack and the Beanstalk at Hackney Empire: cast announced', 'https://www.thereviewshub.com/jack-and-the-beanstalk-hackney-empire-cast-announced/'],
    ['An interview with the Hackney Empire Jack and the Beanstalk dame', 'https://www.thereviewshub.com/interview-hackney-empire-jack-and-the-beanstalk-dame/'],
  ]) {
    const retry = await collisionBylineRetry({ show, url, headline, fetchHtml: async () => page('Clare Doyle'), slotCritic: (n) => n, write: () => { throw new Error('must not write'); } });
    assert.equal(retry.retried, false, headline);
    assert.equal(retry.reason, 'reads-as-news', headline);
  }
});

test('no person byline on the page (house account only, or fetch failed): not retried', async (t) => {
  const houseOnly = '<html><head><meta name="author" content="The Reviews Hub - London" /></head><body><h1>x</h1></body></html>';
  for (const [fetchHtml, reason] of [[async () => houseOnly, 'no-byline'], [async () => { throw new Error('403'); }, 'fetch-failed'], [async () => '', 'fetch-failed']]) {
    const retry = await collisionBylineRetry({ show, url: HACKNEY, headline: HACKNEY_HEADLINE, outletId: 'thereviewshub', publishDate: '2026-12-04', fetchHtml, slotCritic: (n) => n, write: () => { throw new Error('must not write'); } });
    assert.deepEqual([retry.retried, retry.reason], [false, reason]);
  }
});

test('a named slot holding a DIFFERENT url is not merged into', async (t) => {
  const dir = setup(t);
  fs.writeFileSync(path.join(dir, show.id, 'thereviewshub--clare-doyle.json'), JSON.stringify({ showId: show.id, outletId: 'thereviewshub', criticName: 'Clare Doyle', url: 'https://www.thereviewshub.com/other-piece/' }));
  const retry = await collisionBylineRetry({
    show, url: HACKNEY, headline: HACKNEY_HEADLINE, outletId: 'thereviewshub', publishDate: '2026-12-04', fetchHtml: async () => page('Clare Doyle'),
    slotCritic: (name) => stubCriticName(show.id, 'thereviewshub', name, HACKNEY, dir),
    write: () => { throw new Error('must not write'); },
  });
  assert.deepEqual([retry.retried, retry.reason], [false, 'named-slot-taken']);
});
