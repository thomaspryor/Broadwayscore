// BRO-9195: the daily subscriber sync (sync-followers.yml) sends no email, and GitHub starts its
// `0 12 * * *` cron 7-13h late, so a run delayed into the nightly press-night freeze is dropped.
// It was skipped Dec 8-11 until it joined NEVER_FREEZE. This guard fails if it is removed, and
// also fails if the workflow is renamed (a rename would silently unguard it).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { NEVER_FREEZE } = require('./automation-freeze.js');

const MUST_NEVER_FREEZE = ['sync-followers.yml'];

for (const file of MUST_NEVER_FREEZE) {
  test(`${file} is exempt from the nightly freeze`, () => {
    assert.ok(NEVER_FREEZE.has(file), `${file} must stay in NEVER_FREEZE (BRO-9195)`);
  });
  test(`${file} still exists as a workflow`, () => {
    assert.ok(fs.existsSync(new URL(`../../.github/workflows/${file}`, import.meta.url)));
  });
}
