import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerWakeText } from '../../scripts/lib/transcript-scan.mjs';

// BRO-10047: the owner tapped "Yes, put it live" on a card asking about "pages" (plural) and the
// visual gate read it as unapproved. BRO-10096 fixed the reader; this pins the card's exact question.
const tap = (question, label = 'Yes, put it live') => {
  const body = `Chose "${label}" on the decision card asking "${question}"`;
  const text = `<wake><message trigger="true" from="human" trust="principal">${body.replace(/"/g, '&quot;')}</message></wake>`;
  return { body, read: ownerWakeText({ type: 'user', origin: { kind: 'human' }, projectsUserTurn: true }, text) };
};

test('a tap on a plural pages/designs/layouts card counts as its label', () => {
  for (const q of ['Use this new wording on UK tour pages?', 'Use these new designs?', 'Put the new layouts live?']) {
    assert.equal(tap(q).read, 'Yes, put it live', q);
  }
});

test('a non-visual card about pages stays excluded', () => {
  const { body, read } = tap('Run the database migration for the show pages and put it live?');
  assert.equal(read, body);
});
