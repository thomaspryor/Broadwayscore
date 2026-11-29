// BRO-8426: the recurrence snapshot must be written before the slow Linear apply,
// or a CI timeout of --apply leaves it stale and every recurrence check fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const src = readFileSync(new URL('../recurrence-detector.js', import.meta.url), 'utf8');
test('apply branch writes the snapshot before awaiting apply()', () => {
  const branch = src.slice(src.indexOf("if (has('--apply')) {"));
  const write = branch.indexOf('fs.writeFileSync(SNAPSHOT');
  const apply = branch.indexOf('await apply(snap');
  assert.ok(write > 0 && apply > 0, 'both calls present');
  assert.ok(write < apply, 'snapshot written before apply()');
});
