// BRO-9662: a press-night fix card must be filed with a check that can turn green once the fix lands.
// Fly, You Fools! (2026-12-19): no outlet reviewed the night, the grade fix made it UNKNOWN, but the card had been
// armed by the acceptance enricher with `press-night-record.js --check` (exit 1 on UNKNOWN forever), so the
// nightly re-check reopened the fixed card. Pure: no live data, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const D = require('./press-night-digest.js');
const { evaluateVerifiability } = require('./verify-gate.js');
const { isSafeCheckCommand } = require('./check-paths.js');
const { guardPressNightHistoryCheck } = require('../enrich-card-acceptance.js');

const entry = { showId: 'fly-you-fools-off-broadway-2026', night: '2026-12-19', title: 'Fly, You Fools!', line: 'Fly, You Fools!: published by the new lane; no reviews held to the night. Failed.' };
const OTHER = { key: 'review:other', kind: 'review', text: 'the press-night record failed (node scripts/press-night-record.js --check names the gate)' };
const FIRST = { key: 'review:first-live', kind: 'review', text: 'the first review was not live until 1:00am ET' };
const NAMED = { key: 'review:thewrap:Robert Hofler', kind: 'review', text: 'TheWrap went live at 1:24am ET, after the 1:00am mark' };
const EMAIL = { key: 'email:broadcast:missing', kind: 'email', text: 'no opening-night email draft' };
const REGRADE = 'node scripts/produce-press-night-digest-snapshot.js --night=2026-12-19 --check=fly-you-fools-off-broadway-2026 --reviews';

test('a gate-level review miss files an armed card whose VERIFY re-grades the night', () => {
  for (const misses of [[OTHER], [FIRST], [OTHER, EMAIL]]) {
    const notes = D.cardNotes(entry, misses);
    const gate = evaluateVerifiability(notes);
    assert.equal(gate.armed, true, misses.map((m) => m.key).join());
    assert.equal(gate.cmd, REGRADE);
    assert.doesNotMatch(notes, /press-night-record\.js [^\n]*--check`?$/m);
  }
});

test('a named late or missing review stays history: unarmed, closes with PR-EVIDENCE', () => {
  for (const misses of [[NAMED], [NAMED, OTHER], [NAMED, EMAIL]]) {
    const notes = D.cardNotes(entry, misses);
    assert.equal(evaluateVerifiability(notes).armed, false);
    assert.match(notes, /Close with PR-EVIDENCE/);
  }
});

test('an email-only card keeps the email-only check (no --reviews)', () => {
  assert.equal(evaluateVerifiability(D.cardNotes(entry, [EMAIL])).cmd, REGRADE.replace(' --reviews', ''));
});

test('the digest check is an exact safe form, nothing wider', () => {
  assert.equal(isSafeCheckCommand(REGRADE), true);
  assert.equal(isSafeCheckCommand(REGRADE.replace(' --reviews', '')), true);
  for (const refused of [
    REGRADE.replace('--check=fly-you-fools-off-broadway-2026', '--check=all'),
    `${REGRADE} --file-cards`,
    REGRADE.replace(' --reviews', ' --file-cards'),
    REGRADE.replace('--night=2026-12-19 ', ''),
    `${REGRADE} && echo ok`,
  ]) assert.equal(isSafeCheckCommand(refused), false, refused);
});

test('the enricher refuses press-night-record --check on a press-night digest card', () => {
  const card = { notes: D.cardNotes(entry, [NAMED]) };
  const doomed = 'node scripts/press-night-record.js --show=fly-you-fools-off-broadway-2026 --night=2026-12-19 --check';
  const r = guardPressNightHistoryCheck(card, doomed);
  assert.equal(r && r.kind, 'press-night-history');
  assert.equal(guardPressNightHistoryCheck(card, 'node --test scripts/lib/press-night-record.test.mjs'), null);
  // Another card (not filed by the digest) may still use the record's verdict (BRO-8763).
  assert.equal(guardPressNightHistoryCheck({ notes: '## Acceptance criteria\n- x' }, doomed), null);
});
