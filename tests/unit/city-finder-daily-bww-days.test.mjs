// BRO-8467: the BroadwayWorld coverage lookback is a dispatch input (backfill) and the schedule keeps 45 days / 4 pages.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const wf = fs.readFileSync(new URL('../../.github/workflows/city-finder-daily.yml', import.meta.url), 'utf8');

test('bww_days input defaults to 45 and is passed via env, never interpolated into the shell', () => {
  assert.match(wf, /bww_days:\n(?:\s+.+\n)*?\s+default: '45'/);
  assert.match(wf, /BWW_DAYS_IN: \$\{\{ inputs\.bww_days \|\| '45' \}\}/);
  assert.doesNotMatch(wf, /run:[^\n]*\$\{\{ inputs\.bww_days/);
});

test('coverage call reads the validated D/P variables, with the 45-day/4-page schedule default and a 160-day clamp', () => {
  assert.match(wf, /D=45; P=4/);
  assert.match(wf, /BWW_DAYS_IN > 160 \? 160 : BWW_DAYS_IN/);
  assert.match(wf, /bww-regional-coverage\.js --days="\$D" --max-pages="\$P"/);
});
