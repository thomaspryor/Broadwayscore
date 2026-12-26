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
const { guardPressNightHistoryCheck, normalizeLinearIssue } = require('../enrich-card-acceptance.js');

const entry = { showId: 'fly-you-fools-off-broadway-2026', night: '2026-12-19', title: 'Fly, You Fools!', line: 'Fly, You Fools!: published by the new lane; no reviews held to the night. Failed.' };
const OTHER = { key: 'review:other', kind: 'review', text: 'the press-night record failed (node scripts/press-night-record.js --check names the gate)' };
const FIRST = { key: 'review:first-live', kind: 'review', text: 'the first review was not live until 1:00am ET' };
const NAMED = { key: 'review:thewrap:Robert Hofler', kind: 'review', text: 'TheWrap went live at 1:24am ET, after the 1:00am mark' };
const EMAIL = { key: 'email:broadcast:missing', kind: 'email', text: 'no opening-night email draft' };
const REGRADE = 'node scripts/produce-press-night-digest-snapshot.js --night=2026-12-19 --check=fly-you-fools-off-broadway-2026 --reviews';

test('any review miss is history: the card stays unarmed and closes with PR-EVIDENCE', () => {
  // A late first review, a dropped review or a short census is a fact of the night, same as a named late review:
  // a re-grade over the record stays red after a real fix (all three ship-check reviewers, BRO-9662).
  for (const misses of [[OTHER], [FIRST], [NAMED], [OTHER, EMAIL], [NAMED, EMAIL], [NAMED, OTHER]]) {
    const notes = D.cardNotes(entry, misses);
    assert.equal(evaluateVerifiability(notes).armed, false, misses.map((m) => m.key).join());
    assert.match(notes, /Close with PR-EVIDENCE/);
    // The grading-bug re-grade is offered in prose, never as a VERIFY the gate would arm.
    assert.match(notes, /--check=fly-you-fools-off-broadway-2026 --reviews/);
  }
});

test('a review miss commented onto an email-armed card retracts the email-only VERIFY', async () => {
  const card = { identifier: 'BRO-1', id: 'x', description: D.cardNotes(entry, [EMAIL]), comments: [] };
  assert.equal(evaluateVerifiability(card.description).armed, true);
  const comments = [];
  await D.fileFixCards({
    section: { entries: [{ ...entry, misses: [EMAIL, OTHER] }] },
    lookupCards: async () => [card],
    createCard: async () => { throw new Error('must comment, not file'); },
    commentCard: async (c, text) => { comments.push(text); },
  });
  assert.equal(comments.length, 1);
  const gate = evaluateVerifiability(card.description, comments);
  assert.equal(gate.armed, false);
  assert.equal(gate.kind, 'retracted');
  // An email-only new miss leaves the VERIFY alone.
  const c2 = [];
  const card2 = { ...card, comments: [] };
  const EMAIL2 = { key: 'email:reddit:missing', kind: 'email', text: 'no Reddit draft emailed' };
  await D.fileFixCards({ section: { entries: [{ ...entry, misses: [EMAIL, EMAIL2] }] }, lookupCards: async () => [card2], createCard: async () => 'n', commentCard: async (c, t) => { c2.push(t); } });
  assert.equal(c2.length, 1);
  assert.equal(evaluateVerifiability(card2.description, c2).armed, true);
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

test('the enricher refuses any re-grade of the night on a card with a review miss', () => {
  const card = { notes: D.cardNotes(entry, [OTHER]) };
  for (const doomed of [
    'node scripts/press-night-record.js --show=fly-you-fools-off-broadway-2026 --night=2026-12-19 --check',
    REGRADE,
    REGRADE.replace(' --reviews', ''),
  ]) assert.equal(guardPressNightHistoryCheck(card, doomed)?.kind, 'press-night-history', doomed);
  assert.equal(guardPressNightHistoryCheck(card, 'node --test scripts/lib/press-night-record.test.mjs'), null);
  // An email-only digest card, or a card not filed by the digest, may use them (BRO-8763).
  assert.equal(guardPressNightHistoryCheck({ notes: D.cardNotes(entry, [EMAIL]) }, REGRADE), null);
  assert.equal(guardPressNightHistoryCheck({ notes: '## Acceptance criteria\n- x' }, REGRADE), null);
  // A review miss added later by comment counts too (the email-armed card it retracted).
  const emailCard = { notes: D.cardNotes(entry, [EMAIL]), comments: ['New misses found...\npress-night-miss: review-other\nVERIFY: retracted'] };
  assert.equal(guardPressNightHistoryCheck(emailCard, REGRADE.replace(' --reviews', ''))?.kind, 'press-night-history');
  // normalizeLinearIssue hands the comments through.
  const n = normalizeLinearIssue({ id: 'i', title: 't', description: emailCard.notes, comments: { nodes: [{ body: emailCard.comments[0], createdAt: '2026-12-20T00:00:00Z' }] } });
  assert.equal(guardPressNightHistoryCheck(n, REGRADE)?.kind, 'press-night-history');
});
