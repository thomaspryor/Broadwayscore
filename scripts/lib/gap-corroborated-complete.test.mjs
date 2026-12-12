// BRO-8691: stored review texts that independent copies keep matching are closed as complete.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const CC = require('./gap-corroborated-complete.js');
const GA = require('./gap-acceptance.js');
const { classifyContentTier } = require('./content-quality.js');

const URL = 'https://example-theatre-blog.com/2025/10/hamlet-review';
const SENT = 'The production finds a quiet intensity in the second act where the lead actor holds the stage with remarkable control and the design team frames each scene with care';
const BODY = Array.from({ length: 12 }, (_, i) => `${SENT} in passage number ${i + 1}.`).join(' ');
const review = (over = {}) => ({ outletId: 'example-blog', url: URL, fullText: BODY, contentTier: 'truncated', ...over });
const row = (strategy, reason, over = {}) => ({
  ts: '2026-12-01T06:00:00Z', reviewKey: 'hamlet-2025/example-blog--a-critic.json', strategy, outcome: 'rejected', reason,
  url: URL, bytesBefore: BODY.length, detail: { via: strategy.toLowerCase() },
  // gap-acceptance step 9's refusal text: the copy is the stored prose plus chrome
  ...(reason === 'not_materially_longer' ? { error: 'no material new prose (40 chars of new prose, need 300); the gain is page chrome' } : {}),
  ...over,
});
const withCoverage = (strategy, reason, coverage, text = BODY) => row(strategy, reason, { detail: { via: 'x', storedHash: CC.storedHash(text), storedCoverage: coverage, fetchedTeaser: false } });

test('two independent identity-checked copies close the gap', () => {
  const p = CC.corroboratedComplete([row('REFETCH_FREE', 'not_materially_longer'), row('ARCHIVE', 'not_materially_longer')], { review: review(), gapClass: 'TRUNCATED_OTHER' });
  assert.equal(p.ok, true);
  assert.equal(p.reason, '2_independent_copies');
  assert.deepEqual(p.sources.map((s) => s.strategy), ['REFETCH_FREE', 'ARCHIVE']);
});

test('two rows of the same route are one source, not two', () => {
  const stored = `${BODY} And then the`; // no ending punctuation: one copy is not enough
  const r = review({ fullText: stored });
  const rows = [row('REFETCH_FREE', 'not_materially_longer', { bytesBefore: stored.length }), row('REFETCH_FREE', 'not_materially_longer', { bytesBefore: stored.length })];
  const p = CC.corroboratedComplete(rows, { review: r, gapClass: 'TRUNCATED_OTHER' });
  assert.equal(p.ok, false);
  assert.equal(p.sources.length, 1);
});

test('a bare legacy not_longer (refused before identity checks) proves nothing', () => {
  const p = CC.corroboratedComplete([row('REFETCH_FREE', 'not_longer'), row('PAID_FETCH', 'not_longer')], { review: review(), gapClass: 'TRUNCATED_OTHER' });
  assert.equal(p.ok, false);
  assert.equal(p.reason, 'no_corroborating_copy');
});

test('a legacy not_materially_longer for a small length gain (no overlap check) proves nothing', () => {
  const small = (s) => row(s, 'not_materially_longer', { error: 'not materially longer than existing (+12 chars, need 100 or a better tier)' });
  assert.equal(CC.corroboratedComplete([small('REFETCH_FREE'), small('ARCHIVE')], { review: review(), gapClass: 'TRUNCATED_OTHER' }).ok, false);
});

test('the latest subscriber read saying wrong page vetoes older matching copies', () => {
  const rows = [row('REFETCH_FREE', 'not_materially_longer'), row('ARCHIVE', 'not_materially_longer'),
    row('BROWSER_SESSION', 'show_not_mentioned', { ts: '2026-12-02T06:00:00Z' })];
  const p = CC.corroboratedComplete(rows, { review: review(), gapClass: 'TRUNCATED_OTHER' });
  assert.equal(p.ok, false);
  assert.equal(p.reason, 'subscriber_read_wrong_page');
});

