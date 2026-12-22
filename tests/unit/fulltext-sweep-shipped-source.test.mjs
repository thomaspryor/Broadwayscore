// BRO-8697: the fulltext-mentions-show lifetime sweep kept re-filing its health
// row because it took "this file's URL is live" as "this flagged file is live".
// Each fixture is one real case's flag shape with made-up text.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const check = require('../../scripts/lib/opening-night-checks/fulltext-mentions-show.check.js');
const roundup = require('../../scripts/lib/opening-night-checks/roundup-url-mismatch.check.js');
const { isContaminationEvidence, classifyUnmatchedReview } = require('../../scripts/lib/opening-night-checks/fulltext-mention-triage.js');

const SHOW = { id: 'synthetic-title-2026', title: 'Synthetic Title', category: 'broadway', status: 'open', openingDate: '2026-01-10', previewsStartDate: '2026-01-01' };
const URL_ = 'https://example.com/reviews/an-evening-out';
const body = (s) => `The cast is excellent and the direction is brisk ${s}. `.repeat(60);
const live = (extra) => ({
  showId: SHOW.id, url: URL_, outletId: 'variety', outlet: 'Variety', criticName: 'Real Critic', publishDate: '2026-01-10',
  fullText: `Synthetic Title is a triumph. ${body('throughout')}`, contentTier: 'complete', assignedScore: 80, ...extra,
});
const flagged = (extra) => ({ ...live(), criticName: 'Other Name', fullText: body('elsewhere'), wrongProduction: true, contentTier: 'invalid', ...extra });
const CV_WRONG = { isValid: false, confidence: 'high', wrongProduction: true, verifiedBy: 'llm:x' };

function run(t, files, module = check) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-8697-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, SHOW.id));
  for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(root, SHOW.id, name), JSON.stringify(data));
  return module.run(SHOW, { reviewTextsRoot: root, reviewsDoc: { [SHOW.id]: [{ url: URL_, outletId: 'variety', criticName: 'Real Critic' }] } });
}
const evidence = (res) => ((res.details && res.details.violations) || []).filter(isContaminationEvidence).map((v) => v.filename);

test('BRO-7452 (lowcountry): a date-guarded copy next to the live review is not contamination', (t) => {
  const res = run(t, {
    'variety--real-critic.json': live(),
    'variety--unknown.json': flagged({ criticName: 'Unknown', wrongProductionNote: 'Date guard: review 2026-10-13 is 450d after close' }),
  });
  assert.equal(res.ok, true, res.message);
});

test('a wrong-show copy, and an override on the live copy, are read the same way', (t) => {
  assert.equal(run(t, {
    'variety--real-critic.json': live({ wrongProduction: true, wrongProductionOverride: true }),
    'variety--other-name.json': flagged({ wrongProduction: undefined, wrongShow: true, duplicateOf: 'variety--real-critic.json' }),
  }).ok, true);
});

test('BRO-9132 (wonderful-town): a manually cleared flag is not evidence, an uncleared one is', (t) => {
  const file = (extra) => ({ 'variety--real-critic.json': flagged({ criticName: 'Real Critic', contentVerification: CV_WRONG, ...extra }) });
  assert.deepEqual(evidence(run(t, file({}))), ['variety--real-critic.json']);
  assert.deepEqual(evidence(run(t, file({ wrongProductionManualClear: true }))), []);
  assert.deepEqual(evidence(run(t, file({ wrongProductionOverride: true }))), []);
  assert.deepEqual(evidence(run(t, file({ humanReviewedWrongProduction: false }))), []);
  // The hit itself stays in the backlog: the clear only removes the evidence.
  assert.equal(run(t, file({ wrongProductionManualClear: true })).details.violations.length, 1);
});

test('BRO-8676 (my-fair-lady): the flagged article live through an unflagged copy still alarms', (t) => {
  const files = (copy) => ({
    'variety--other-name.json': flagged({ contentVerification: CV_WRONG }),
    'variety--unknown.json': live({ criticName: 'Unknown', fullText: body('elsewhere'), ...copy }),
  });
  assert.deepEqual(evidence(run(t, files({}))), ['variety--other-name.json']);
  // The live copy's own verdict or clear settles it.
  const ownOk = { isValid: true, confidence: 'high', wrongProduction: false };
  assert.deepEqual(evidence(run(t, files({ contentVerification: ownOk }))), []);
  assert.deepEqual(evidence(run(t, files({ wrongProductionManualClear: true }))), []);
});

