// BRO-10227: a merge must not swap a review onto the address another run of the
// same show already holds (Hand to God 2014 took the 2015 Daily News review).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { mergeReviews } = require('../../scripts/lib/review-normalization.js');
const { applyReviewFieldEdit } = require('../../scripts/lib/review-field-edit.js');

const OLD = 'https://www.nydailynews.com/2014/03/10/sock-puppet-theater-review/';
const OTHER = 'http://www.nydailynews.com/entertainment/theater-arts/sock-puppet-article-1.2175377';
const show = { id: 'sock-puppet-off-broadway-2014', title: 'Sock Puppet', openingDate: '2014-03-10' };

function runDirs(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'other-run-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const d of ['sock-puppet-off-broadway-2014', 'sock-puppet-2015', 'other-show-2015']) fs.mkdirSync(path.join(root, d));
  return root;
}
const merge = (root, existingUrl, incomingUrl) => mergeReviews(
  { outletId: 'nydailynews', criticName: 'Joe D', url: existingUrl, fullText: '' },
  { outletId: 'nydailynews', criticName: 'Joe D', url: incomingUrl },
  {}, { show, showId: show.id, showDir: path.join(root, show.id), file: 'nydailynews--joe-d.json' },
);
const put = (root, run, data) => fs.writeFileSync(path.join(root, run, 'nydailynews--joe-d.json'), JSON.stringify(data));

test("another run's address is refused when ours is dated to this opening", (t) => {
  for (const held of [{ url: OTHER }, { url: OLD + 'x', playbillVerdictUrl: OTHER }, { _urlChangedClear: { from: OTHER } }]) {
    const root = runDirs(t);
    put(root, 'sock-puppet-2015', held);
    assert.equal(merge(root, OLD, OTHER).url, OLD, JSON.stringify(held));
  }
});

test('an address no other run holds, or held by a different show, still replaces', (t) => {
  const root = runDirs(t);
  put(root, 'other-show-2015', { url: OTHER });
  assert.equal(merge(root, OLD, OTHER).url, OTHER);
});

test("a copy the other run rejected does not hold the address", (t) => {
  for (const flag of ['wrongProduction', 'wrongShow']) {
    const root = runDirs(t);
    put(root, 'sock-puppet-2015', { url: OTHER, [flag]: true });
    assert.equal(merge(root, OLD, OTHER).url, OTHER, flag);
  }
});

test('a flag a person cleared, or an address the copy moved away from, still holds', (t) => {
  for (const held of [
    { url: OTHER, wrongProduction: true, wrongProductionManualClear: true },
    { url: OTHER, wrongProduction: true, humanReviewedWrongProduction: false },
    { url: OLD + 'x', wrongProduction: true, _urlChangedClear: { from: OTHER } },
  ]) {
    const root = runDirs(t);
    put(root, 'sock-puppet-2015', held);
    assert.equal(merge(root, OLD, OTHER).url, OLD, JSON.stringify(held));
  }
});

test('a stored address not dated to this opening is not protected', (t) => {
  const root = runDirs(t);
  put(root, 'sock-puppet-2015', { url: OTHER });
  const undated = 'http://www.nydailynews.com/entertainment/old-article-1.1716153';
  assert.equal(merge(root, undated, OTHER).url, OTHER);
});

test('the link can be put back to the address the stored text was fetched from', () => {
  const stored = 'http://www.nydailynews.com/entertainment/sock-puppet-review-article-1.1716153';
  const record = () => ({
    showId: 'sock-puppet-2015', outletId: 'nydailynews', url: stored, fetchMethod: 'archive', fullText: 'the stored review text',
    _urlChangedClear: { from: OTHER, to: stored },
    archiveOrgUrl: `http://web.archive.org/web/20230323140716/https://www.nydailynews.com/entertainment/theater-arts/sock-puppet-article-1.2175377`,
  });
  const edit = (rec) => applyReviewFieldEdit(rec, { field: 'url', oldValue: stored, newValue: OTHER }, { reason: 'x', at: '2026-12-31T00:00:00Z' });
  assert.equal(edit(record()).ok, true);
  assert.equal(edit({ ...record(), archiveOrgUrl: null }).ok, false);
  // A stale archive address beside text fetched some other way proves nothing.
  assert.equal(edit({ ...record(), fetchMethod: 'playwright' }).ok, false);
  assert.equal(edit({ ...record(), urlManualOverride: true }).ok, false);
});
