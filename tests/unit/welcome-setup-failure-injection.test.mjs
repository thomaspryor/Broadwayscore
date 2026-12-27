// BRO-9872: supabaseRestInsert retries a seen_unrated XX000 once, so a welcome-setup spec that
// injects ONE failure sees no error text. One failed pick needs first POST + retry both failing.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = p => fs.readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

test('welcome-setup spec injects enough seen_unrated failures to outlast the insert retry', () => {
  assert.match(read('src/lib/supabase-rest.ts'), /table === 'seen_unrated' && res\.status === 500/, 'retry still exists (update the spec constant if it changes)');
  const spec = read('tests/e2e/welcome-setup.spec.ts');
  const m = spec.match(/const SEEN_UNRATED_FAILS_ONE_PICK = (\d+)/);
  assert.ok(m && Number(m[1]) >= 2);
  assert.doesNotMatch(spec, /failNext\.seen_unrated = \d/, 'use the constant, not a literal');
});
