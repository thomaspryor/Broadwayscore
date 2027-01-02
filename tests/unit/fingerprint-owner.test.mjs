import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { pickFingerprintOwners, duplicateTextTarget } = require('../../scripts/lib/fingerprint-owner.js');

// BRO-4188: 1776-2022 deadline--greg-evans.json (same-url loser, duplicateOf
// pete-hammond) sorts before deadline--pete-hammond.json (canonical).
test('same-url loser sorting first never owns the fingerprint', () => {
  const owners = pickFingerprintOwners([
    { file: 'deadline--greg-evans.json', fingerprint: 'F', duplicateOf: 'deadline--pete-hammond.json' },
    { file: 'deadline--pete-hammond.json', fingerprint: 'F' },
  ]);
  assert.equal(owners.get('F'), 'deadline--pete-hammond.json');
});

test('a canonical carrying last week\'s stale pointer still beats its loser', () => {
  const owners = pickFingerprintOwners([
    { file: 'a.json', fingerprint: 'F', duplicateOf: 'b.json' },
    { file: 'b.json', fingerprint: 'F', duplicateTextOf: 'a.json' },
  ]);
  assert.equal(owners.get('F'), 'b.json');
});

test('plain duplicates keep readdir order (first file owns)', () => {
  const owners = pickFingerprintOwners([
    { file: 'a.json', fingerprint: 'F' },
    { file: 'b.json', fingerprint: 'F' },
    { file: 'c.json', fingerprint: 'G' },
  ]);
  assert.equal(owners.get('F'), 'a.json');
  assert.equal(owners.get('G'), 'c.json');
});

test('duplicateTextTarget refuses self and duplicateOf cycles', () => {
  assert.equal(duplicateTextTarget('a.json', 'a.json', {}), null);
  assert.equal(duplicateTextTarget('a.json', undefined, undefined), null);
  assert.equal(duplicateTextTarget('a.json', 'b.json', { duplicateOf: 'a.json' }), null);
  // BRO-8206: the owner's own duplicateTextOf is cleared in the same 1C run,
  // so its pre-run value must not block the correct pointer.
  assert.equal(duplicateTextTarget('a.json', 'b.json', { duplicateTextOf: 'a.json' }), 'b.json');
  assert.equal(duplicateTextTarget('a.json', 'b.json', {}), 'b.json');
});

// BRO-8206: a forum repost must never own text that a real outlet page also carries.
const FORUM = 'https://www.talkinbroadway.com/allthatchat_new/d.php?id=2654250';
const REAL = 'https://theaterpizzazz.com/falls-for-jodie-a-stalker-in-love-and-pain/';

test('real outlet page owns text over a forum repost that sorts first', () => {
  const owners = pickFingerprintOwners([
    { file: 'talkinbroadway--alix-cohen.json', fingerprint: 'fp', url: FORUM },
    { file: 'theater-pizzazz--alix-cohen.json', fingerprint: 'fp', url: REAL },
  ]);
  assert.equal(owners.get('fp'), 'theater-pizzazz--alix-cohen.json');
});

test('a stale duplicateTextOf pointer at the forum file heals', () => {
  const owners = pickFingerprintOwners([
    { file: 'talkinbroadway--alix-cohen.json', fingerprint: 'fp', url: FORUM },
    { file: 'theater-pizzazz--alix-cohen.json', fingerprint: 'fp', url: REAL, duplicateTextOf: 'talkinbroadway--alix-cohen.json' },
  ]);
  const owner = owners.get('fp');
  assert.equal(owner, 'theater-pizzazz--alix-cohen.json');
  assert.equal(duplicateTextTarget('theater-pizzazz--alix-cohen.json', owner, {}), null);
  assert.equal(duplicateTextTarget('talkinbroadway--alix-cohen.json', owner, {}), 'theater-pizzazz--alix-cohen.json');
});

test('duplicateOf still outranks the forum penalty (BRO-4188 order kept)', () => {
  const owners = pickFingerprintOwners([
    { file: 'a.json', fingerprint: 'fp', url: REAL, duplicateOf: 'x.json' },
    { file: 'b.json', fingerprint: 'fp', url: FORUM },
  ]);
  assert.equal(owners.get('fp'), 'b.json');
});

test('no url keeps readdir order', () => {
  const owners = pickFingerprintOwners([
    { file: 'a.json', fingerprint: 'fp' },
    { file: 'b.json', fingerprint: 'fp' },
  ]);
  assert.equal(owners.get('fp'), 'a.json');
});

test('stale mutual pair heals in ONE pass: forum file points at the owner even though the owner still holds the old pointer', () => {
  const ownerMeta = { duplicateTextOf: 'talkinbroadway--alix-cohen.json' };
  assert.equal(duplicateTextTarget('talkinbroadway--alix-cohen.json', 'theater-pizzazz--alix-cohen.json', ownerMeta), 'theater-pizzazz--alix-cohen.json');
});