test('not_longer with body-match coverage counts; low coverage does not', () => {
  const good = CC.corroboratedComplete([withCoverage('REFETCH_FREE', 'not_longer', 0.97), withCoverage('PAID_FETCH', 'not_longer', 0.93)], { review: review(), gapClass: 'SHORT_UNVERIFIED' });
  assert.equal(good.ok, true);
  const bad = CC.corroboratedComplete([withCoverage('REFETCH_FREE', 'not_longer', 0.4), withCoverage('PAID_FETCH', 'not_longer', 0.2)], { review: review(), gapClass: 'SHORT_UNVERIFIED' });
  assert.equal(bad.ok, false);
});

test('one copy is enough only with measured coverage and no truncation marker on the stored text', () => {
  assert.equal(CC.corroboratedComplete([withCoverage('ARCHIVE', 'not_longer', 0.98)], { review: review(), gapClass: 'TRUNCATED_OTHER' }).ok, true);
  const legacy = CC.corroboratedComplete([row('ARCHIVE', 'not_materially_longer')], { review: review(), gapClass: 'TRUNCATED_OTHER' });
  assert.equal(legacy.ok, false);
  assert.equal(legacy.reason, 'one_unmeasured_copy');
  const cut = `${BODY} The second half`;
  const p = CC.corroboratedComplete([withCoverage('ARCHIVE', 'not_longer', 0.98, cut)], { review: review({ fullText: cut }), gapClass: 'TRUNCATED_OTHER' });
  assert.equal(p.ok, false);
});

test('a copy taken before the stored text changed does not vouch for the new text', () => {
  const changed = `${BODY} Added later.`;
  const p = CC.corroboratedComplete([withCoverage('REFETCH_FREE', 'not_longer', 1, BODY), withCoverage('ARCHIVE', 'not_longer', 1, BODY)], { review: review({ fullText: changed }), gapClass: 'TRUNCATED_OTHER' });
  assert.equal(p.ok, false);
  const legacy = CC.corroboratedComplete([row('REFETCH_FREE', 'not_materially_longer'), row('ARCHIVE', 'not_materially_longer')], { review: review({ fullText: changed }), gapClass: 'TRUNCATED_OTHER' });
  assert.equal(legacy.ok, false);
});

test('a copy from another url (syndication, URL_FIND) never counts', () => {
  const other = 'https://syndicator.example.com/hamlet';
  const p = CC.corroboratedComplete([
    row('URL_FIND', 'not_materially_longer', { url: other }), row('REFETCH_FREE', 'not_materially_longer', { url: other }), row('ARCHIVE', 'not_materially_longer', { url: other }),
  ], { review: review(), gapClass: 'TRUNCATED_OTHER' });
  assert.equal(p.ok, false);
});

test('a copy that is itself a teaser never counts', () => {
  const t = (s) => row(s, 'not_longer', { detail: { storedHash: CC.storedHash(BODY), storedCoverage: 1, fetchedTeaser: true } });
  assert.equal(CC.corroboratedComplete([t('REFETCH_FREE'), t('ARCHIVE')], { review: review(), gapClass: 'TRUNCATED_OTHER' }).ok, false);
});

test('paywall/blocked classes and teaser stored texts are never closed', () => {
  const rows = [row('REFETCH_FREE', 'not_materially_longer'), row('ARCHIVE', 'not_materially_longer')];
  for (const gapClass of ['PAYWALL_TRUNCATED', 'PAYWALL_PAGE', 'BLOCKED', 'URL_WRONG_PAGE', 'GARBAGE_PAGE']) {
    assert.equal(CC.corroboratedComplete(rows, { review: review(), gapClass }).ok, false, gapClass);
  }
  // hand probe 2026-12-02: american-son-2018/nyt-theater--jonathan-mandell ends "Full review on DC Theatre Scene"
  // and therese-raquin-2015 / the-visit-2015 end "Full review in DC Theatre Scene" (post-migration sweep).
  for (const tail of [' Full review on DC Theatre Scene', ' Full review in DC Theatre Scene', ' Read the full review in Variety', ' Subscribe now to continue reading.', ' Read more...']) {
    const t = `${BODY}${tail}`;
    const p = CC.corroboratedComplete(rows.map((r) => ({ ...r, bytesBefore: t.length })), { review: review({ fullText: t }), gapClass: 'TRUNCATED_OTHER' });
    assert.equal(p.ok, false, tail);
    assert.match(p.reason, /^stored_teaser_marker/, tail);
  }
});