test('a flagged file whose only same-URL sibling is excluded too still alarms', (t) => {
  const res = run(t, {
    'variety--other-name.json': flagged(),
    'variety--real-critic.json': live({ isRoundupArticle: true }),
  });
  assert.ok(evidence(res).includes('variety--other-name.json'));
});

test('an unnamed sibling holding a different article does not own the live row; the named winner does', (t) => {
  // A real different article: textsConfirmedDifferent needs 60+ distinct words.
  const words = (seed) => Array.from({ length: 200 }, (_, i) => `${seed}${i}`).join(' ');
  const files = (critic) => ({
    'variety--other-name.json': flagged({ fullText: words('alpha') }),
    'variety--sibling.json': live({ criticName: critic, fullText: `Synthetic Title ${words('beta')}` }),
  });
  assert.deepEqual(evidence(run(t, files('Unknown'))), ['variety--other-name.json']);
  assert.deepEqual(evidence(run(t, files('Somebody Else'))), ['variety--other-name.json']);
  assert.equal(run(t, files('Real Critic')).ok, true);
  assert.equal(run(t, files('Real Critik')).ok, true); // typo of the live byline
});

test('copies excluded as roundup, invalid tier, placeholder or non-review are not shipped, and never own the row', (t) => {
  for (const extra of [{ isRoundupArticle: true }, { contentTier: 'invalid' }, { isPreviewPlaceholder: true }, { isNonReview: true }]) {
    const label = JSON.stringify(extra);
    const copy = live({ criticName: 'Other Name', fullText: body('elsewhere'), ...extra });
    assert.equal(run(t, { 'variety--real-critic.json': live(), 'variety--other-name.json': copy }).ok, true, label);
    const asOwner = run(t, { 'variety--real-critic.json': live(extra), 'variety--other-name.json': flagged() });
    assert.deepEqual(evidence(asOwner), ['variety--other-name.json'], label);
  }
});

test('auto-cleared and vetoed flags are not evidence; a masked flag still is', () => {
  const at = { show: SHOW, filePath: '/nowhere/variety--real-critic.json' };
  const base = { ...live(), fullText: body('throughout'), wrongProduction: true };
  const bucket = (extra) => classifyUnmatchedReview({ ...base, ...extra }, 500, at).bucket;
  assert.equal(bucket({}), 'wrong-production');
  assert.equal(bucket({ wrongProductionAutoCleared: 'rebuild: in window', wrongProductionAutoClearedAt: new Date().toISOString() }), 'unresolved');
  assert.equal(bucket({ wrongProductionAutoCleared: 'rebuild: in window', wrongProductionAutoClearedAt: '2020-01-01' }), 'wrong-production');
  // In-window veto: classifier flag, URL names the show, current verdict no longer agrees.
  const vetoed = { url: 'https://example.com/reviews/synthetic-title-review', wrongProductionReason: 'CV-promoted: other run', contentVerification: { wrongProduction: false, confidence: 'high' } };
  assert.equal(bucket(vetoed), 'unresolved');
  assert.equal(bucket({ ...vetoed, publishDate: '2019-01-10' }), 'wrong-production');
  assert.equal(bucket({ isPreviewPlaceholder: true }), 'wrong-production');
});

test('wrongShow clears are honored without masking a standing wrongProduction', () => {
  const bucket = (r) => classifyUnmatchedReview({ contentTier: 'excerpt', ...r }, 500);
  assert.equal(bucket({ wrongShow: true }).bucket, 'wrong-production');
  assert.equal(bucket({ wrongShow: true, wrongShowManualClear: true }).bucket, 'excerpt');
  assert.deepEqual(bucket({ wrongShow: true, wrongShowOverride: true, wrongProduction: true }).evidence, ['wrongProduction=true']);
});

test('roundup-url-mismatch: a flagged copy is not reported as SHIPPED, the live file is', (t) => {
  const other = 'https://www.broadwayworld.com/article/Review-Roundup-ANOTHER-PLAY-Opens-20260110';
  const only = run(t, { 'variety--real-critic.json': live(), 'variety--unknown.json': flagged({ bwwRoundupUrl: other }) }, roundup);
  assert.equal(only.severity, 'warning');
  const real = run(t, { 'variety--real-critic.json': live({ bwwRoundupUrl: other }) }, roundup);
  assert.equal(real.severity, 'error');
});
