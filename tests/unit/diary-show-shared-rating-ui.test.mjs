// BRO-8843: the diary-show page must use the same rating controls as the show
// page (shared in RateActions.tsx), not its own one-off "Rate this show" button,
// and a signed-out save must be kept on the device like the show page does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const diary = read('src/app/diary-show/[id]/DiaryShowClient.tsx');
const hero = read('src/components/show-page/ShowHeroRedesign.tsx');
const shared = read('src/components/user/RateActions.tsx');

test('shared rating controls live in one file', () => {
  for (const name of ['TapToRateRow', 'SeenItLink', 'LocalRatingNote', 'RateItButton', 'WantToSeeButton']) {
    assert.match(shared, new RegExp(`export function ${name}\\b`), `${name} exported from RateActions.tsx`);
  }
  assert.match(shared, /Tap to rate/);
});

test('diary page and show page both use the shared controls', () => {
  for (const [label, src] of [['diary', diary], ['hero', hero]]) {
    for (const name of ['TapToRateRow', 'LocalRatingNote', 'RateItButton']) {
      assert.match(src, new RegExp(`<${name}\\b`), `${label} renders <${name}>`);
    }
  }
  assert.match(diary, /<SeenItLink\b/, 'diary renders <SeenItLink>');
});

// Owner pick "A" (2026-12-10): on the show page, "Seen it" (log a viewing with no
// stars) is a built-in row of the Add to list menu, not a link on the card.
test('show page puts Seen it in the Add to list menu, not on the card', () => {
  assert.doesNotMatch(hero, /<SeenItLink\b/, 'hero no longer renders the Seen it link');
  assert.match(hero, /seenIt=\{showRateButton && !ratePanelOpen \? \{ seen: hasRating, onClick: handleRateIt \}/);
  assert.match(hero, /wantToSee=\{watchlistLabel \? \{ on: onWatchlist, onClick: handleWantToSee, label: watchlistLabel \}/);
  const menu = read('src/components/user/ShowPageAddToListButton.tsx');
  assert.match(menu, /data-testid="add-to-list-seen-it"/);
  assert.match(menu, /Logs a viewing, no stars needed/);
  // .card's `contain: layout` traps the menu's z-50; without z-10 on the hero card the next card covers the open menu.
  assert.match(hero, /className=\{`card relative z-10 /, 'hero card stacks above the next card');
});

test('neither page carries its own copy of the controls', () => {
  assert.doesNotMatch(diary, /Rate this show/, 'diary page has no one-off Rate this show button');
  for (const [label, src] of [['diary', diary], ['hero', hero]]) {
    assert.doesNotMatch(src, /Tap to rate/, `${label} does not inline the Tap to rate row`);
    assert.doesNotMatch(src, /Seen it\? Add without rating/, `${label} does not inline the add-without-rating link`);
    assert.doesNotMatch(src, /data-testid="local-rating-note"/, `${label} does not inline the on-device note`);
  }
});

test('diary page keeps a signed-out rating on the device, not a one-hour draft', () => {
  assert.match(diary, /saveLocalRating\(/);
  assert.match(diary, /return 'saved-local'/);
  assert.doesNotMatch(diary, /return 'auth-gated'/);
  assert.match(diary, /LOCAL_RATINGS_MIGRATED_EVENT/);
});

// Owner 2026-12-06: Want to See was a small link-style button on the diary page. It must be the same
// full-width button as the show page, in the same grid as Rate it (phones: right under the stars).
const watchBtn = read('src/components/user/ShowPageWatchlistButton.tsx');
test('Want to See is the shared full-width button on both pages, in one grid with Rate it', () => {
  assert.match(hero, /<WantToSeeButton\b/, 'hero renders the shared Want to See button');
  assert.doesNotMatch(hero, /onClick=\{handleWantToSee\}\s+className=/, 'hero has no inline Want to See button');
  assert.match(watchBtn, /variant === 'hero'[\s\S]*<WantToSeeButton\b/, 'watchlist component offers the hero variant');
  assert.match(diary, /<ShowPageWatchlistButton\s+variant="hero"/, 'diary uses the hero variant');
  const grid = diary.match(/<div className=\{`grid gap-2[\s\S]*?<RateItButton/);
  assert.ok(grid && /ShowPageWatchlistButton/.test(grid[0]), 'Want to See and Rate it share one grid');
});
