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
  assert.match(read('scripts/lib/generate-market-archive.js'), /offOffBroadwayFor\(show, venueInfo, venueRooms\)/);
  assert.match(read('src/lib/data-core.ts'), /\.map\(withOffOffBroadway\)/);
  assert.match(read('src/components/show-cards/ShowListCard.tsx'), /show\.offOffBroadway && <OffOffBroadwayPill/);
  assert.match(read("src/components/show-page/ShowHeroRedesign.tsx"), /show\.offOffBroadway \? <OffOffBroadwayPill \/> : <CategoryBadge/);
  assert.match(read("src/app/show/[slug]/page.tsx"), /show\.offOffBroadway \? <OffOffBroadwayPill \/> : <CategoryBadge/);
});

test('a filter group scoped to one market never filters another market (stale ?venue_size= guard)', () => {
  // The hook must build its URL parse and predicate list from the groups that exist on the page.
  // Iterating the full FILTER_GROUPS made /broadway?venue_size=off-off-broadway an empty page
  // with no chip to remove (BRO-9115 ship-check).
  const hook = fs.readFileSync(path.join(__dirname, '../..', 'src/lib/hooks/usePanelFilters.ts'), 'utf8');
  assert.doesNotMatch(hook, /for \(const group of FILTER_GROUPS\)/);
  assert.doesNotMatch(hook, /FILTER_GROUPS\.map\(/);
  assert.match(hook, /const pageGroups = useMemo\(\(\) => groupsForCategory\(FILTER_GROUPS, category\)/);
  for (const cat of ['broadway', 'west-end', 'off-west-end', undefined]) {
    const ids = groupsForCategory(FILTER_GROUPS, cat as never).map((g) => g.paramKey);
    assert.ok(!ids.includes('venue_size'), `venue_size must not exist for ${cat}`);
  }
});