test('a person-owned record is left alone', () => {
  const rows = [row('REFETCH_FREE', 'not_materially_longer'), row('ARCHIVE', 'not_materially_longer')];
  assert.equal(CC.corroboratedComplete(rows, { review: review({ manualContentTier: 'truncated' }), gapClass: 'TRUNCATED_OTHER' }).ok, false);
});

test('the patch is a hash-bound breadcrumb, never a person\'s pin; the tier classifier honours it while the text is unchanged', () => {
  const cut = `${BODY} And the second act`; // classifies truncated on its own (no ending punctuation)
  const r = review({ fullText: cut });
  assert.notEqual(classifyContentTier(r).contentTier, 'complete');
  const rows = [row('REFETCH_FREE', 'not_materially_longer', { bytesBefore: cut.length }), row('ARCHIVE', 'not_materially_longer', { bytesBefore: cut.length })];
  const p = CC.corroboratedComplete(rows, { review: r, gapClass: 'TRUNCATED_OTHER' });
  assert.equal(p.ok, true);
  const patch = CC.corroboratedCompletePatch(r, p, { nowIso: '2026-12-02T00:00:00Z' });
  assert.deepEqual(Object.keys(patch), ['corroboratedComplete']); // never manualContentTier; the classifier sets the tier
  const closed = { ...r, ...patch };
  assert.equal(classifyContentTier(closed).contentTier, 'complete');
  assert.match(classifyContentTier(closed).tierReason, /^Corroborated complete/);
  // revocable: new text, a wrong-show flag or a severe paywall signal reclassify normally
  assert.notEqual(classifyContentTier({ ...closed, fullText: `${cut} more words` }).contentTier, 'complete');
  assert.equal(classifyContentTier({ ...closed, wrongShow: true }).contentTier, 'invalid');
  const walled = `Subscribe to continue reading. ${cut}`;
  assert.notEqual(classifyContentTier({ ...closed, fullText: walled, corroboratedComplete: { ...patch.corroboratedComplete, storedHash: CC.storedHash(walled) } }).contentTier, 'complete');
});

test('one text fingerprint: the closer, the classifier and the subscriber proof hash alike', () => {
  const { sha16 } = require('./text-hash.js');
  assert.equal(CC.storedHash('a  b\n c'), sha16('a b c'));
});

test('the patch breadcrumb records its evidence', () => {
  const r = review();
  const p = CC.corroboratedComplete([row('REFETCH_FREE', 'not_materially_longer'), row('ARCHIVE', 'not_materially_longer')], { review: r, gapClass: 'TRUNCATED_OTHER' });
  const patch = CC.corroboratedCompletePatch(r, p, { nowIso: '2026-12-02T00:00:00Z' });
  assert.equal(patch.corroboratedComplete.storedHash, CC.storedHash(BODY));
  assert.deepEqual(patch.corroboratedComplete.sources.map((s) => s.strategy), ['REFETCH_FREE', 'ARCHIVE']);
  assert.equal(patch.corroboratedComplete.at, '2026-12-02T00:00:00Z');
});

test('the breadcrumb is a protected field (a rebase restore keeps it)', () => {
  const fs = require('fs');
  for (const f of ['./review-write-guard.js', './restore-protected-fields.js']) {
    assert.match(fs.readFileSync(new globalThis.URL(f, import.meta.url), 'utf8'), /'corroboratedComplete',/, f);
  }
});

test('PAID_FETCH is redundant once a free copy of the same url came back not longer', () => {
  assert.equal(CC.paidFetchRedundant([row('REFETCH_FREE', 'not_longer')], { review: review(), gapClass: 'TRUNCATED_OTHER' }), true);
  assert.equal(CC.paidFetchRedundant([row('ARCHIVE', 'not_materially_longer')], { review: review(), gapClass: 'SHORT_UNVERIFIED' }), true);
  assert.equal(CC.paidFetchRedundant([row('REFETCH_FREE', 'fetch_error')], { review: review(), gapClass: 'TRUNCATED_OTHER' }), false);
  assert.equal(CC.paidFetchRedundant([row('REFETCH_FREE', 'not_longer')], { review: review(), gapClass: 'PAYWALL_TRUNCATED' }), false);
  assert.equal(CC.paidFetchRedundant([row('REFETCH_FREE', 'not_longer', { url: 'https://other.example.com/x' })], { review: review(), gapClass: 'TRUNCATED_OTHER' }), false);
});

