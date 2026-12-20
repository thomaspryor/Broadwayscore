import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { applyReviewFieldEdit } = require('../../scripts/lib/review-field-edit');
const { hasApprovedFlag } = require('../../scripts/lib/approved-fix-flag');
const { newFindings } = require('../../scripts/lib/city-hub-weekly');
const read = (file) => JSON.parse(fs.readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8'));
const birds = 'a-christmas-for-the-birds-regional-2026';
const globeFile = `${birds}/boston-globe--joanne-chang.json`;
const frozenFile = 'frozen-regional-2026/rachelsreviewstheatre--unknown.json';
const getawayFile = 'the-getaway-driver-central-regional-2026/boston-globe--joanne-chang.json';
const soundFile = 'the-sound-of-music-tour-2025/boston-globe--joanne-chang.json';
const stageId = `${birds}|https://stageandcinema.com/2026/12/01/a-christmas-for-the-birds-gold-dust-orphans-review|gregory bernard`;

test('BRO-9441: source corrections are scoped and retain the production exclusion binding', () => {
  const plan = read('data/pending-fixes/bro-9441.json');
  const records = {
    [globeFile]: { criticName: 'Joanne Chang', url: 'https://www.bostonglobe.com/2026/11/30/arts/gold-dust-orphans-christmas-for-the-birds/' },
    [frozenFile]: { criticName: 'Unknown', url: 'https://rachelsreviewstheatre.com/2026/11/30/heritage-proves-you-can-do-frozen-small-review/' },
    [getawayFile]: { criticName: 'Joanne Chang', url: 'https://www.bostonglobe.com/2026/11/03/arts/the-getaway-driver-central-square-theater/' },
    [soundFile]: { criticName: 'Joanne Chang', url: 'https://www.bostonglobe.com/2026/01/08/arts/sound-of-music-broadway-in-boston/' },
  };
  assert.deepEqual(plan.plan.actions.map(({ type, file, field }) => [type, file, field]), [
    ['review-field-edit', globeFile, 'criticName'],
    ['review-field-edit', frozenFile, 'wrongProduction'],
    ['review-field-edit', frozenFile, 'wrongProductionReason'],
    ['review-field-edit', getawayFile, 'criticName'],
    ['review-field-edit', soundFile, 'criticName'],
  ], 'only confirmed records and byline cousins change; Stage and Cinema stays untouched');
  for (const action of plan.plan.actions) {
    const result = applyReviewFieldEdit(records[action.file], action, { fixId: 'bro-9441', at: '2026-12-20T00:00:00Z' });
    assert.equal(result.ok, true, result.reason);
    records[action.file] = result.record;
  }
  assert.equal(records[globeFile].criticName, 'Chris Vognar');
  assert.equal(records[getawayFile].criticName, 'Don Aucoin');
  assert.equal(records[soundFile].criticName, 'Don Aucoin');
  assert.equal(records[frozenFile].wrongProduction, true);
  assert.match(records[frozenFile].wrongProductionReason, /Heritage Theatre.*Utah.*Company Theatre.*Norwell/);
  assert.equal(hasApprovedFlag(records[frozenFile], 'wrongProduction'), true);
  assert.equal(hasApprovedFlag({ ...records[frozenFile], url: 'https://example.org/different-review' }, 'wrongProduction'), false);
});

test('BRO-9441: exact production false positive is settled without hiding other checks', () => {
  const triage = read('data/audit/city-hub-dual/boston-ma/triage.json');
  const finding = (code) => ({ kind: 'review', id: stageId, code, key: `review:${stageId}:${code}` });
  const production = finding('wrong-production');
  assert.equal(triage.items[production.key]?.verdict, 'false-positive');
  assert.deepEqual(newFindings([production, finding('byline')], [], triage), [finding('byline')]);
});
