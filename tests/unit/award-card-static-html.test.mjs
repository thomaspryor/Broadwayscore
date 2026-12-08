// BRO-8980: AwardScoreCard's folded category lists must be in the static HTML
// (search engines and no-JS readers), hidden until expanded. Same class as the
// BRO-8934 LotteryRushCard fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../../src/components/AwardScoreCard.tsx', import.meta.url), 'utf8');

test('no folded list is mounted only while expanded', () => {
  assert.doesNotMatch(src, /\{expanded && \(/, 'render the list always with hidden={!expanded}');
});

test('each of the three panels renders its list hidden, tied to its toggle', () => {
  assert.equal((src.match(/id=\{listId\} hidden=\{!expanded\}/g) || []).length, 3);
  assert.equal((src.match(/aria-controls=\{listId\}/g) || []).length, 3);
  assert.equal((src.match(/const listId = useId\(\)/g) || []).length, 3);
});
