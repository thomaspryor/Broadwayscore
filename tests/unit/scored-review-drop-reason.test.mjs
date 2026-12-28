// BRO-10085: every scored review that is not on the site must have a named rule. The check that existed (BRO-7945) only
// judged files the canonical predicate calls includable, so a scored review hidden by a wrong flag was counted nowhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const show = { id: 'demo-2024', title: 'Demo', category: 'broadway', status: 'closed', openingDate: '2024-03-01' };
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([show]));
const { scoredDropReasons, countDropReasons, isOnSite, carriesScore } = require('../../scripts/lib/scored-absent');

const NOW = Date.parse('2026-12-27T00:00:00Z');
const file = (name, data) => ({ file: `${name}.json`, data: { textFetchedAt: '2024-03-02', assignedScore: 80, ...data } });
const run = (over) => scoredDropReasons({ showId: show.id, show, files: [], rows: [], ledger: new Map(), explain: () => null, nowMs: NOW, ...over });

test('a scored review off the site with no rule behind it is reported', () => {
  const rows = run({ files: [file('variety--a-critic', { outletId: 'variety', criticName: 'A Critic' })] });
  assert.deepEqual(rows.map((r) => [r.file, r.status]), [['variety--a-critic.json', 'no-reason']]);
  assert.deepEqual(countDropReasons(rows), { '(no reason)': 1 });
});

test('the rule comes from the rebuild ledger, then the canonical predicate, then a whole-show skip', () => {
  const files = [file('variety--a-critic', { outletId: 'variety', criticName: 'A Critic' }), file('ew--b-critic', { outletId: 'ew', criticName: 'B Critic' })];
  const rows = run({ files, ledger: new Map([['variety--a-critic.json', 'skippedCrossMarket']]), explain: (d) => (d.outletId === 'ew' ? 'nonReview' : null) });
  assert.deepEqual(rows.map((r) => r.reason), ['skippedCrossMarket', 'nonReview']);
  assert.ok(rows.every((r) => r.status === 'explained'));
  assert.equal(run({ files, show: { ...show, status: 'upcoming' } })[0].reason, 'skippedUpcomingShows');
});

test('a review on the site is not a drop, also when its byline was corrected', () => {
  const rows = [{ outletId: 'timeout-london', criticName: 'Tom Wicker', url: 'https://x.test/a' }];
  assert.equal(isOnSite({ outletId: 'timeout-london', criticName: 'Tom Whicker' }, rows), true);
  assert.equal(isOnSite({ outletId: 'timeout-london', criticName: 'Someone Else', url: 'https://x.test/a' }, rows), true);
  assert.equal(isOnSite({ outletId: 'timeout-london' }, rows), true);
  // A second critic at the same outlet is its own review: the outlet being present does not hide the drop.
  assert.equal(isOnSite({ outletId: 'timeout-london', criticName: 'Andrzej Lukowski' }, rows), false);
});

test('unscored files are not judged; a file newer than the rebuild waits', () => {
  assert.equal(carriesScore({ llmScore: { score: 71 } }), true);
  assert.equal(carriesScore({ llmScore: null, assignedScore: null }), false);
  assert.equal(run({ files: [file('a--b', { outletId: 'a', assignedScore: null })] }).length, 0);
  assert.equal(run({ files: [file('a--b', { outletId: 'a', textFetchedAt: '2026-12-26T12:00:00Z' })] })[0].status, 'grace');
});

test('audit-scored-absent counts them per rule and --strict fails on one with no reason', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'drop-reason-'));
  try {
    const texts = path.join(root, 'texts');
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    fs.mkdirSync(path.join(texts, show.id), { recursive: true });
    fs.writeFileSync(path.join(root, 'data', 'shows.json'), JSON.stringify({ shows: [show] }));
    fs.writeFileSync(path.join(root, 'data', 'reviews.json'), JSON.stringify({ reviews: [] }));
    const write = (n, d) => fs.writeFileSync(path.join(texts, show.id, `${n}.json`), JSON.stringify(d));
    const base = { textFetchedAt: '2024-03-02', publishDate: '2024-03-02', assignedScore: 80, contentTier: 'complete', fullText: 'word '.repeat(400) };
    write('ew--b-critic', { ...base, outletId: 'ew', criticName: 'B Critic', isNonReview: true, isNonReviewReason: 'interview' });
    const lines = [];
    const { run: audit } = require('../../scripts/audit-scored-absent');
    const opts = { root, argv: ['--strict'], log: (l) => lines.push(l), textsDir: texts, ledgers: new Map() };
    const clean = audit(opts);
    assert.equal(clean.exitCode, 0);
    assert.deepEqual(clean.drops.map((r) => r.reason), ['nonReview']);
    write('variety--a-critic', { ...base, outletId: 'variety', criticName: 'A Critic' });
    const dirty = audit(opts);
    assert.equal(dirty.exitCode, 1);
    assert.ok(lines.some((l) => /NO REASON demo-2024\/variety--a-critic\.json/.test(l)));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the rebuild runs this audit at the end of every full run', () => {
  const src = fs.readFileSync(new URL('../../scripts/rebuild-all-reviews.js', import.meta.url), 'utf8');
  assert.match(src, /require\('\.\/audit-scored-absent'\)\.run\(/);
});
