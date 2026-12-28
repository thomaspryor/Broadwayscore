// RULE21: exercise the page reader AND the guarded writer, using a temporary corpus.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { outletPageAuthor, pageReaderVersion } = require('../../scripts/lib/outlet-page-author.js');
const restoreShows = require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]);
after(restoreShows);
const { applyPageByline } = require('../../scripts/lib/review-file-writer.js');
const { loadOutletRegistry } = require('../../scripts/lib/review-normalization.js');
const { shouldFillDefaultCritic } = require('../../scripts/lib/critic-fill-rules.js');

const page = (body, footer = 'Jonathan Baz') => `<div class="post hentry"><div class="post-body entry-content">${body}</div><div class="post-footer"><span class="post-author vcard">Posted by <span class="fn"><span itemprop="name">${footer}</span></span></span></div></div><aside>Owned by Jonathan Baz</aside>`;
const read = html => outletPageAuthor(html, { outletId: 'jonathan-baz' });
test('Blogger credits the post reviewer before the posting account', () => {
  assert.equal(read(page('<p>A review.</p>')), 'Jonathan Baz');
  assert.equal(read(page('<div><span>Reviewed by Heather Deacon</span></div>')), 'Heather Deacon');
  assert.equal(read(page('<span>Reviewed by: Charlotte O\'Growney</span>')), "Charlotte O'Growney");
  assert.equal(read(page('<p>Reviewed by <strong>Heather Deacon</strong></p>')), 'Heather Deacon');
  assert.equal(read(page('<p>Reviewed by Heather Deacon and a guest</p>')), null);
  assert.equal(read(page('<p>A review.</p>', 'Another Person')), null);
  assert.equal(read('<aside>Owned by Jonathan Baz</aside>'), null);
  assert.equal(read(page('<p>A review.</p>') + page('<p>Another review.</p>')), null);
  assert.equal(outletPageAuthor(page('<p>A review.</p>'), { outletId: 'another-outlet' }), undefined);
  assert.ok(pageReaderVersion('jonathan-baz') > 0);
});

test('the revised guest reader invalidates the previous page-reader stamp', () => {
  assert.ok(pageReaderVersion('jonathan-baz') > 1);
});

for (const [label, body] of [
  ['br inside an element', '<span>Reviewed by Emma Kaabachi<br>Runs until Sunday</span>'],
  ['direct body text', 'Reviewed by Emma Kaabachi<br>Photo credit: A Photographer'],
  ['adjacent blocks', '<div>Reviewed by <b>Emma Kaabachi</b></div><p>Runs until Sunday</p>'],
  ['direct text before a block', 'Reviewed by Emma Kaabachi<div>Photo credit: A Photographer</div>'],
]) {
  test(`guest credit survives ${label}`, () => {
    assert.equal(read(page(body)), 'Emma Kaabachi');
  });
}

test('the real writer accepts a footer byline at the own outlet, without changing the dry-run file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-10011-byline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const data = { outletId: 'jonathan-baz', criticName: 'Unknown', url: 'https://www.jonathanbaz.com/review.html', fullText: 'The article body has no critic credit.' };
  const file = path.join(dir, 'jonathan-baz--unknown.json');
  const original = JSON.stringify(data);
  fs.writeFileSync(file, original);
  const result = applyPageByline(file, data, { showId: 'fixture-show', criticName: read(page('<p>A review.</p>')), dryRun: true });
  assert.equal(result.applied, true, result.reason);
  assert.equal(path.basename(result.newPath), 'jonathan-baz--jonathan-baz.json');
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(dir), ['jonathan-baz--unknown.json']);
});

test('the real writer refuses an unconfirmed Jonathan Baz byline on another outlet', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-10011-other-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const data = { outletId: 'guardian', criticName: 'Unknown', url: 'https://www.theguardian.com/stage/review', fullText: 'The article body has no critic credit.' };
  const file = path.join(dir, 'guardian--unknown.json');
  fs.writeFileSync(file, JSON.stringify(data));
  const result = applyPageByline(file, data, { showId: 'fixture-show', criticName: 'Jonathan Baz', dryRun: true });
  assert.equal(result.applied, false);
  assert.ok(['outlet-name', 'rotating-byline-unconfirmed'].includes(result.reason), result.reason);
});

test('the writer preserves guest credits and refuses unnamed, locked and duplicate posts', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-10011-guests-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'jonathan-baz--unknown.json');
  const data = { outletId: 'jonathan-baz', criticName: 'Unknown', url: 'https://www.jonathanbaz.com/review.html' };
  fs.writeFileSync(file, JSON.stringify(data));
  for (const [body, critic] of [
    ['Reviewed by Emma Kaabachi<br>Runs until Sunday', 'Emma Kaabachi'],
    ['<div>Reviewed by Florit Shoihet<br>Photo credit: A Photographer</div>', 'Florit Shoihet'],
  ]) {
    const result = applyPageByline(file, data, { showId: 'fixture-show', criticName: read(page(body)), dryRun: true });
    assert.equal(result.applied, true, result.reason);
    assert.equal(path.basename(result.newPath), `jonathan-baz--${critic.toLowerCase().replaceAll(' ', '-')}.json`);
  }
  for (const html of [
    '<aside>Owned by Jonathan Baz</aside>',
    page('Reviewed by Heather Deacon and a guest<br>Runs until Sunday'),
    page('<p>A review.</p>', 'Unknown'),
  ]) {
    assert.equal(read(html), null);
    assert.equal(applyPageByline(file, data, { showId: 'fixture-show', criticName: read(html), dryRun: true }).applied, false);
  }
  for (const flags of [{ _locked: true }, { criticNameManual: true }, { duplicateOf: 'other.json' }, { wrongProduction: true }]) {
    assert.equal(applyPageByline(file, { ...data, ...flags }, { showId: 'fixture-show', criticName: 'Jonathan Baz', dryRun: true }).applied, false);
  }
});

for (const [outletId, criticName, domain] of [
  ['jonathan-baz', 'Jonathan Baz', 'jonathanbaz.com'],
  ['andrew-j-stillman', 'Andrew J. Stillman', 'andrewjstillman.com'],
  ['colin-thomas', 'Colin Thomas', 'colinthomas.ca'],
  ['ashleyhajimirsadeghi', 'Ashley Hajimirsadeghi', 'ashleyhajimirsadeghi.com'],
  ['gauravnijjer', 'Gaurav Singh Nijjer', 'gauravnijjer.com'],
]) {
  test(`a supplied own-page byline at ${outletId} is accepted without introducing a default`, (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-10011-cousin-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const data = { outletId, criticName: 'Unknown', url: `https://${domain}/review` };
    const file = path.join(dir, `${outletId}--unknown.json`);
    fs.writeFileSync(file, JSON.stringify(data));
    const result = applyPageByline(file, data, { showId: 'fixture-show', criticName, dryRun: true });
    assert.equal(result.applied, true, result.reason);
    const outlet = loadOutletRegistry().outlets[outletId];
    assert.ok(outlet, 'the outlet must exist for the default-critic guard');
    assert.equal(shouldFillDefaultCritic(outlet), false);
    const foreign = { ...data, outletId: 'guardian', url: 'https://www.theguardian.com/stage/review' };
    assert.equal(applyPageByline(path.join(dir, 'guardian--unknown.json'), foreign, { showId: 'fixture-show', criticName, dryRun: true }).applied, false);
  });
}
