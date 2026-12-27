import { test, expect } from './helpers/test';

// BRO-9597: on a phone the first show card must be fully on the first screen of every what's-playing page,
// with no explanatory copy above the shows and no sideways scroll. Measured, not eyeballed.
const PAGES = ['', '/monday', '/tuesday', '/wednesday', '/thursday', '/friday', '/saturday', '/sunday', '/tonight'];
const SIZES = [{ width: 390, height: 700 }, { width: 375, height: 700 }, { width: 360, height: 700 }];

for (const viewport of SIZES) {
  test.describe(`${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport, isMobile: true, hasTouch: true });
    for (const p of PAGES) {
      test(`first show card fits on /browse/whats-playing${p}`, async ({ page }) => {
        await page.goto(`/browse/whats-playing${p}`);
        // The day pages also render a plain crawlable link list, so wait for a real card (wide and tall) or the empty state.
        const hasCard = () => [...document.querySelectorAll('main a[href^="/show/"]')].some(e => {
          const r = e.getBoundingClientRect();
          return r.width > 150 && r.height > 60;
        });
        await page.waitForFunction(
          `(${hasCard.toString()})() || /evening performances are posted/.test(document.body.innerText)`,
          undefined,
          { timeout: 20000 },
        );
        // /tonight can legitimately be empty on a dark day; every other page always has shows.
        if (p === '/tonight' && !(await page.evaluate(hasCard))) {
          await expect(page.getByText(/evening performances are posted/)).toBeVisible();
          test.skip(true, 'no evening performances posted tonight');
        }
        const m = await page.evaluate(() => {
          const a = [...document.querySelectorAll('main a[href^="/show/"]')].find(e => {
            const r = e.getBoundingClientRect();
            return r.width > 150 && r.height > 60;
          });
          const r = a?.getBoundingClientRect();
          const intro = [...document.querySelectorAll('main p')].find(e => /best reviewed first/.test(e.textContent || ''));
          return {
            bottom: r ? r.bottom + window.scrollY : null,
            introTop: intro ? intro.getBoundingClientRect().top + window.scrollY : null,
            cardTop: r ? r.top + window.scrollY : null,
            hscroll: document.documentElement.scrollWidth > window.innerWidth,
            instruction: /pick a day|pick any other day|check back closer|choose a day|select a (day|date)|tap a (day|date)/i.test(document.querySelector('main')?.innerText || ''),
          };
        });
        expect(m.bottom, 'first card bottom edge').not.toBeNull();
        expect(m.bottom!).toBeLessThanOrEqual(viewport.height);
        expect(m.introTop, 'intro paragraph found').not.toBeNull();
        expect(m.introTop!, 'intro sits below the list on phones').toBeGreaterThan(m.cardTop!);
        expect(m.hscroll, 'no sideways page scroll').toBe(false);
        expect(m.instruction, 'no instruction text').toBe(false);
      });
    }
  });
}
