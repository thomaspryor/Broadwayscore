import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { resolveReviewAssertionPath, reroutedReviewPath } = require('../../scripts/lib/review-assertion-path.js');
const { safeRenameReview } = require('../../scripts/lib/review-write-guard.js');
const ROOT = path.resolve(import.meta.dirname, '../..');
const SHOW = 'august-osage-county-national-theatre-west-end-2008';
const OLD = `${SHOW}/independent--michaelcoveney.json`;
const NEW = `${SHOW}/independent--michael-coveney.json`;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(ROOT, '.tmp-review-assertion-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const record = { showId: SHOW, outletId: 'independent', criticName: 'Michael Coveney', url: 'https://example.com/review' };
  const write = (rel, data = record) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), JSON.stringify(data));
  };
  const renamed = () => {
    write(OLD);
    assert.equal(safeRenameReview(path.join(root, OLD), path.join(root, NEW)).wrote, true);
    return JSON.parse(fs.readFileSync(path.join(root, NEW), 'utf8'));
  };
  return { root, record, write, renamed };
}

// RULE21: the real rename writer's breadcrumb must keep historical assertions
// working without hiding a missing, ambiguous or different-article review.
test('BRO-9480 follows a byline rename written by safeRenameReview', (t) => {
  const { root, write, renamed } = fixture(t);
  write(OLD);
  assert.equal(resolveReviewAssertionPath(root, OLD), path.join(root, OLD));
  renamed();
  assert.equal(resolveReviewAssertionPath(root, OLD), path.join(root, NEW));
  assert.equal(resolveReviewAssertionPath(root, NEW), path.join(root, NEW));
});

test('a missing record is not replaced by a similarly named critic file', (t) => {
  const { root, write } = fixture(t);
  assert.equal(resolveReviewAssertionPath(root, OLD), null);
  write(NEW);
  assert.equal(resolveReviewAssertionPath(root, OLD), null);
});

test('a rename with a changed or absent article URL does not satisfy the assertion', (t) => {
  const { root, write, renamed } = fixture(t);
  const data = renamed();
  write(NEW, { ...data, url: 'https://example.com/another-review' });
  assert.equal(resolveReviewAssertionPath(root, OLD), null);
  delete data._renamedFrom.url;
  write(NEW, data);
  assert.equal(resolveReviewAssertionPath(root, OLD), null);
});

test('ambiguous successors and reviews in another show fail closed', (t) => {
  const { root, write, renamed } = fixture(t);
  const data = renamed();
  write(`${SHOW}/independent--another-copy.json`, data);
  assert.equal(resolveReviewAssertionPath(root, OLD), null);
  fs.rmSync(path.join(root, SHOW), { recursive: true });
  write('another-show/independent--michael-coveney.json', data);
  assert.equal(resolveReviewAssertionPath(root, OLD), null);
  write(NEW, { ...data, showId: 'another-show' });
  assert.equal(resolveReviewAssertionPath(root, OLD), null);
});

test('BRO-10343: a review moved to another production is found by its reroute breadcrumb only', (t) => {
  const { root, record, write } = fixture(t);
  const there = 'august-osage-county-2007/independent--michaelcoveney.json';
  const moved = { ...record, showId: 'august-osage-county-2007', reroutedFrom: SHOW };
  assert.throws(() => reroutedReviewPath(path.join(root, 'absent'), OLD, record.url));
  write(there, moved);
  assert.equal(reroutedReviewPath(root, OLD, record.url), path.join(root, there));
  assert.equal(resolveReviewAssertionPath(root, OLD), null, 'the in-show resolver still never leaves the show');
  for (const bad of [{ reroutedFrom: undefined }, { reroutedFrom: 'evita-2012' }, { showId: SHOW }, { url: '' }, { url: 'https://example.com/another-review' }]) {
    write(there, { ...moved, ...bad });
    assert.equal(reroutedReviewPath(root, OLD, record.url), null, JSON.stringify(bad));
  }
  write(there, moved);
  write('evita-2012/independent--michaelcoveney.json', { ...moved, showId: 'evita-2012' });
  assert.equal(reroutedReviewPath(root, OLD, record.url), null, 'two destinations are ambiguous');
  fs.rmSync(path.join(root, 'evita-2012'), { recursive: true });
  write(`${SHOW}/the-independent--michael-coveney.json`);
  assert.equal(reroutedReviewPath(root, OLD, record.url), null, 'the same article is back on the old page under another name');
  fs.rmSync(path.join(root, SHOW), { recursive: true });
  write(OLD);
  assert.equal(reroutedReviewPath(root, OLD, record.url), null, 'still on the old page: not moved');
});

test('sidecars and paths outside a show cannot stand in for a review', (t) => {
  const { root, write, renamed } = fixture(t);
  const data = renamed();
  fs.unlinkSync(path.join(root, NEW));
  write(`${SHOW}/_rename.json`, data);
  assert.equal(resolveReviewAssertionPath(root, OLD), null);
  for (const rel of [null, '', '../outside.json', `${SHOW}/../outside.json`, `${SHOW}/_rename.json`, `${SHOW}/..\\outside.json`]) {
    assert.equal(resolveReviewAssertionPath(root, rel), null);
  }
});
