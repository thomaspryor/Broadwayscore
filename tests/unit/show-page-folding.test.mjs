// Owner, 2026-12-07: the theater card and the cast lists were too tall on
// phones ("the cast lists are still giant"). These guard the fold so a later
// edit cannot quietly unfold them again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

test('theater summary is clamped to three lines until "Show more"', () => {
  const src = read('src/components/TheaterScorecardCard.tsx');
  assert.match(src, /expanded \? '' : 'line-clamp-3'/);
  assert.match(src, /<ShowMoreButton[\s\S]*?testId="theater-scorecard-toggle"/);
});

test('cast rows are one line (name, role) and lists fold early', () => {
  const src = read('src/components/CastSection.tsx');
  assert.doesNotMatch(src, /<li[^>]*flex-col/, 'a flex-col row stacks name and role on two lines again');
  assert.match(src, /min-w-0 truncate[^"]*" title=\{member\.role\}/, 'role must truncate to keep the row on one line');
  const first = Number(src.match(/const INITIAL_COUNT = (\d+)/)[1]);
  const later = Number(src.match(/const SECONDARY_COUNT = (\d+)/)[1]);
  assert.ok(first <= 6 && later <= 4, `fold counts too high: ${first}/${later}`);
  assert.match(src, /<ShowMoreButton[\s\S]*?testId="cast-show-more"/);
});

test('ShowMoreButton is exported from the shared show-cards barrel', () => {
  assert.match(read('src/components/show-cards/index.ts'), /export \{ ShowMoreButton \} from '\.\/ShowMoreButton'/);
});
