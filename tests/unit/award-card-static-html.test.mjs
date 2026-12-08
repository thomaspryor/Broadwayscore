// BRO-8980: the award cards' folded category lists must be in the static HTML
// (search engines, find-in-page), hidden until expanded. Same class as the
// BRO-8934 LotteryRushCard fix. AwardScoreCard has 3 panels, AwardsCard 2.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (f) => fs.readFileSync(new URL(`../../src/components/${f}`, import.meta.url), 'utf8');
const CARDS = { 'AwardScoreCard.tsx': 3, 'AwardsCard.tsx': 2 };

for (const [file, panels] of Object.entries(CARDS)) {
  test(`${file}: no folded list is mounted only while expanded`, () => {
    assert.doesNotMatch(read(file), /\bexpanded\s*(&&|\?)\s*[(<]/, 'render the list always with hidden={!expanded}');
  });
  test(`${file}: each of the ${panels} panels renders its list hidden, tied to its toggle`, () => {
    const src = read(file);
    assert.equal((src.match(/id=\{listId\}\s+hidden=\{!expanded\}/g) || []).length, panels);
    assert.equal((src.match(/aria-controls=\{listId\}/g) || []).length, panels);
    assert.equal((src.match(/const listId = useId\(\)/g) || []).length, panels);
  });
}
