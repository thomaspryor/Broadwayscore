// BRO-10449: pages that collect other critics' lines ("Cabaret reviews and photographs") counted as one critic's own review.
// The last test runs the real detector script on a scratch show, so it fails if the pass is unwired.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { findRoundupPages } = require('../../scripts/lib/round-up-by-text.js');

const text = (tag, n) => Array.from({ length: n }, (_, i) => `${tag}${i.toString(36)}`).join(' ');
const CRITICS = ['Ada Ash', 'Ben Birch', 'Cy Cedar', 'Di Dogwood', 'Ed Elm'];
const outlet = (c) => c.split(' ')[1].toLowerCase();
const file = (outletId, criticName, fullText, extra = {}) => ({ file: `${outletId}--x.json`, outletId, data: { outletId, criticName, fullText, url: `https://${outletId}.example/r`, ...extra } });
const reviews = (n, press = '') => CRITICS.slice(0, n).map((c) => file(outlet(c), c, `${text(outlet(c), 400)} ${press}`));
const passages = (n, size) => CRITICS.slice(0, n).map((c) => text(outlet(c), 400).split(' ').slice(50, 50 + size).join(' ')).join(' ');
const found = (files) => findRoundupPages(files).map((r) => r.file);

test('a page made of four colleagues\' passages is found, with or without their names', () => {
  const page = file('blog', 'Flo Fir', `${text('intro', 60)} ${passages(4, 60)}`);
  assert.deepEqual(found([...reviews(5), page]), ['blog--x.json']);
  assert.equal(findRoundupPages([...reviews(5), page])[0].colleagues, 4);
});

test('two round-ups of the same critics do not hide each other, and no critic is taken for one', () => {
  const two = ['blog', 'digest'].map((o) => file(o, `Flo ${o}`, `${text(`${o}intro`, 60)} ${passages(4, 60)}`));
  assert.deepEqual(found([...reviews(5), ...two]), ['blog--x.json', 'digest--x.json']);
});

test('a review that quotes colleagues, or only three of them, stays', () => {
  assert.deepEqual(found([...reviews(5), file('blog', 'Flo Fir', `${text('own', 900)} ${passages(5, 40)}`)]), []);
  assert.deepEqual(found([...reviews(5), file('blog', 'Flo Fir', `${text('intro', 60)} ${passages(3, 60)}`)]), []);
});

test('cast lists and press lines many reviews carry, and scanned print pages, are not colleagues\' passages', () => {
  const press = text('cast', 200);
  assert.deepEqual(found([...reviews(5, press), file('blog', 'Flo Fir', `${text('own', 150)} ${press}`)]), []);
  assert.deepEqual(found([...reviews(5), file('times', 'Flo Fir', `${text('intro', 60)} ${passages(4, 60)}`, { url: null })]), []);
});

test('detect-syndicated-duplicates.js hides the page, and only warns when a person said the review is real', () => {
  const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
  const run = (extra) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'round-up-'));
    try {
      const show = path.join(root, 'data/review-texts/demo-2026');
      fs.mkdirSync(path.join(root, 'scripts')); fs.mkdirSync(show, { recursive: true });
      fs.symlinkSync(path.join(repo, 'scripts/lib'), path.join(root, 'scripts/lib'));
      const script = path.join(root, 'scripts/detect-syndicated-duplicates.js');
      fs.copyFileSync(path.join(repo, 'scripts/detect-syndicated-duplicates.js'), script);
      const recs = [...reviews(5), file('blog', 'Flo Fir', `${text('intro', 60)} ${passages(4, 60)}`, extra)]
        .map((f) => ({ showId: 'demo-2026', outlet: f.outletId, assignedScore: 70, llmScore: { score: 70 }, contentTier: 'complete', ...f.data }));
      for (const r of recs) fs.writeFileSync(path.join(show, `${r.outletId}--x.json`), JSON.stringify(r));
      fs.writeFileSync(path.join(root, 'data/shows.json'), JSON.stringify({ shows: [{ id: 'demo-2026', title: 'Demo', category: 'regional', openingDate: '2026-05-01' }] }));
      fs.writeFileSync(path.join(root, 'data/reviews.json'), JSON.stringify({ reviews: recs.map((r) => ({ showId: r.showId, outletId: r.outletId, criticName: r.criticName, url: r.url, assignedScore: 70 })) }));
      const out = spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...process.env, SHOWS_JSON_PATH: path.join(root, 'data/shows.json') } });
      assert.equal(out.status, 0, out.stderr);
      return { out: out.stdout, flags: recs.filter((r) => JSON.parse(fs.readFileSync(path.join(show, `${r.outletId}--x.json`), 'utf8')).isRoundupArticle === true).map((r) => r.outletId) };
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  };
  const plain = run({});
  assert.deepEqual(plain.flags, ['blog'], plain.out);
  const cleared = run({ isRoundupArticle: false });
  assert.deepEqual(cleared.flags, []);
  assert.match(cleared.out, /blog--x\.json holds a round-up page's text/);
});
