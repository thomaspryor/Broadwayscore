import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { outletPageAuthor, pageReaderVersion } = require('../../scripts/lib/outlet-page-author.js');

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
