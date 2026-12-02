// BRO-8655: performer labels never count as creative credits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isCastRole } = require('./creative-roles.js');

test('performer labels are cast roles', () => {
  for (const r of ['Starring', 'starring', ' Cast ', 'Featuring', 'With', 'Lead Actress', 'Performer', 'Co-Starring']) {
    assert.equal(isCastRole(r), true, r);
  }
});

test('crew roles, including casting, are not cast roles', () => {
  for (const r of ['Director', 'Playwright', 'Book Writer', 'Casting', 'Casting Director', 'Set Designer', 'Starring Role Coach', '', null]) {
    assert.equal(isCastRole(r), false, String(r));
  }
});

const { isPlaceholderCreditName } = require('./creative-roles.js');
test('role words and placeholders are not person names; Various and real names are', () => {
  for (const n of ['Playwright', 'director', ' TBA ', 'Performer', 'Book Writer']) assert.equal(isPlaceholderCreditName(n), true, n);
  for (const n of ['Various', 'Suzie Miller', 'Justin Martin', '', null]) assert.equal(isPlaceholderCreditName(n), false, String(n));
});
