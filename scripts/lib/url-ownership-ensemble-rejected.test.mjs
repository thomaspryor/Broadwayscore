// BRO-7756: an owner copy the scoring ensemble rejected as wrong show / wrong
// production (rejectionReason, hard flag NOT applied, e.g. 'ob-exempt') is
// excluded by the rebuild, so it must not block the URL under the correct
// show. Real case: the NYSR review of the PAC NYC "A Christmas Carol" filed
// under the Players Theatre musical refused under
// a-christmas-carol-off-broadway-2026 as cross-show-url-owned.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// Hermetic: no live core data (live-data-lane). Fixture shows.json + empty retired list.
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([]));
const _retiredDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro7756-retired-'));
fs.writeFileSync(path.join(_retiredDir, 'retired-show-ids.json'), '[]');
process.env.RETIRED_IDS_PATH = path.join(_retiredDir, 'retired-show-ids.json');
process.on('exit', () => fs.rmSync(_retiredDir, { recursive: true, force: true }));
const {
  _isBlockingOwnerCopy, _isLiveSameShowCopy, findCrossShowOwners, shouldBlockCrossShowCreate,
  _resetUrlOwnershipIndex, _setShowsForTest, recordUrlOwner, buildUrlOwnershipIndex,
} = require('./url-ownership.js');

const URL_ = 'https://nystagereview.com/2026/12/03/a-christmas-carol-not-entirely-faithful-but-festive-entertainment-for-family-audiences/';
const MUSICAL = {
  id: 'carol-musical-ob', title: 'A Christmas Carol the Musical', venue: 'The Players Theatre',
  category: 'off-broadway', market: 'broadway', status: 'open',
  openingDate: '2026-11-29', previewsStartDate: '2026-11-29', closingDate: '2026-12-30',
};
const PAC = {
  id: 'carol-pac-ob', title: 'A Christmas Carol', venue: 'Perelman Performing Arts Center (PAC NYC)',
  category: 'off-broadway', market: 'broadway', status: 'open',
  openingDate: '2026-11-20', previewsStartDate: '2026-11-20', closingDate: '2027-01-03',
};

// Field shape of the real file (text replaced with filler, no review copy).
const base = () => ({
  showId: MUSICAL.id, outletId: 'nysr', outlet: 'New York Stage Review', criticName: 'Michael Sommers',
  url: URL_, publishDate: '2026-12-03', contentTier: 'complete', isFullReview: true,
  textWordCount: 705, fullText: 'word '.repeat(705), originalScore: '4/5 stars',
});
const rejected = () => ({
  ...base(), rejectionReason: 'wrong_production', rejectedBy: 'ensemble-scoreability-check',
  rejectionAgreeCount: 2, rejectionFlagNotApplied: 'ob-exempt', rejectedAt: '2026-12-04T04:10:32.239Z',
  rejectionReasoning: 'claude: The review is for A Christmas Carol at PAC NYC, not at The Players Theatre.',
});

beforeEach(() => { _resetUrlOwnershipIndex(); _setShowsForTest([MUSICAL, PAC]); });

const fp = (show) => `/nonexistent/${show}/nysr--michael-sommers.json`;

test('ensemble-rejected + canonically excluded copy does not block', () => {
  assert.equal(_isBlockingOwnerCopy(rejected(), MUSICAL.id, fp(MUSICAL.id)), false);
});

test('the same copy without the rejection still blocks (live owner)', () => {
  assert.equal(_isBlockingOwnerCopy(base(), MUSICAL.id, fp(MUSICAL.id)), true);
});

test('fails closed: no showId/path, or unknown show, keeps it blocking', () => {
  assert.equal(_isBlockingOwnerCopy(rejected()), true);
  assert.equal(_isBlockingOwnerCopy(rejected(), 'no-such-show', fp('no-such-show')), true);
});

test('non-production rejection reasons are untouched (still blocking)', () => {
  assert.equal(_isBlockingOwnerCopy({ ...rejected(), rejectionReason: 'not_a_review' }, MUSICAL.id, fp(MUSICAL.id)), true);
});

test('same-show liveness: an excluded rejected copy is not live (delete paths stay safe)', () => {
  assert.equal(_isLiveSameShowCopy(rejected(), MUSICAL.id, fp(MUSICAL.id)), false);
  assert.equal(_isLiveSameShowCopy(base(), MUSICAL.id, fp(MUSICAL.id)), true);
});

test('end to end: index over a real folder lets the correct show create', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro7756-'));
  try {
    fs.mkdirSync(path.join(dir, MUSICAL.id));
    fs.writeFileSync(path.join(dir, MUSICAL.id, 'nysr--michael-sommers.json'), JSON.stringify(rejected()));
    const owners = findCrossShowOwners(URL_, PAC.id, dir);
    assert.equal(owners.length, 1);
    assert.equal(shouldBlockCrossShowCreate(owners, null, PAC.id).block, false);

    _resetUrlOwnershipIndex(); _setShowsForTest([MUSICAL, PAC]);
    fs.writeFileSync(path.join(dir, MUSICAL.id, 'nysr--michael-sommers.json'), JSON.stringify(base()));
    assert.equal(shouldBlockCrossShowCreate(findCrossShowOwners(URL_, PAC.id, dir), null, PAC.id).block, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a wrong_show ensemble rejection that the rebuild excludes does not block either', () => {
  const ws = { ...rejected(), rejectionReason: 'wrong_show' };
  assert.equal(_isBlockingOwnerCopy(ws, MUSICAL.id, fp(MUSICAL.id)), false);
});

test('recordUrlOwner indexes a rejected+excluded create as non-blocking', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro7756-'));
  try {
    fs.mkdirSync(path.join(dir, MUSICAL.id));
    buildUrlOwnershipIndex(dir); // empty index for this dir
    recordUrlOwner(URL_, MUSICAL.id, 'nysr--michael-sommers.json', dir, rejected());
    const owners = findCrossShowOwners(URL_, PAC.id, dir);
    assert.equal(owners.length, 1);
    assert.equal(owners[0].blocking, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('excluded for another reason while a person overrode the rejection: keeps the URL', () => {
  // rejection waived (wrongProductionOverride) but the copy is a syndication duplicate
  const d = { ...rejected(), wrongProductionOverride: true, duplicateTextOf: undefined, isSyndicatedDuplicate: true };
  assert.equal(_isBlockingOwnerCopy(d, MUSICAL.id, fp(MUSICAL.id)), true);
});
