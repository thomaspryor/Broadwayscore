import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerWakeText } from '../../scripts/lib/transcript-scan.mjs';

const record = { type: 'user', origin: { kind: 'human' }, projectsUserTurn: true };
const tap = question => `<wake reason="mention"><message trigger="true" from="human" trust="principal">Chose &quot;Yes, put it live&quot; on the decision card asking &quot;${question}&quot;</message></wake>`;

test('visual card taps recognize singular and plural page, design, and layout', () => {
  for (const question of [
    'Use this new wording on UK tour pages?',
    'Use this new wording on the page?',
    'Use these designs?',
    'Use this design?',
    'Use these layouts?',
    'Use this layout?',
  ]) assert.equal(ownerWakeText(record, tap(question)), 'Yes, put it live', question);
});

test('a non-visual card cannot approve even when it mentions pages', () => {
  const question = 'Run the database backfill for these pages?';
  assert.equal(ownerWakeText(record, tap(question)), `Chose "Yes, put it live" on the decision card asking "${question}"`);
});
