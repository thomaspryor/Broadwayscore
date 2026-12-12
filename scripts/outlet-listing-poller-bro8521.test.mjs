import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const poller = require('./outlet-listing-poller.js');
const { parseRssFeed } = require('./lib/outlet-listing-helpers');

// Metadata-only samples from the live feeds, captured 2026-12-02.
for (const [id, expected] of [
  ['stagetopage', 'A CHRISTMAS CAROL'],
  ['cherylmarkosky', 'Percussive Power'],
  ['adriandimanlig', 'satire'],
  ['seeing-dance', 'Within'],
  ['sierz-co-uk', 'Skodespelet'],
]) {
  test(`${id} is configured and accepts its live feed items`, () => {
    const cfg = poller.OUTLET_STRATEGY_CONFIG[id];
    assert.equal(cfg?.strategy, 'rss', `${id} needs an RSS strategy`);
    assert.equal(poller.SKIP_OUTLETS.has(id), false);
    const xml = fs.readFileSync(new URL(`./fixtures/bro8521-${id}.xml`, import.meta.url), 'utf8');
    const items = poller.applyRssFilters(parseRssFeed(xml, new Date('2026-01-01')), cfg);
    assert.ok(items.some(item => item.headline.toLowerCase().includes(expected.toLowerCase())), `${id}: expected ${expected}`);
  });
}
