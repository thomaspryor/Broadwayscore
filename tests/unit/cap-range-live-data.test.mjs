// LIVE-DATA-LANE: reads data/commercial.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// BRO-9072: every real show with a stored comparables band renders a clean range.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { capitalizationRangeText } = (await import('../../scripts/lib/cap-range.js')).default;

test('every real show with a stored band renders a clean range', () => {
  const file = JSON.parse(readFileSync(new URL('../../data/commercial.json', import.meta.url), 'utf8'));
  const shows = file.shows || file;
  let n = 0;
  for (const [id, c] of Object.entries(shows)) {
    if (!c?.modelCapitalizationEstimate || c.capitalization) continue;
    n++;
    const t = capitalizationRangeText(c.modelCapitalizationEstimate);
    assert.match(t ?? '', /^about \$\d+(\.\d)?M( to \$\d+(\.\d)?M)?$/, id);
  }
  assert.ok(n > 0, 'expected stored bands in data/commercial.json');
});
