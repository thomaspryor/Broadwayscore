import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { parseArgs, main } = require('../../scripts/lib/verify-data-backfill');
const { isSafeCheckCommand } = require('../../scripts/lib/check-paths');
const args = ['--outlet=local-paper,other-paper', '--publish-dates', '--category=regional,tour'];

test('outlet date acceptance has an explicit, safe selector', () => {
  assert.deepEqual(parseArgs(args).outletIds, ['local-paper', 'other-paper']);
  assert.equal(isSafeCheckCommand(`node scripts/lib/verify-data-backfill.js ${args.join(' ')}`), true);
  for (const bad of [args.slice(0, 1), [...args, '--apply'], ['--outlet=all', ...args.slice(1)], ['--outlet=../x', ...args.slice(1)]]) {
    assert.throws(() => parseArgs(bad));
    assert.equal(isSafeCheckCommand(`node scripts/lib/verify-data-backfill.js ${bad.join(' ')}`), false);
  }
});

test('date acceptance checks scored local rows, not unrelated markets or review counts alone', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'outlet-dates-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'data'));
  const write = (name, value) => fs.writeFileSync(path.join(root, 'data', name), JSON.stringify(value));
  write('shows.json', { shows: [{ id: 'local', category: 'regional' }, { id: 'tour', category: 'tour' }, { id: 'nyc', category: 'broadway' }] });
  write('outlet-registry.json', { outlets: { 'local-paper': {}, 'other-paper': {} } });
  const row = (showId, outletId, publishDate, assignedScore = 80) => ({ showId, outletId, publishDate, assignedScore });
  const rows = [row('local', 'local-paper', null), row('tour', 'other-paper', '2026-02-30'), row('nyc', 'local-paper', null), row('local', 'other-paper', null, null)];
  write('reviews.json', { reviews: rows });
  assert.equal(main(args, root), 1);
  rows[1].publishDate = '2026-02-28';
  write('reviews.json', { reviews: rows });
  assert.equal(main(args, root), 1, 'missing date alone fails');
  rows[0].publishDate = '2026-02-27'; rows[1].publishDate = '2026-02-30';
  write('reviews.json', { reviews: rows });
  assert.equal(main(args, root), 1, 'impossible calendar date alone fails');
  rows[1].publishDate = '2026-02-28';
  write('reviews.json', { reviews: rows });
  const before = fs.readFileSync(path.join(root, 'data', 'reviews.json'), 'utf8');
  assert.equal(main(args, root), 0);
  assert.equal(fs.readFileSync(path.join(root, 'data', 'reviews.json'), 'utf8'), before);
  write('reviews.json', { reviews: rows.filter(r => r.showId !== 'tour') });
  assert.equal(main(args, root), 1, 'an outlet with no scored local reviews cannot pass vacuously');
  assert.equal(main(['--outlet=typo', ...args.slice(1)], root), 2);
});
