import { test, expect } from './helpers/test';

/**
 * Main content on the first phone screen, page templates other than /browse (BRO-9603).
 *
 * Cousin sweep of tests/e2e/browse-first-screen.spec.ts (BRO-9598). On prod the
 * discount, score, award, gold-list and biz pages opened with a paragraph of
 * intro copy, an explainer box, stat tiles or a caveat note, so the first table
 * row or card started at 650px to 1500px. One URL per fixed template, measured
 * at 390x700 (an iPhone screen with Safari's bars taken off) and at 375x700.
 *
 * Rule: the first row or card is whole on the first screen, no sentence that
 * tells the reader what to tap, no sideways scroll. The intro copy stays in the
 * HTML (SEO), it just follows the content on phones.
 */

type Kind = 'row' | 'card' | 'biz';
const PAGES: Array<{ path: string; kind: Kind }> = [
  { path: '/lotteries', kind: 'row' },
  { path: '/best-value', kind: 'row' },
  { path: '/audience-buzz', kind: 'row' },
  { path: '/award-score', kind: 'row' },
  { path: '/olivier-awards', kind: 'row' },
  { path: '/lists/audience-gold-off-west-end/2026-2027', kind: 'card' },
  { path: '/lists/audience-gold-off-west-end/all-time', kind: 'card' },
  { path: '/biz/biggest-flops', kind: 'biz' },
];

for (const width of [390, 375]) {
  for (const { path, kind } of PAGES) {
    test(`main content is on the first phone screen @mobile: ${path} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 700 });
      const res = await page.goto(path, { waitUntil: 'domcontentloaded' });
      expect(res?.status(), `${path} must load (a skipped page would let the guard pass on nothing)`).toBe(200);
      await page.waitForTimeout(800);

      const m = await page.evaluate((k) => {
        const main = document.querySelector('main') || document.body;
        const bottomOf = (el: Element | null | undefined) => (el ? Math.round(el.getBoundingClientRect().bottom + window.scrollY) : null);
        const visibleTop = (el: Element) => Math.round(el.getBoundingClientRect().top + window.scrollY);
        let firstBottom: number | null = null;
        if (k === 'row') {
          firstBottom = bottomOf(main.querySelector('tbody tr'));
        } else if (k === 'card') {
          const card = [...main.querySelectorAll('a[href^="/show/"]')].find(a => {
            const r = a.getBoundingClientRect();
            return r.width > 150 && r.height > 60;
          });
          firstBottom = bottomOf(card);
        } else {
          // Biz topic pages (TopicPageShell): the sourcing note sits in the footer on
          // phones and the first list row starts right under the title and tagline.
          const note = [...main.querySelectorAll('p')].find(p => /Questions, ideas, requests\?/.test(p.textContent || '') && p.getBoundingClientRect().height > 0);
          const noteTop = note ? visibleTop(note) : null;
          firstBottom = bottomOf(main.querySelector('[data-testid="flop-list"] li'));
          return { firstBottom, noteTop, sideways: document.documentElement.scrollWidth > window.innerWidth + 1, sortHint: false };
        }
        return {
          firstBottom,
          noteTop: null as number | null,
          sideways: document.documentElement.scrollWidth > window.innerWidth + 1,
          sortHint: /Click column headers to sort/i.test(main.innerText || ''),
        };
      }, kind);

      expect(m.firstBottom, 'there is a first row, card or tile to measure').not.toBeNull();
      expect(m.firstBottom as number, 'the whole first row, card or tile fits on a 700px phone screen').toBeLessThanOrEqual(700);
      expect(m.sideways, 'no sideways scroll').toBe(false);
      expect(m.sortHint, 'no line that tells the reader to click headers').toBe(false);
      if (kind === 'biz') {
        // The sourcing caveat is in the footer on phones, far below the first screen.
        expect(m.noteTop === null || m.noteTop > 700, 'the caveat note is not on the first screen').toBe(true);
      }
    });
  }
}
