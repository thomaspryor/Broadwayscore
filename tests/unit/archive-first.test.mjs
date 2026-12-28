import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { shouldArchiveFirst, pinLiveFirst, isStageAccountPage, refuseStageAccountPage } = require('../../scripts/lib/archive-first.js');

const stage = 'https://www.thestage.co.uk/reviews/romeo-juliet-review';
const base = { hasCookiesLoaded: true, forceArchiveFirst: false, archiveOrgDisabledForBatch: false,
  archiveFirstExplicitlyDisabled: false, isArchiveFirstSite: true, archiveFirstDefault: true, isOldReview: true };

test('The Stage with cookies goes live first, even for partial_text/paywall routing', () => {
  assert.equal(shouldArchiveFirst({ ...base, url: stage }), false);
  assert.equal(shouldArchiveFirst({ ...base, url: stage, forceArchiveFirst: true }), false);
});

test('The Stage without cookies and other sites keep archive-first', () => {
  assert.equal(shouldArchiveFirst({ ...base, url: stage, hasCookiesLoaded: false }), true);
  assert.equal(shouldArchiveFirst({ ...base, url: 'https://www.telegraph.co.uk/x' }), true);
  assert.equal(shouldArchiveFirst({ ...base, url: 'https://a.com/?u=thestage.co.uk/' }), true);
});

test('unchanged rules: disabled batch, opt-out, forced', () => {
  const url = 'https://a.com/x';
  assert.equal(shouldArchiveFirst({ ...base, url, archiveOrgDisabledForBatch: true }), false);
  assert.equal(shouldArchiveFirst({ ...base, url, archiveOrgDisabledForBatch: true, forceArchiveFirst: true }), true);
  assert.equal(shouldArchiveFirst({ ...base, url, archiveFirstExplicitlyDisabled: true, archiveFirstDefault: false }), false);
});

test('the learned tier order cannot put Wayback ahead of the logged-in browser', () => {
  const learned = require('../../scripts/config/domain-tier-order.json');
  const order = (learned['thestage.co.uk'] || learned.domains?.['thestage.co.uk'] || ['archive-cdx-final', 'playwright']);
  const chain = order.map(id => ({ id }));
  const built = chain.some(t => t.id === 'playwright') ? chain : [...chain, { id: 'playwright' }];
  const out = pinLiveFirst(chain, stage, true, built).map(t => t.id);
  assert.equal(out[0], 'playwright');
  assert.deepEqual([...out].sort(), built.map(t => t.id).sort());
  assert.deepEqual(pinLiveFirst(chain, stage, false), chain);
});

test('a learned skip of playwright is restored for live-first URLs', () => {
  const built = [{ id: 'archive-cdx-final' }, { id: 'playwright' }];
  assert.deepEqual(pinLiveFirst([built[0]], stage, true, built).map(t => t.id), ['playwright', 'archive-cdx-final']);
});

test('The Stage account page is refused; an article page and other sites are not', () => {
  const account = '<link rel="canonical" href="https://www.thestage.co.uk/"><title>A Reader</title>';
  assert.equal(isStageAccountPage(stage, account), true);
  assert.equal(isStageAccountPage(stage, `<link rel="canonical" href="${stage}">`), false);
  assert.equal(isStageAccountPage('https://a.com/x', account), false);
});

test('the tier loop refuses an account page from any tier', () => {
  const account = '<link rel="canonical" href="https://www.thestage.co.uk/">';
  assert.throws(() => refuseStageAccountPage(stage, { html: account, text: 'x' }), /account page/);
  const ok = { html: '<p>review</p>', text: 'x' };
  assert.equal(refuseStageAccountPage(stage, ok), ok);
  const src = require('node:fs').readFileSync(new URL('../../scripts/collect-review-texts.js', import.meta.url), 'utf8');
  assert.match(src, /refuseStageAccountPage\(url, await withTimeout\(tier\.execute\(url\)/);
});
