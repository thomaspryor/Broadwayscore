// BRO-8504 class guard: an UNFLAGGED review file whose own url is dated before this run (a sibling run's review,
// with a wrong publishDate that hid it from the date guards) must not hold the outlet+critic slot against the
// same critic's review of THIS run. Before the fix the writer merged into it (blank-fill only) and ingest died
// with "Stale merge".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
const _tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8504-reg-'));
fs.writeFileSync(path.join(_tmp, 'critic-registry.json'), JSON.stringify({ critics: [] }));
process.env.BSC_CRITIC_REGISTRY_PATH = path.join(_tmp, 'critic-registry.json');
const { createOrMergeReviewFile } = require('../../scripts/lib/review-file-writer.js');
const { priorRunSlotSupersededBy, embeddedUrlDateMs } = require('../../scripts/lib/review-slot-guards.js');

const SHOW = { id: 'penguins-test-2026', title: 'Classic Penguins', venue: 'The Other Palace', previewsStartDate: '2026-10-20', openingDate: '2026-10-26' };
process.on('exit', useShowsFixture([SHOW]));
const OLD = 'https://www.broadwayworld.com/westend/article/Review-CLASSIC-PENGUINS-Arts-Theatre-20251104';
const NEW = 'https://www.broadwayworld.com/westend/article/Review-CLASSIC-PENGUINS-The-Other-Palace-20261026';
const slot = (o = {}) => ({ url: OLD, publishDate: '2026-10-26', fullText: 'x'.repeat(900), ...o });
const inc = { url: NEW, publishDate: '2026-10-26', outletId: 'broadwayworld', criticNamed: true };

test('embedded url dates', () => {
  assert.equal(new Date(embeddedUrlDateMs(OLD)).toISOString().slice(0, 10), '2025-11-04');
  assert.equal(new Date(embeddedUrlDateMs('https://x.com/2025/11/04/a-review')).toISOString().slice(0, 10), '2025-11-04');
  assert.ok(Number.isNaN(embeddedUrlDateMs('https://x.com/reviews/penguins')));
});

test('predicate: only an old-dated unflagged slot against an in-window incoming', () => {
  assert.equal(priorRunSlotSupersededBy(slot(), inc, SHOW), true);
  assert.equal(priorRunSlotSupersededBy(slot({ url: NEW }), inc, SHOW), false, 'same url');
  assert.equal(priorRunSlotSupersededBy(slot({ url: 'https://x.com/reviews/penguins' }), inc, SHOW), false, 'undated slot url keeps merge');
  assert.equal(priorRunSlotSupersededBy(slot({ wrongProduction: true }), inc, SHOW), false, 'flagged slots use flaggedSlotSupersededBy');
  assert.equal(priorRunSlotSupersededBy(slot({ _locked: true }), inc, SHOW), false);
  assert.equal(priorRunSlotSupersededBy(slot({ humanReviewScore: 80 }), inc, SHOW), false);
  assert.equal(priorRunSlotSupersededBy(slot(), { ...inc, url: OLD.replace('20251104', '20251105') }, SHOW), false, 'incoming also old');
});

test('writer retires the sibling-run slot and files the real review clean', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8504b-'));
  try {
    const showDir = path.join(dir, 'king-lear-2004');
    fs.mkdirSync(showDir, { recursive: true });
    fs.writeFileSync(path.join(showDir, 'broadwayworld--franco-milazzo.json'), JSON.stringify({
      showId: 'king-lear-2004', outletId: 'broadwayworld', criticName: 'Franco Milazzo', url: OLD.replace('/westend', ''), publishDate: '2026-10-26',
      fullText: 'The earlier staging opens with a bare table and a single lamp. '.repeat(20), contentTier: 'complete',
    }));
    const res = createOrMergeReviewFile('king-lear-2004', {
      outletId: 'broadwayworld', outlet: 'BroadwayWorld', criticName: 'Franco Milazzo', source: 'submit-review-form',
      url: NEW.replace('/westend', ''), fields: { fullText: 'A second company takes over with louder music and brisker pacing. '.repeat(20), publishDate: '2026-10-26' },
    }, { reviewTextsDir: dir, show: { ...SHOW, id: 'king-lear-2004' } });
    assert.notEqual(res.action, 'skipped', JSON.stringify(res));
    const rec = JSON.parse(fs.readFileSync(path.join(showDir, 'broadwayworld--franco-milazzo.json'), 'utf8'));
    assert.equal(rec.url, NEW.replace('/westend', ''));
    const grave = fs.readdirSync(path.join(dir, '_superseded-misattributed'));
    assert.equal(grave.length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('BRO-8504: a 20010101 placeholder url date is not a date (dirty-dancing-tour, live sweep)', () => {
  assert.ok(Number.isNaN(embeddedUrlDateMs('https://www.broadwayworld.com/minneapolis/article/Review-DIRTY-DANCING-at-Ordway-20010101')));
  assert.equal(priorRunSlotSupersededBy(slot({ url: 'https://www.broadwayworld.com/minneapolis/article/Review-X-20010101' }), inc, SHOW), false);
});

test('BRO-8504: predicate stays off for transfers (priorRuns), manual entries, unnamed critic and numeric ids', () => {
  assert.equal(priorRunSlotSupersededBy(slot(), inc, SHOW), true, 'base case supersedes');
  assert.equal(priorRunSlotSupersededBy(slot(), inc, { ...SHOW, priorRuns: [{ openingDate: '2025-11-01', closingDate: '2025-12-01' }] }), false, 'transfer: the declared earlier run covers the old url date');
  assert.equal(priorRunSlotSupersededBy(slot(), inc, { ...SHOW, priorRuns: [{ openingDate: '2026-02-01', closingDate: null }] }), true, 'a declared run that does not cover the old date (garry-starr Garrick) must not protect it');
  assert.equal(priorRunSlotSupersededBy(slot({ source: 'manual-entry' }), inc, SHOW), false, 'manual entry');
  assert.equal(priorRunSlotSupersededBy(slot(), { ...inc, criticNamed: false, url: 'https://www.broadwayworld.com/westend/article/Review-THE-OTHER-ONE-20261026' }, SHOW), false, 'unnamed critic and url does not name the show');
  assert.equal(priorRunSlotSupersededBy(slot({ url: 'https://www.broadwayworld.com/westend/article/123420251104999' }), inc, SHOW), false, 'numeric id is not a date');
});
