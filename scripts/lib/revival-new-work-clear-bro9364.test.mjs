// BRO-9364: a title-only IBDB revival flag is cleared once the show's copy says
// it is a new work (Wild Rose 2026, flagged from the 1926 "The Wild Rose").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { clearNewWorkIbdbRevival, NEW_WORK_COPY_SOURCE } = require('./revival-cross-reference.js');

const WILD_ROSE = () => ({
  id: 'wild-rose-off-broadway-2026', title: 'Wild Rose', isRevival: true, revivalSource: 'ibdb', tags: ['revival'],
  synopsis: 'Wild Rose is a Country Jukebox musical by Nicole Taylor, based on the 2018 film of the same name. Directed by John Tiffany, the world premiere production of Wild Rose opened in Edinburgh at the Royal Lyceum Theatre in March 2025.',
});

test('clears an IBDB title-only revival when the copy says world premiere / new musical', () => {
  const s = WILD_ROSE();
  assert.equal(clearNewWorkIbdbRevival(s, '2026-12-15'), true);
  assert.equal(s.isRevival, false);
  assert.equal(s.revivalSource, NEW_WORK_COPY_SOURCE);
  assert.deepEqual(s.tags, []);
  assert.equal(s.revivalVerifiedNot, true);
  assert.match(s.isRevivalNote, /2026-12-15/);
  assert.equal(clearNewWorkIbdbRevival(s), false, 'idempotent');
});

test('leaves real revivals alone', () => {
  const noCopy = { ...WILD_ROSE(), synopsis: 'A musical road trip across Australia.' };
  assert.equal(clearNewWorkIbdbRevival(noCopy), false);
  const saysRevival = { ...WILD_ROSE(), synopsis: 'The world premiere production returns in a revival.' };
  assert.equal(clearNewWorkIbdbRevival(saysRevival), false);
  const returning = { ...WILD_ROSE(), synopsis: 'The musical had its world premiere in 1980 and returns in a new production.' };
  assert.equal(clearNewWorkIbdbRevival(returning), false);
  const otherSource = { ...WILD_ROSE(), revivalSource: 'playbill-tag' };
  assert.equal(clearNewWorkIbdbRevival(otherSource), false);
  const proven = { ...WILD_ROSE(), revivalSourceUrl: 'https://www.ibdb.com/broadway-production/x' };
  assert.equal(clearNewWorkIbdbRevival(proven), false);
  assert.equal(clearNewWorkIbdbRevival({ ...WILD_ROSE(), isRevival: false }), false);
});
