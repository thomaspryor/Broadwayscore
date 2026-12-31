// LIVE-DATA-LANE: runs the real review writer, which reads data/critic-registry.json and data/retired-show-ids.json (bot-committed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([{ id: 'redirect-show', title: 'Redirect Show' }, { id: 'other-show', title: 'Other Show' }]));
// The wiring in ingest-urls.js: chooseIngestUrl picks the URL, then the real writer and the real stale check run on it.
const { chooseIngestUrl, movedFromFields } = require('../../scripts/lib/ingest-stored-url.js');
const { createOrMergeReviewFile } = require('../../scripts/lib/review-file-writer.js');
const { findExistingReviewFile } = require('../../scripts/lib/review-normalization.js');
const { findStaleFieldsAfterUpdate } = require('../../scripts/lib/stale-merge-check.js');
const SHOW = 'redirect-show';
const REQUESTED = 'https://stageandcinema.com/?p=114946';
const PERMALINK = 'https://stageandcinema.com/2026/05/07/a-review/';
const BODY = 'The cast plays this musical with real wit, and the direction keeps every scene moving toward its final song. '.repeat(12).trim();

function ingest(t, { existing = {}, outletId = 'stage-and-cinema', requestedUrl = REQUESTED, finalUrl = PERMALINK, criticName = 'Unknown' } = {}) {
  const reviewTextsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-10289-'));
  t.after(() => fs.rmSync(reviewTextsDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(reviewTextsDir, SHOW));
  for (const [file, data] of Object.entries(existing)) {
    fs.mkdirSync(path.dirname(path.join(reviewTextsDir, file)), { recursive: true });
    fs.writeFileSync(path.join(reviewTextsDir, file), JSON.stringify(data));
  }
  const showDir = path.join(reviewTextsDir, SHOW);
  const { url, movedFrom } = chooseIngestUrl({ requestedUrl, finalUrl, showId: SHOW, outletId, reviewTextsDir });
  const preExisting = findExistingReviewFile(showDir, outletId, criticName, url);
  const result = createOrMergeReviewFile(SHOW, {
    outletId, outlet: outletId, criticName, url, source: 'ingest-urls', fields: { fullText: BODY, ...movedFromFields({ movedFrom, url, preExisting }) },
  }, { reviewTextsDir, knownShowIds: [SHOW] });
  const files = fs.readdirSync(showDir).filter((f) => f.endsWith('.json'));
  const landed = result.filepath ? JSON.parse(fs.readFileSync(result.filepath, 'utf8')) : null;
  return { url, result, files, landed, reviewTextsDir, stale: findStaleFieldsAfterUpdate({ preExisting, url, fullText: BODY, landed }) };
}
const held = (extra) => ({ [`${SHOW}/stage-and-cinema--jane-critic.json`]: {
  showId: SHOW, outletId: 'stage-and-cinema', outlet: 'Stage and Cinema', criticName: 'Jane Critic', url: REQUESTED, ...extra } });

test('ingest: a complete ?p=N file with an unread byline gets no second file and no stale url', (t) => {
  const r = ingest(t, { existing: held({ fullText: BODY, contentTier: 'complete' }) });
  assert.deepEqual(r.files, ['stage-and-cinema--jane-critic.json']);
  assert.equal(r.landed.url, REQUESTED);
  assert.deepEqual(r.stale, []);
});

test('ingest: a textless ?p=N stub with a star score keeps the score and gains the text', (t) => {
  const r = ingest(t, { existing: held({ originalScore: '4/5', contentTier: 'stub' }) });
  assert.deepEqual(r.files, ['stage-and-cinema--jane-critic.json']);
  assert.equal(r.landed.fullText, BODY);
  assert.equal(r.landed.originalScore, '4/5');
  assert.deepEqual(r.stale, []);
});

test('ingest: with no file for the requested URL, the new address is stored', (t) => {
  const r = ingest(t, { criticName: 'Jane Critic' });
  assert.equal(r.result.action, 'new');
  assert.equal(r.landed.url, PERMALINK);
  assert.equal(r.landed.fullText, BODY);
  // The old link arriving again: unresolved it makes no second file, resolved it is the same review.
  const again = createOrMergeReviewFile(SHOW, { outletId: 'stage-and-cinema', outlet: 'Stage and Cinema', criticName: 'Unknown', url: REQUESTED, source: 'ingest-urls', fields: { fullText: BODY } }, { reviewTextsDir: r.reviewTextsDir, knownShowIds: [SHOW] });
  assert.match(again.reason || '', /merged-duplicate-url/, JSON.stringify(again));
  assert.equal(chooseIngestUrl({ requestedUrl: REQUESTED, finalUrl: PERMALINK, showId: SHOW, outletId: 'stage-and-cinema', reviewTextsDir: r.reviewTextsDir }).url, PERMALINK);
});

test('ingest: a blocklisted or merged-away link does not return under its new address', (t) => {
  const blocked = ingest(t, { existing: { [`${SHOW}/_blocklist.json`]: { urls: [{ url: REQUESTED, reason: 'deleted' }] } } });
  assert.equal(blocked.result.reason, 'blocklisted-url');
  const merged = ingest(t, { existing: held({ url: 'https://stageandcinema.com/2026/05/09/survivor/', fullText: BODY, mergedDuplicateUrls: [REQUESTED] }) });
  assert.equal(merged.url, REQUESTED);
  assert.deepEqual(merged.files, ['stage-and-cinema--jane-critic.json']);
});

test('chooseIngestUrl keeps a BroadwayWorld city and any address the outlet does not own', (t) => {
  // Its own empty folder: os.tmpdir() itself holds other programs' JSON, and one that read `null` turned this red (BRO-10359).
  const reviewTextsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'choose-ingest-'));
  t.after(() => fs.rmSync(reviewTextsDir, { recursive: true, force: true }));
  const choose = (outletId, requestedUrl, finalUrl) => chooseIngestUrl({ requestedUrl, finalUrl, showId: SHOW, outletId, reviewTextsDir }).url;
  const bare = 'https://www.broadwayworld.com/article/Review-X-20261201';
  const dallas = 'https://www.broadwayworld.com/dallas/article/Review-X-20261201';
  assert.equal(choose('broadwayworld', dallas, bare), dallas);
  assert.equal(choose('broadwayworld', bare, dallas), dallas);
  assert.equal(choose('stage-and-cinema', REQUESTED, 'https://elsewhere.com/a-review/'), REQUESTED);
});