// BRO-9183: water-for-elephants-2024. TheaterMania's text had just been read from theatermania.com; the Deadline file
// holding the same words sorts first and took it back every week.
test('the file whose text was read from its own page owns it, in any order, and keeps it next week', () => {
  const { applyCrossOutletSkip } = require('../../scripts/lib/review-filter.js');
  const own = { outletId: 'theatermania', duplicateTextOf: 'deadline--greg-evans.json' };
  assert.equal(applyCrossOutletSkip(own, 'deadline--greg-evans.json', { outletId: 'deadline' }, { forcedRefetch: true, hostMatches: true }), true);
  for (const duplicateTextOf of [undefined, 'deadline--greg-evans.json']) {
    const owners = pickFingerprintOwners([
      { file: 'deadline--greg-evans.json', fingerprint: 'F' },
      { file: 'theatermania--david-gordon.json', fingerprint: 'F', duplicateClearReason: own.duplicateClearReason, duplicateTextOf },
    ]);
    assert.equal(owners.get('F'), 'theatermania--david-gordon.json');
  }
  // The first refetch, before any pointer was ever set, leaves the same proof.
  const first = { outletId: 'theatermania' };
  applyCrossOutletSkip(first, 'deadline--greg-evans.json', { outletId: 'deadline' }, { forcedRefetch: true, hostMatches: true });
  assert.equal(first.duplicateClearReason, own.duplicateClearReason);
  // A forum repost is on its own site too, and still never owns a real outlet's text (BRO-8206).
  const forum = { file: 'a-forum.json', fingerprint: 'F', url: 'https://www.talkinbroadway.com/allthatchat_new/d.php?id=1', duplicateClearReason: own.duplicateClearReason };
  assert.equal(pickFingerprintOwners([forum, { file: 'b.json', fingerprint: 'F' }]).get('F'), 'b.json');
  // A file that is itself a duplicate never owns, whatever its note says.
  assert.equal(pickFingerprintOwners([{ file: 'a.json', fingerprint: 'F' }, { file: 'b.json', fingerprint: 'F', duplicateOf: 'a.json', duplicateClearReason: own.duplicateClearReason }]).get('F'), 'a.json');
});

// BRO-10549: replays the-unknown-off-broadway-2026, where the ruled-out Soloski copy sorts before Helen Shaw's review.
test('a ruled-out copy never owns text a good review also carries', () => {
  const { isTargetInvalidated } = require('../../scripts/lib/orphaned-duplicate-pointer-heal.js');
  const { siblingRuledOut } = require('../../scripts/lib/fingerprint-owner.js');
  const bad = { wrongProduction: true };
  const good = { duplicateTextOf: 'nytimes--alexis-soloski.json' };
  const owners = pickFingerprintOwners([
    { file: 'nytimes--alexis-soloski.json', fingerprint: 'fp', invalid: isTargetInvalidated(bad) },
    { file: 'nytimes--helen-shaw.json', fingerprint: 'fp', ...good, invalid: isTargetInvalidated(good) },
  ]);
  assert.equal(owners.get('fp'), 'nytimes--helen-shaw.json');
  assert.equal(siblingRuledOut(good, bad), true);
  assert.equal(siblingRuledOut(bad, good), false);
  assert.equal(siblingRuledOut(bad, { wrongShow: true }), false);
});

// Both writers must feed the verdict in, or the weekly run and the rebuild heal undo each other again.
test('both duplicateTextOf writers pass the ruled-out verdict', () => {
  const fs = require('fs');
  const src = f => fs.readFileSync(new URL(`../../scripts/${f}`, import.meta.url), 'utf8');
  assert.match(src('backfill-review-flags.js'), /invalid: isTargetInvalidated\(data\)/);
  assert.match(src('collect-review-texts.js'), /siblingRuledOut\(data, siblingData\)/);
});

test('the write-time identical-text check skips every kind of ruled-out copy', () => {
  const { findIdenticalTextSibling } = require('../../scripts/lib/identical-text-sibling.js');
  const fullText = 'A long and careful review of the play. '.repeat(20);
  const find = extra => findIdenticalTextSibling({
    thisFile: 'nytimes--helen-shaw.json', existingData: null,
    newData: { outletId: 'nytimes', criticName: 'Helen Shaw', fullText },
    siblings: [{ file: 'nytimes--alexis-soloski.json', data: { outletId: 'nytimes', criticName: 'Alexis Soloski', fullText, ...extra } }],
  });
  assert.equal(find({}), 'nytimes--alexis-soloski.json');
  for (const flag of [{ nonReviewFlag: true }, { rejectedBy: 'ensemble-scoreability-check' }, { wrongProduction: true }]) assert.equal(find(flag), null);
});
