// Dec 2026: the first 2027-28 show got commercial data and its season page had no share card, because cards were only
// drawn when someone ran the script by hand. Season cards hold no figures, so they are drawn ten seasons ahead.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const { upcomingSeasons, seasonCard } = require('../../scripts/lib/biz-og-cards.js');

test('the renderer draws the current season and the next nine', () => {
  const s = upcomingSeasons('2026-12-30');
  assert.equal(s.length, 10);
  assert.equal(s[0], '2026-2027');
  assert.equal(s[9], '2035-2036');
  const src = fs.readFileSync(new URL('../../scripts/generate-biz-og-images.js', import.meta.url), 'utf8');
  assert.match(src, /\.\.\.upcomingSeasons\(\)/);
});

test('those cards are in the repo', () => {
  for (const s of upcomingSeasons('2026-12-30')) {
    assert.ok(fs.existsSync(new URL(`../../public/og/biz/${seasonCard(s).slug}.png`, import.meta.url)), s);
  }
});
