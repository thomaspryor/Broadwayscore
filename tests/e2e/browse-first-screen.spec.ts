import { test, expect } from './helpers/test';

/**
 * Browse list pages on a phone: a show is on the first screen (BRO-9598).
 *
 * Owner report (iPhone, /browse/upcoming-off-broadway-shows): the title, a
 * nine-line intro, the count, type pills, a sort row broken onto two lines
 * beside the Critics/Audience switch and a line of instructions filled the
 * whole first screen, so no show was visible. All 61 /browse pages measured
 * the same way on prod before the fix (first card ending at 949px or lower).
 *
 * 390x700 is an iPhone screen with Safari's bars taken off. The source-level
 * guard for the template is tests/unit/browse-first-card-above-fold.test.mjs.
 */

const PAGES = ['upcoming-off-broadway-shows', 'upcoming-broadway-shows', 'best-off-broadway-shows'];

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
