import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { getTierMarket } = require('./market-label.js');
const { getGoldThreshold, getScoreTierLabel } = require('./score-tiers.js');

test('venue-aware gold threshold applies to Australian regional shows only', () => {
  const cases = [
    [{ category: 'regional', venue: 'Regent Theatre, Melbourne, VIC' }, 'regional-au', 85],
    [{ category: 'regional', venue: 'Goodman Theatre, Chicago, IL' }, 'regional', 83],
    [{ category: 'regional', venue: 'Royal Shakespeare Theatre' }, 'regional', 83],
    [{ category: 'west-end', venue: 'Lyric Theatre, London' }, 'west-end', 85],
    [{ category: 'broadway', venue: 'Regent Theatre, Melbourne, VIC' }, 'broadway', 83],
  ];
  for (const [show, market, threshold] of cases) {
    assert.equal(getTierMarket(show), market);
    assert.equal(getGoldThreshold(market), threshold);
    assert.equal(getScoreTierLabel(threshold - 1, market), 'Recommended');
    assert.equal(getScoreTierLabel(threshold, market), 'Critical Gold');
    assert.equal(getScoreTierLabel(threshold - 0.5, market), 'Critical Gold');
  }
});
