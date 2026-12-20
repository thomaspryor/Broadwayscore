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
  // Audience scorecards are show cards, not a table (BRO-9614).
  { path: '/audience-buzz', kind: 'card' },
  { path: '/west-end/audience-buzz', kind: 'card' },
  { path: '/award-score', kind: 'row' },
  { path: '/olivier-awards', kind: 'row' },
  { path: '/discount-tickets', kind: 'row' },
  { path: '/lists/audience-gold-off-west-end/2026-2027', kind: 'card' },
  { path: '/lists/audience-gold-off-west-end/all-time', kind: 'card' },
  { path: '/biz/biggest-flops', kind: 'biz' },
  // New This Week (BRO-9645): a one-line title, then the first section's cards.
  { path: '/browse/new-this-week', kind: 'card' },
];

for (const width of [390, 375, 360]) {
  for (const { path, kind } of PAGES) {
    test(`main content is on the first phone screen @mobile: ${path} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 700 });
      const res = await page.goto(path, { waitUntil: 'domcontentloaded' });
      expect(res?.status(), `${path} must load (a skipped page would let the guard pass on nothing)`).toBe(200);
      await page.waitForTimeout(800);
      // New This Week has no rows in a week with nothing new (title and footer only, noindex): not a layout failure.
      if (path === '/browse/new-this-week') test.skip(await page.locator('[data-testid="new-this-week-heading"]').count() === 0, 'no section has rows this week');

      const m = await page.evaluate((k) => {
        const main = document.querySelector('main') || document.body;
        // A display:none element has a zero rect; treat it as not found so a hidden row cannot pass.
        const bottomOf = (el: Element | null | undefined) => (el && el.getBoundingClientRect().height > 0 ? Math.round(el.getBoundingClientRect().bottom + window.scrollY) : null);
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
          return { firstBottom, clipped: 0, noteTop, sideways: document.documentElement.scrollWidth > window.innerWidth + 1, sortHint: false };
        }
        // Nothing in the first table may reach past its box: no clipped price chip, no column cut off and scrolled inside.
        const table = main.querySelector('table');
        let clipped = 0;
        if (table) {
          const box = table.closest('.overflow-x-auto, .table-sticky-head, .card') || table.parentElement;
          const right = (box as Element).getBoundingClientRect().right;
          clipped = [...table.querySelectorAll('th, td, span, a')].filter(e => {
            const r = e.getBoundingClientRect();
            if (!(r.width > 0 && r.right > right + 1)) return false;
            // A shimmer or glow clipped by its own overflow-hidden parent (the score badge) is not visible, so it is not a cut-off value.
            for (let n = e.parentElement; n && n !== table; n = n.parentElement) {
              if (getComputedStyle(n).overflowX !== 'visible') return false;
            }
            return true;
          }).length;
          if ((box as HTMLElement).scrollWidth > (box as HTMLElement).clientWidth + 1) clipped += 1000;
        }
        return {
          firstBottom,
          clipped,
          noteTop: null as number | null,
          sideways: document.documentElement.scrollWidth > window.innerWidth + 1,
          sortHint: /Click column headers to sort/i.test(main.innerText || ''),
        };
      }, kind);

      expect(m.firstBottom, 'there is a first row, card or tile to measure').not.toBeNull();
      expect(m.firstBottom as number, 'the whole first row, card or tile fits on a 700px phone screen').toBeLessThanOrEqual(700);
      expect(m.sideways, 'no sideways scroll').toBe(false);
      expect(m.clipped, 'nothing in the first table is wider than its box (no clipped price or score)').toBe(0);
      expect(m.sortHint, 'no line that tells the reader to click headers').toBe(false);
      if (kind === 'biz') {
        // The sourcing caveat is in the footer on phones, far below the first screen.
        expect(m.noteTop, 'the caveat note is still on the page (footer)').not.toBeNull();
        expect(m.noteTop as number, 'the caveat note is not on the first screen').toBeGreaterThan(700);
      }
    });
  }
}

// From sm up nothing moves: the intro copy still comes before the table (BRO-9603).
for (const path of ['/lotteries', '/best-value', '/award-score', '/olivier-awards']) {
  test(`intro copy stays above the table on desktop: ${path}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const res = await page.goto(path, { waitUntil: 'domcontentloaded' });
    expect(res?.status()).toBe(200);
    await page.waitForTimeout(500);
    const m = await page.evaluate(() => {
      const main = document.querySelector('main') || document.body;
      const p = main.querySelector('h1 ~ div p, h1 ~ p');
      const row = main.querySelector('tbody tr');
      return { p: p ? p.getBoundingClientRect().top : null, row: row ? row.getBoundingClientRect().top : null };
    });
    expect(m.p).not.toBeNull();
    expect(m.row).not.toBeNull();
    expect(m.p as number, 'intro is above the first table row on desktop').toBeLessThan(m.row as number);
  });
}

