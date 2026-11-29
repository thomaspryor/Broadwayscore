import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const m = require('./syndicated-outlet-stub.js');

const real = { criticName: 'Chris Jones', outletId: 'nydailynews', fullText: 'x'.repeat(4641), contentTier: 'complete' };
const stub = { criticName: null, outletId: 'nydailynews', fullText: null, contentTier: 'excerpt', isFullReview: false };

test('stub beside an excluded complete syndicated secondary is dropped', () => {
  const set = new Set();
  m.noteSyndicatedExclusion(set, 'nydailynews', real);
  assert.equal(m.dropStubBesideSyndicated(set, 'nydailynews', stub), true);
});
test('other outlets and no exclusion keep the stub', () => {
  const set = new Set();
  assert.equal(m.dropStubBesideSyndicated(set, 'nydailynews', stub), false);
  m.noteSyndicatedExclusion(set, 'nydailynews', real);
  assert.equal(m.dropStubBesideSyndicated(set, 'variety', stub), false);
});
test('an excluded stub or unknown file does not trigger a drop', () => {
  const set = new Set();
  m.noteSyndicatedExclusion(set, 'nydailynews', { ...real, contentTier: 'excerpt' });
  m.noteSyndicatedExclusion(set, 'nydailynews', stub);
  assert.equal(set.size, 0);
});
test('a full-text unknown review is not a stub', () => {
  const set = new Set(['nydailynews']);
  assert.equal(m.dropStubBesideSyndicated(set, 'nydailynews', { ...stub, fullText: 'y'.repeat(3000), isFullReview: true }), false);
});
test('rebuild wires the guard at every syndication exclusion and the unknown dedup', () => {
  const src = fs.readFileSync(new URL('../rebuild-all-reviews.js', import.meta.url), 'utf8');
  assert.ok((src.match(/noteSyndicatedExclusion\(/g) || []).length >= 3);
  assert.ok(/dropStubBesideSyndicated\(/.test(src));
});
