// BRO-9183: a review that gets its critic's name may be a copy of that critic's review at another outlet.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { flagCopiesAfterNaming } = require('./flag-copies-after-naming.js');
const scripts = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

test('checks each touched show once, in one run, and reports what it flagged', () => {
  const calls = [];
  const n = flagCopiesAfterNaming(['a', 'b', 'a'], (ids) => { calls.push(ids); return { status: 0, stdout: 'New syndicated duplicates found: 1\n' }; });
  assert.equal(n, 1);
  assert.deepEqual(calls, [['a', 'b']]);
});

test('nothing named, nothing run; a check that broke says so instead of reading as clean', () => {
  assert.equal(flagCopiesAfterNaming([], () => { throw new Error('must not run'); }), 0);
  assert.equal(flagCopiesAfterNaming(['a'], () => ({ status: 1, stdout: '', stderr: 'boom' })), null);
  assert.equal(flagCopiesAfterNaming(['a'], () => ({ status: 0, stdout: '' })), null);
});

test('a check that broke gives the real reason, on a line the CI log filter keeps', (t) => {
  const said = [];
  t.mock.method(console, 'log', (l) => said.push(l));
  flagCopiesAfterNaming(['a'], () => ({ status: null, stdout: '', stderr: `${'Domain collision '.repeat(60)}`, error: new Error('spawnSync node ETIMEDOUT') }));
  flagCopiesAfterNaming(['a'], () => ({ status: 1, stdout: '', stderr: `${'Domain collision '.repeat(60)}\nTypeError: boom` }));
  assert.match(said[0], /^\[.*ETIMEDOUT/);
  assert.match(said[1], /^\[.*TypeError: boom/);
});

// The published list is rebuilt later than the naming, so it still holds the old name (or none) when the check runs.
// Lightly edited text: too different for the same-text scan, so only the same-critic pass can see it.
for (const [what, listed, primaryListed, hidden] of [
  ['listed as Unknown', 'Unknown', true, true],
  ['listed under the wrong critic', 'Frank Meccia', true, true],
  ['not in the list: the rebuild settles it', null, true, false],
  ['whose original is not in the list stays on show', 'Unknown', false, false],
]) {
  test(`a copy just given its critic's name, ${what}`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'copies-'));
    try {
      const show = path.join(root, 'data/review-texts/demo-2026');
      fs.mkdirSync(show, { recursive: true });
      fs.mkdirSync(path.join(root, 'scripts'));
      fs.symlinkSync(path.join(scripts, 'lib'), path.join(root, 'scripts/lib'));
      const detector = path.join(root, 'scripts/detect-syndicated-duplicates.js');
      fs.copyFileSync(path.join(scripts, 'detect-syndicated-duplicates.js'), detector);
      const story = (edit) => Array.from({ length: 900 }, (_, i) => (edit && i % 11 === 0 ? `edit${i}` : `word${i}`)).join(' ');
      const mk = (outletId, fullText) => ({ showId: 'demo-2026', outletId, outlet: outletId, criticName: 'Paul Lisnek', url: `https://${outletId}.example/demo`, fullText, assignedScore: 70, llmScore: { score: 70 }, contentTier: 'complete' });
      const keep = mk('aaa', story(false)), copy = mk('bbb', story(true));
      for (const r of [keep, copy]) fs.writeFileSync(path.join(show, `${r.outletId}--x.json`), JSON.stringify(r));
      const row = (r, criticName) => ({ showId: r.showId, outletId: r.outletId, criticName, url: r.url, assignedScore: 70 });
      fs.writeFileSync(path.join(root, 'data/shows.json'), JSON.stringify({ shows: [{ id: 'demo-2026', title: 'Demo', category: 'regional', openingDate: '2026-05-01' }] }));
      fs.writeFileSync(path.join(root, 'data/reviews.json'), JSON.stringify({ reviews: [primaryListed && row(keep, 'Paul Lisnek'), listed && row(copy, listed)].filter(Boolean) }));
      const run = (ids) => spawnSync(process.execPath, [detector, `--show=${ids.join(',')}`], { encoding: 'utf8', env: { ...process.env, SHOWS_JSON_PATH: path.join(root, 'data/shows.json') } });
      assert.equal(flagCopiesAfterNaming(['demo-2026'], run), hidden ? 1 : 0);
      const read = (o) => JSON.parse(fs.readFileSync(path.join(show, `${o}--x.json`), 'utf8'));
      assert.equal(read('bbb').isSyndicatedDuplicate === true, hidden);
      assert.notEqual(read('aaa').isSyndicatedDuplicate, true);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
}

test('every job that puts a page byline on a review looks for copies afterwards', () => {
  const read = (f) => fs.readFileSync(path.join(scripts, f), 'utf8');
  const top = fs.readdirSync(scripts).filter((f) => f.endsWith('.js'));
  // Libraries that name a critic for the script that calls them.
  const libs = fs.readdirSync(path.join(scripts, 'lib')).filter((f) => f.endsWith('.js') && f !== 'review-file-writer.js' && /\bapplyPageByline\(/.test(read(`lib/${f}`).replace(/^\s*(\/\/|\*).*$/gm, '')));
  const jobs = top.filter((f) => /\bapplyPageByline\(/.test(read(f)) || libs.some((l) => read(f).includes(`./lib/${l.slice(0, -3)}'`)));
  for (const f of ['ingest-review-from-url.js', 'retry-empty-body-reviews.js', 'settle-cross-outlet-bylines.js', 'backfill-unknown-critics.js']) assert.ok(jobs.includes(f), `${f} not recognised`);
  assert.deepEqual(jobs.filter((f) => !/flagCopiesAfterNaming\(/.test(read(f))), []);
});
