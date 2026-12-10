/**
 * Off-Off-Broadway panel filter (BRO-9115): offered only on the Off-Broadway page, matches only
 * flagged shows, and the flag reaches client payloads (active shows via serializeShowForClient,
 * closed shows via the market archive).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FILTER_GROUPS, groupsForCategory, findFilterOption } from '../../src/components/filters/filter-ui-config';
import { VENUE_OFF_OFF_BROADWAY } from '../../src/lib/show-filter-predicates';

const keys = (cat?: string) => groupsForCategory(FILTER_GROUPS, cat).map((g) => g.paramKey);

test('venue_size group appears on the Off-Broadway page only', () => {
  assert.ok(keys('off-broadway').includes('venue_size'));
  for (const cat of [undefined, 'broadway', 'west-end', 'off-west-end', 'regional']) {
    assert.ok(!keys(cat).includes('venue_size'), String(cat));
  }
});

test('predicate matches only flagged shows', () => {
  const opt = findFilterOption('venue_size', 'off-off-broadway');
  assert.ok(opt);
  const ctx = {} as never;
  assert.equal(opt.predicate({ id: 'a', offOffBroadway: true } as never, ctx), true);
  assert.equal(VENUE_OFF_OFF_BROADWAY({ id: 'b' } as never, ctx), false);
  assert.equal(VENUE_OFF_OFF_BROADWAY({ id: 'c', offOffBroadway: false } as never, ctx), false);
});

test('the flag is carried to client payloads and the label is rendered', () => {
  const read = (p: string) => fs.readFileSync(path.join(__dirname, '../..', p), 'utf8');
  assert.match(read('src/lib/serialize-show.ts'), /offOffBroadway: show\.offOffBroadway \|\| undefined/);
  assert.match(read('scripts/lib/generate-market-archive.js'), /offOffBroadwayFor\(show, venueInfo\)/);
  assert.match(read('src/lib/data-core.ts'), /\.map\(withOffOffBroadway\)/);
  assert.match(read('src/components/show-cards/ShowListCard.tsx'), /show\.offOffBroadway && <OffOffBroadwayPill/);
  assert.match(read("src/components/show-page/ShowHeroRedesign.tsx"), /show\.offOffBroadway \? <OffOffBroadwayPill \/> : <CategoryBadge/);
  assert.match(read("src/app/show/[slug]/page.tsx"), /show\.offOffBroadway \? <OffOffBroadwayPill \/> : <CategoryBadge/);
});