// Audience scorecards use the same show card as every other list: a poster on
// every row and the square audience grade, not a text table with a grade pill (BRO-9614).
for (const path of ['/audience-buzz', '/west-end/audience-buzz']) {
  test(`audience scorecard rows are show cards with posters and the square grade @mobile: ${path}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 700 });
    const res = await page.goto(path, { waitUntil: 'domcontentloaded' });
    expect(res?.status()).toBe(200);
    await page.waitForTimeout(800);
    const m = await page.evaluate(() => {
      const list = document.querySelector('[data-testid="audience-scorecard-list"]');
      const cards = list ? [...list.querySelectorAll('a[href^="/show/"]')] : [];
      const grades = cards.map(c => [...c.querySelectorAll('div')].find(d => /^(A\+|A-|A|B\+|B-|B|C\+|C-|C|D|F)$/.test((d.textContent || '').trim()) && d.children.length === 0));
      const square = grades.filter(g => { if (!g) return false; const r = g.getBoundingClientRect(); return Math.abs(r.width - r.height) <= 1 && r.width >= 44; }).length;
      return {
        cards: cards.length,
        posters: cards.filter(c => c.querySelector('img')).length,
        square,
        tables: list ? list.querySelectorAll('table').length : -1,
        sideways: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    });
    expect(m.cards, 'the ranked list has rows').toBeGreaterThan(10);
    expect(m.posters, 'every row has a poster').toBe(m.cards);
    expect(m.square, 'every row shows the square audience grade').toBe(m.cards);
    expect(m.tables, 'no table inside the list').toBe(0);
    expect(m.sideways, 'no sideways scroll').toBe(false);
  });
}

// New This Week (BRO-9645): small uppercase section headings, standard show
// cards, no instruction text, and the SEO copy and counts after the last card.
for (const width of [390, 1280]) {
  test(`new this week: headings, cards and footer copy in order at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    const res = await page.goto('/browse/new-this-week', { waitUntil: 'domcontentloaded' });
    expect(res?.status()).toBe(200);
    await page.waitForTimeout(800);
    const m = await page.evaluate(() => {
      const main = document.querySelector('main') || document.body;
      const headings = [...main.querySelectorAll('[data-testid="new-this-week-heading"]')];
      const cards = [...main.querySelectorAll('a[href^="/show/"]')].filter(a => a.getBoundingClientRect().width > 150 && a.getBoundingClientRect().height > 60);
      const h1 = main.querySelector('h1');
      const footer = [...main.querySelectorAll('p')].filter(p => /What changed in New York theater/.test(p.textContent || ''))[0];
      const firstSectionTop = headings[0]?.getBoundingClientRect().top ?? 0;
      const lastCardBottom = cards.length ? cards[cards.length - 1].getBoundingClientRect().bottom : 0;
      return {
        headings: headings.length,
        cards: cards.length,
        h1Text: h1?.textContent?.trim(),
        // Nothing but the title (and breadcrumb) sits between the title and the first section heading.
        betweenTitleAndFirstHeading: h1 && headings[0] ? [...main.querySelectorAll('p')].filter(p => p.getBoundingClientRect().top > h1.getBoundingClientRect().bottom && p.getBoundingClientRect().top < firstSectionTop).length : -1,
        headingStyle: headings.every(h => getComputedStyle(h).textTransform === 'uppercase' && parseFloat(getComputedStyle(h).fontSize) <= 13),
        footerAfterCards: !!footer && footer.getBoundingClientRect().top >= lastCardBottom,
        instructions: /\b(tap|click|swipe|scroll)\b/i.test(main.innerText || ''),
        sideways: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    });
    expect(m.h1Text).toBe('New This Week');
    // A week with nothing to list renders the title and footer only (and is noindex): not a code failure.
    test.skip(m.headings === 0, 'no section has rows this week');
    expect(m.headings).toBeGreaterThan(0);
    expect(m.cards).toBeGreaterThan(0);
    expect(m.betweenTitleAndFirstHeading, 'no intro paragraph above the list').toBe(0);
    expect(m.headingStyle, 'section headings are small uppercase like the day headings').toBe(true);
    expect(m.footerAfterCards, 'SEO copy and counts follow the last card').toBe(true);
    expect(m.instructions, 'no text telling the reader what to do').toBe(false);
    expect(m.sideways).toBe(false);
  });
}
