import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([{ id: 'rename-fixture-2026', title: 'Rename Fixture', venue: 'Fixture Theatre' }]));
const { deleteOrMoveReviewFile } = require('../../scripts/lib/review-file-op.js');
const { safeRenameReview } = require('../../scripts/lib/review-write-guard.js');

const show = 'rename-fixture-2026';
const plannedAt = '2026-01-01T00:00:00.000Z';
const planned = `${show}/metrmag--unknown.json`;
const renamed = `${show}/metrmag--kevin-t-baldwin.json`;
const url = 'https://www.metrmag.com/latest-reviews/rename-fixture-review';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'file-op-rename-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, show));
  fs.writeFileSync(path.join(root, planned), JSON.stringify({ showId: show, outletId: 'metrmag', outlet: 'MetrMag', criticName: 'Unknown', url }));
  // The real rename the collector uses, so the stamp this follows is the real one.
  safeRenameReview(path.join(root, planned), path.join(root, renamed), { newData: { showId: show, outletId: 'metrmag', outlet: 'MetrMag', criticName: 'Kevin T. Baldwin', url } });
  assert.equal(fs.existsSync(path.join(root, planned)), false, 'fixture rename happened');
  return root;
}

test('BRO-10108: a delete follows the collector rename of an unknown byline', (t) => {
  const root = fixture(t);
  const r = deleteOrMoveReviewFile(root, { operation: 'delete', sourcePath: planned }, { plannedAt });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.removed, renamed);
  assert.equal(fs.existsSync(path.join(root, renamed)), false);
});

test('BRO-10108: a move follows it to the planned destination', (t) => {
  const root = fixture(t);
  const r = deleteOrMoveReviewFile(root, { operation: 'move', sourcePath: planned, destPath: 'other-fixture-2026/metrmag--unknown.json' }, { plannedAt });
  assert.equal(r.ok, true, r.reason);
  assert.equal(fs.existsSync(path.join(root, 'other-fixture-2026/metrmag--unknown.json')), true);
});

test('a missing source with no matching stamp still fails: another article, or a named critic', (t) => {
  const root = fixture(t);
  const file = path.join(root, renamed);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...record, url: `${url}-other` }));
  assert.match(deleteOrMoveReviewFile(root, { operation: 'delete', sourcePath: planned }, { plannedAt }).reason, /Source not found/);
  assert.match(deleteOrMoveReviewFile(root, { operation: 'delete', sourcePath: `${show}/metrmag--jane-doe.json` }, { plannedAt }).reason, /Source not found/);
  assert.match(deleteOrMoveReviewFile(root, { operation: 'delete', sourcePath: '../x.json' }).reason, /escapes/);
  assert.equal(fs.existsSync(file), true);
});

test('a rename older than the plan, one the plan made itself, or no plan date is never followed', (t) => {
  const root = fixture(t);
  const del = { operation: 'delete', sourcePath: planned };
  for (const opts of [{ plannedAt: '2999-01-01T00:00:00.000Z' }, {}, { plannedAt, alreadyRemoved: new Set([planned]) }]) {
    assert.match(deleteOrMoveReviewFile(root, del, opts).reason, /Source not found/, JSON.stringify(opts));
  }
  assert.equal(fs.existsSync(path.join(root, renamed)), true);
});

test('a rename the collector already made to the planned name is done, not a failure', (t) => {
  const root = fixture(t);
  const r = deleteOrMoveReviewFile(root, { operation: 'rename', sourcePath: planned, destPath: renamed }, { plannedAt });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.removed, planned, 'a later action of the plan must not follow it again');
  assert.equal(fs.existsSync(path.join(root, renamed)), true);
});