test('ingest: a sister-paper address is stored under the outlet that was asked for', (t) => {
  const finalUrl = 'https://www.almanacnews.com/ae/2026/07/15/review-x/';
  const r = ingest(t, { outletId: 'palo-alto-online', requestedUrl: 'https://www.paloaltoonline.com/ae/2026/07/15/review-x/', finalUrl });
  assert.equal(r.result.action, 'new', JSON.stringify(r.result));
  assert.equal(r.landed.url, finalUrl);
});

test('chooseIngestUrl keeps the requested URL while a flagged file or another show holds it', (t) => {
  assert.equal(ingest(t, { existing: held({ wrongProduction: true }) }).url, REQUESTED);
  const other = { 'other-show/stage-and-cinema--jane-critic.json': { showId: 'other-show', outletId: 'stage-and-cinema', criticName: 'Jane Critic', url: REQUESTED, fullText: BODY } };
  assert.equal(ingest(t, { existing: other }).url, REQUESTED);
});

test('ingest: the old link is remembered on a file that already holds the new address', (t) => {
  const r = ingest(t, { existing: held({ url: PERMALINK, fullText: BODY, contentTier: 'complete' }), criticName: 'Jane Critic' });
  assert.deepEqual(r.files, ['stage-and-cinema--jane-critic.json']);
  assert.deepEqual(r.landed.mergedDuplicateUrls, [REQUESTED]);
});