test('the acceptance gate records body-match evidence on a not-longer refusal', () => {
  const existing = { ...review(), criticName: 'A Critic', showId: 'hamlet-2025' };
  const same = GA.acceptRecoveredText(existing, { rawText: BODY, url: URL }, { showId: 'hamlet-2025' });
  assert.equal(same.code, 'not_longer');
  assert.equal(same.storedCoverage, 1);
  assert.equal(same.fetchedTeaser, false);
  assert.equal(same.storedHash, CC.storedHash(BODY)); // the text this decision judged
  const other = Array.from({ length: 6 }, (_, i) => `An unrelated page about gardening tips and seasonal planting advice for tomatoes, entry ${i}.`).join(' ');
  const diff = GA.acceptRecoveredText(existing, { rawText: other, url: URL }, { showId: 'hamlet-2025' });
  assert.equal(diff.code, 'not_longer');
  assert.ok(diff.storedCoverage < 0.1, `coverage ${diff.storedCoverage}`);
});

test('a breadcrumb the current rule no longer supports is revoked; a sound one holds', () => {
  const body = 'Nobody applauds the star when she first appears on stage in this staging. '.repeat(6).trim();
  const mk = (text) => ({ fullText: text, outletId: 'x', corroboratedComplete: { storedHash: CC.storedHash(text) } });
  assert.equal(CC.breadcrumbToRevoke(mk(body)).revoke, false);
  const teaser = mk(`${body} Full review in DC Theatre Scene`);
  assert.equal(CC.breadcrumbToRevoke(teaser).revoke, true);
  // a stale hash is the classifier's job, not a revoke
  assert.equal(CC.breadcrumbToRevoke({ ...teaser, fullText: `${teaser.fullText} more` }).revoke, false);
});

test('a withdrawn verdict or pin is an intentional clear; a later re-close is not', () => {
  const { isIntentionalClear } = require('./review-write-guard.js');
  const local = { fullText: 'x', corroboratedCompleteClearReason: { at: '2026-12-02T21:00:00.000Z', reason: 'stored_teaser_marker', pinCleared: true } };
  // a stamp that removed no pin never suppresses a person's pin, nor does a missing committed copy
  assert.equal(isIntentionalClear('manualContentTier', { ...local, corroboratedCompleteClearReason: { ...local.corroboratedCompleteClearReason, pinCleared: false } }, { manualContentTier: 'complete' }), false);
  assert.equal(isIntentionalClear('manualContentTier', local, undefined), false);
  assert.equal(isIntentionalClear('corroboratedComplete', local, { corroboratedComplete: { storedHash: 'h' } }), false, 'an undated breadcrumb is restored');
  const older = { corroboratedComplete: { at: '2026-12-02T20:33:23.037Z' }, manualContentTier: 'complete' };
  assert.equal(isIntentionalClear('corroboratedComplete', local, older), true);
  assert.equal(isIntentionalClear('manualContentTier', local, older), true);
  assert.equal(isIntentionalClear('corroboratedComplete', local, { corroboratedComplete: { at: '2026-12-03T03:00:00.000Z' } }), false);
  assert.equal(isIntentionalClear('corroboratedComplete', { fullText: 'x' }, older), false);
  assert.equal(isIntentionalClear('manualContentTier', { fullText: 'x' }, older), false);
});

test('restore-protected-fields keeps a withdrawn verdict withdrawn', () => {
  const { reconcileProtectedFields } = require('./restore-protected-fields.js');
  const local = { fullText: 'x', contentTier: 'truncated', corroboratedCompleteClearReason: { at: '2026-12-02T21:00:00.000Z', reason: 'r', pinCleared: true } };
  const remote = { fullText: 'x', contentTier: 'complete', manualContentTier: 'complete', corroboratedComplete: { at: '2026-12-02T20:33:23.037Z', storedHash: 'h' } };
  reconcileProtectedFields(local, remote, remote);
  assert.equal(local.manualContentTier, undefined);
  assert.equal(local.corroboratedComplete, undefined);
  const bare = { fullText: 'x' };
  reconcileProtectedFields(bare, remote, remote);
  assert.equal(bare.manualContentTier, 'complete', 'without the stamp a lost pin is still restored');
});
