import { test, expect } from './helpers/test';

/**
 * Browse list pages on a phone: a show is on the first screen (BRO-9598).
 *
 * Owner report (iPhone, /browse/upcoming-off-broadway-shows): the title, a
 * nine-line intro, the count, type pills, a sort row broken onto two lines
 * beside the Critics/Audience switch and a line of instructions filled the
 * whole first screen, so no show was visible. Every /browse page measured on
 * prod before the fix had its first card ending below the first screen (949px
 * or lower). This spec measures one page of each layout the template has.
 *
 * 390x700 is an iPhone screen with Safari's bars taken off. The source-level
 * guard for the template is tests/unit/browse-first-card-above-fold.test.mjs.
 */

// Plain lists: the first list card must fit on the first screen.
const PAGES = ['upcoming-off-broadway-shows', 'upcoming-broadway-shows', 'best-off-broadway-shows'];
// Hub pages put a poster shelf above the controls (and add a city or status
// row), so there the first screen must show a whole shelf poster. beyond-london
// is behind the regional flag: a local build without the flag 404s it and is skipped.
const HUB_PAGES = ['broadway-national-tours', 'beyond-london'];

for (const slug of HUB_PAGES) {
  test(`a show is on the first phone screen @mobile: ${slug}`, async ({ page, baseURL }) => {
    await page.setViewportSize({ width: 390, height: 700 });
    const res = await page.goto(`/browse/${slug}`, { waitUntil: 'domcontentloaded' });
    // The live site has the regional flag on, so a 404 there is a real failure;
    // only a local or CI build without the flag may skip.
    const live = /broadwayscorecard\.com/.test(baseURL || '');
    test.skip(!live && res?.status() === 404 && slug === 'beyond-london', 'regional flag is off in this build');
    expect(res?.status(), `${slug} must load`).toBe(200);
    await page.waitForTimeout(800);

    const m = await page.evaluate(() => {
      const main = document.querySelector('main') || document.body;
      const shows = [...main.querySelectorAll('a[href^="/show/"]')]
        .map(a => a.getBoundingClientRect())
        .filter(r => r.width > 60 && r.height > 60);
      const sort = document.querySelector('[aria-label="Sort shows"]');
      return {
        shows: shows.length,
        wholeOnFirstScreen: shows.filter(r => r.top >= 0 && r.bottom + window.scrollY <= 700 && r.left >= 0 && r.right <= window.innerWidth).length,
        sortRows: sort
          ? new Set([...sort.querySelectorAll('button')].map(b => Math.round(b.getBoundingClientRect().top))).size
          : 0,
        sideways: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    });

    expect(m.shows, 'the page lists shows').toBeGreaterThan(0);
    expect(m.wholeOnFirstScreen, 'at least one whole show poster or card on a 390x700 screen').toBeGreaterThan(0);
    expect(m.sortRows, 'sort options stay on one line').toBeLessThanOrEqual(1);
    expect(m.sideways, 'no sideways scroll').toBe(false);
  });
}

for (const slug of PAGES) {
  test(`first show card is on the first phone screen @mobile: ${slug}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 700 });
    const res = await page.goto(`/browse/${slug}`, { waitUntil: 'domcontentloaded' });
    expect(res?.status(), `${slug} must load (a skipped page would let the guard pass on nothing)`).toBe(200);
    await page.waitForTimeout(800);

    const m = await page.evaluate(() => {
      const main = document.querySelector('main') || document.body;
      const cards = [...main.querySelectorAll('a[href^="/show/"]')].filter(a => {
        const r = a.getBoundingClientRect();
        return r.width > 150 && r.height > 60;
      });
      const first = cards[0]?.getBoundingClientRect();
      const sort = document.querySelector('[aria-label="Sort shows"]');
      const sortRows = sort
        ? new Set([...sort.querySelectorAll('button')].map(b => Math.round(b.getBoundingClientRect().top))).size
        : 0;
      return {
        cards: cards.length,
        firstBottom: first ? Math.round(first.bottom + window.scrollY) : null,
        sortRows,
        sideways: document.documentElement.scrollWidth > window.innerWidth + 1,
        instructions: /Tap (a|the) [^.]*ribbon/i.test(main.textContent || ''),
      };
    });

    expect(m.cards, 'the page lists shows').toBeGreaterThan(0);
    expect(m.firstBottom, 'the whole first show card fits on a 390x700 screen').toBeLessThanOrEqual(700);
    expect(m.sortRows, 'sort options stay on one line').toBeLessThanOrEqual(1);
    expect(m.sideways, 'no sideways scroll').toBe(false);
    expect(m.instructions, 'no line of instructions above the list').toBe(false);
  });
}
