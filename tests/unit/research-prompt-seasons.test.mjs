import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isPreReopeningCommercialSeason } = require('../../scripts/lib/research-prompt-seasons.js');

test('commercial pre-reopening group includes the interrupted 2020-21 season', () => {
  for (const year of [2017, 2019, 2020]) assert.equal(isPreReopeningCommercialSeason(year), true, String(year));
  for (const year of [2016, 2021]) assert.equal(isPreReopeningCommercialSeason(year), false, String(year));
});
