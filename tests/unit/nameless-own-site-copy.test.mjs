// LIVE-DATA-LANE: explainExclusion reads the tracked outlet registry and critic aliases that bots rewrite.
// BRO-10476: a nameless copy on a single-critic site is that critic's repost of the paper's review.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { publishedCritic } = require('../../scripts/lib/critic-fill-rules');
const { explainExclusion } = require('../../scripts/lib/review-guards');

const show = { id: 'a-streetcar-named-desire-off-broadway-2025', title: 'A Streetcar Named Desire', category: 'off-broadway', openingDate: '2025-03-04' };
const text = 'Paul Mescal and Patsy Ferran make this Streetcar a ferocious night at BAM. '.repeat(60);
const row = (outletId, criticName) => ({ showId: show.id, outletId, outlet: outletId, criticName, url: `https://www.${outletId}.com/streetcar-review`, fullText: text, contentTier: 'complete', assignedScore: 80, publishDate: '2025-03-12' });

function showDir(t, files) {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nameless-copy-')), show.id);
  fs.mkdirSync(dir);
  t.after(() => fs.rmSync(path.dirname(dir), { recursive: true, force: true }));
  for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), JSON.stringify(data));
  return (name) => explainExclusion(files[name], show, path.join(dir, name));
}

test('a nameless own-site copy is dropped while the paper copy is live', (t) => {
  const why = showDir(t, { 'dailybeast--tim-teeman.json': row('dailybeast', 'Tim Teeman'), 'timteeman--unknown.json': row('timteeman', null) });
  assert.equal(why('dailybeast--tim-teeman.json'), null);
  assert.equal(why('timteeman--unknown.json'), 'knownSyndicationSecondary');
});

test('with no live paper copy the own-site one stays', (t) => {
  const why = showDir(t, { 'timteeman--unknown.json': row('timteeman', null) });
  assert.equal(why('timteeman--unknown.json'), null);
});

test('only a single-critic outlet lends its name', () => {
  assert.equal(publishedCritic(null, { defaultCritic: 'Tim Teeman' }), 'Tim Teeman');
  assert.equal(publishedCritic('Unknown', { defaultCritic: 'A B', multiAuthor: true }), 'Unknown');
  assert.equal(publishedCritic('Jane Doe', { defaultCritic: 'Tim Teeman' }), 'Jane Doe');
});

test('the staleness scan and press-night status read a nameless copy the same way', (t) => {
  const files = { 'dailybeast--tim-teeman.json': row('dailybeast', 'Tim Teeman'), 'timteeman--unknown.json': row('timteeman', null) };
  const why = showDir(t, files);
  assert.equal(why('timteeman--unknown.json'), 'knownSyndicationSecondary');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nameless-mirror-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, show.id));
  for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(dir, show.id, name), JSON.stringify(data));
  const { isUnflaggedSyndicationSecondary } = require('../../scripts/lib/rebuild-staleness-scan');
  assert.equal(isUnflaggedSyndicationSecondary(files['timteeman--unknown.json'], 'timteeman--unknown.json', Object.keys(files), path.join(dir, show.id), show), true);
  const { readReviewFileState } = require('../../scripts/lib/press-night-review-state');
  const state = readReviewFileState(show.id, show, { dir });
  assert.ok(state.files.find((f) => f.file === 'timteeman--unknown.json').syndicatedUnder);
});
