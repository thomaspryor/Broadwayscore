import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const caps = createRequire(import.meta.url)('./brightdata-caps.js');
const f = caps.effectiveCeilingForOpeningWindow;

test('BRO-7285: Bright Data busy weeks keep bulk callers at 2450 per zone (reserve capped at 30%)', () => {
  assert.equal(caps.BD_MAX_RESERVE_SHARE, 0.3);
  assert.equal(f({ ceiling: 3500, openingWindowShows: 23, maxReserveShare: caps.BD_MAX_RESERVE_SHARE }), 2450);
  assert.equal(f({ ceiling: 3500, openingWindowShows: 1, maxReserveShare: caps.BD_MAX_RESERVE_SHARE }), 3250);
});

test('BRO-7285: the shared default stays 50% so the SD and SB breakers are unchanged', () => {
  assert.equal(caps.MAX_RESERVE_SHARE, 0.5);
  assert.equal(f({ ceiling: 3500, openingWindowShows: 23 }), 1750);
});

test('BRO-7285: check-bd-breaker.js actually passes the Bright Data share', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../check-bd-breaker.js', import.meta.url), 'utf8');
  assert.match(src, /maxReserveShare:\s*BD_MAX_RESERVE_SHARE/);
});
