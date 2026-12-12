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

test('isCreativeCreditAllowed: write-time gate refuses performers and role-word names', () => {
  const { isCreativeCreditAllowed } = require('./creative-roles.js');
  assert.equal(isCreativeCreditAllowed({ name: 'Romeo', role: 'Performer' }), false);
  assert.equal(isCreativeCreditAllowed({ name: 'Ruth Wilson', role: 'Starring' }), false);
  assert.equal(isCreativeCreditAllowed({ name: 'Playwright', role: 'Book Writer' }), false);
  assert.equal(isCreativeCreditAllowed({ name: 'Justin Martin', role: 'Director' }), true);
  assert.equal(isCreativeCreditAllowed({ name: 'Various', role: 'Orchestrations' }), true);
  assert.equal(isCreativeCreditAllowed({ name: 'Sonia Friedman', role: 'Lead Producer' }), true);
});

test('BRO-8655: stock sample names (John Doe, Jane Smith) are refused at every write gate', () => {
  const { isSamplePersonName, isCreativeCreditAllowed } = require('./creative-roles.js');
  const { isValidCreativeTeamName } = require('./ibdb-dates.js');
  for (const n of ['John Doe', 'jane  smith', ' Bob Johnson ', 'Joe Bloggs', 'John Q. Public']) {
    assert.equal(isSamplePersonName(n), true, n);
    assert.equal(isPlaceholderCreditName(n), true, n);
    assert.equal(isCreativeCreditAllowed({ name: n, role: 'Director' }), false, n);
    assert.equal(isValidCreativeTeamName(n), false, n);
  }
  for (const n of ['Johnny Doe', 'Jane Smithson', 'Emily Davis', 'Mark Thompson', 'Ed Stambollouian']) {
    assert.equal(isSamplePersonName(n), false, n);
    assert.equal(isValidCreativeTeamName(n), true, n);
  }
});
