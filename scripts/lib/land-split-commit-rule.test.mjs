// BRO-9625: "land preflight refused this push before it ran" hit 65 of 82 sessions. Telling sessions up front only
// halved it, so BRO-10044 checks a chained commit-and-push at push time instead (tests/unit/land-preflight-at-push.test.mjs).
// What sessions still have to know up front is that the review comes before the first land push: both places that say
// how to land must say so. The chained shape is still refused, with its fix, when the push-time check is not in place.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { HEAD_MOVED_BLOCK_MESSAGE } from './land-preflight.mjs';

const read = (p) => fs.readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

test('the landing rules sessions read at start put /ship-check before the land push (BRO-10044)', () => {
  const banner = read('.claude/hooks/session-start.sh').split('\n').find((l) => l.startsWith('6. LAND IT YOURSELF'));
  assert.match(banner, /git push origin HEAD:refs\/heads\/land\/.*after \/ship-check and its `--record`, else refused/);
  const step1 = read('.claude/CLOUD.md').split('## Landing')[1].split('\n').find((l) => l.startsWith('1. '));
  assert.match(step1, /\/ship-check.*then `git push origin HEAD:refs\/heads\/land\//);
});

test('the preflight still refuses the combined shape with the split instruction', () => {
  assert.match(HEAD_MOVED_BLOCK_MESSAGE, /Run the commit as its own command/);
});
