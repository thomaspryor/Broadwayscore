// BRO-8678: the audit counts too-long rejects that shipped no LLM quote, and refuses to pass without data.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
const require = createRequire(import.meta.url);
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const { countTooLongWithoutQuote } = require('../../scripts/audit-pull-quote-too-long.js');
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([
  { id: 'live-show', title: 'Live', openingDate: '2020-01-01', status: 'open' },
  { id: 'soon-show', title: 'Soon', openingDate: '2030-01-01', status: 'upcoming' },
  { id: 'into-the-woods-2002', title: 'Into the Woods', openingDate: '2002-04-30' },
]));

test('counts only too-long rejects with no llmPullQuote', () => {
  const root = makeTmpDir(after, 'ptl-');
  fs.mkdirSync(path.join(root, 'show-a'));
  const w = (f, o) => fs.writeFileSync(path.join(root, 'show-a', f), JSON.stringify(o));
  w('a.json', { llmPullQuoteRejectReason: 'too-long' });
  w('b.json', { llmPullQuoteRejectReason: 'too-long', llmPullQuote: 'A fine quote.' });
  w('c.json', { llmPullQuoteRejectReason: 'too-short' });
  w('d.json', {});
  fs.writeFileSync(path.join(root, 'show-a', 'broken.json'), '{nope');
  const { n, files } = countTooLongWithoutQuote(root);
  assert.equal(n, 1);
  assert.deepEqual(files, ['show-a/a.json']);
});

test('files the site already excludes are not counted (their quote never ships)', () => {
  const root = makeTmpDir(after, 'ptl-');
  fs.mkdirSync(path.join(root, 'show-b'));
  const w = (f, o) => fs.writeFileSync(path.join(root, 'show-b', f), JSON.stringify(o));
  w('live.json', { llmPullQuoteRejectReason: 'too-long' });
  w('wrong.json', { llmPullQuoteRejectReason: 'too-long', wrongProduction: true });
  const excludedBy = (r) => (r.wrongProduction ? 'wrongProduction' : null);
  const { n, files } = countTooLongWithoutQuote(root, { excludedBy });
  assert.equal(n, 1);
  assert.deepEqual(files, ['show-b/live.json']);
});

test('the real exclusion rule flags a wrongProduction record', () => {
  const excludedBy = require('../../scripts/audit-pull-quote-too-long.js').liveSiteExclusion([{ id: 'into-the-woods-2002', title: 'Into the Woods', openingDate: '2002-04-30' }]);
  assert.equal(typeof excludedBy, 'function');
  assert.ok(excludedBy({ wrongProduction: true, wrongProductionReason: 'x', llmPullQuoteRejectReason: 'too-long' }, 'into-the-woods-2002', 'into-the-woods-2002/amny--matt-windman.json'));
});

test('the real exclusion rule leaves a live record and skips upcoming-show files', () => {
  const ex = require('../../scripts/audit-pull-quote-too-long.js').liveSiteExclusion([
    { id: 'live-show', title: 'Live', openingDate: '2020-01-01', status: 'open' },
    { id: 'soon-show', title: 'Soon', openingDate: '2030-01-01', status: 'upcoming' },
  ]);
  const rec = { llmPullQuoteRejectReason: 'too-long', fullText: 'x'.repeat(3000), isFullReview: true, contentTier: 'complete', assignedScore: 80 };
  assert.equal(ex(rec, 'live-show', 'live-show/a.json') || null, null);
  assert.equal(ex(rec, 'soon-show', 'soon-show/a.json'), 'upcomingShow');
});

test('CLI exits 3 (cannot verify), never 0, when review-texts is absent', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
  if (fs.existsSync(path.join(root, 'data', 'review-texts'))) return;
  const r = spawnSync('node', ['scripts/audit-pull-quote-too-long.js'], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 3);
});
