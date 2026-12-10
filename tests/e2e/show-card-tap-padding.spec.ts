import { test, expect } from './helpers/test';

/**
 * Empty-space guard for show-page cards on phones (owner, 2026-12-10).
 *
 * globals.css gives every <a>/<button> a 44px min-height under 640px. A small
 * text link ("See all award scores", cast "Source", the tier "Counts" key, the
 * "Other Major Awards" row) then renders as a 16px line inside a 44px box, and
 * the extra ~28px shows up as an empty band at card bottoms or between rows.
 * The fix is the `.tap-compact` class (44px touch area via ::before, no layout
 * height). This test fails on any plain-text link or button inside a show-page
 * card that is still inflated that way, whatever caused it.
 *
 * Exempt: controls with their own background, gradient or border (real
 * buttons, where 44px is the design), icon-only controls (no text), and
 * controls whose own or wrapper's negative margins pull the space back (the
 * review sort row, the showtimes "Details" toggle).
 */

const SHOWS = ['just-in-time', 'hamilton'];

for (const slug of SHOWS) {
  test(`no inflated text links in show-page cards @mobile: ${slug}`, async ({ page }) => {
    await page.setViewportSize({ width: 430, height: 932 });
    const res = await page.goto(`/show/${slug}`, { waitUntil: 'networkidle' });
    test.skip(!res || res.status() === 404, `${slug} not in this build`);
    // Lazy cards mount on scroll.
    await page.evaluate(async () => {
      for (let y = 0; y < document.body.scrollHeight; y += 600) {
        window.scrollTo(0, y);
        await new Promise(r => setTimeout(r, 80));
      }
    });
    await page.waitForTimeout(500);

    const offenders = await page.evaluate(() => {
      const out: string[] = [];
      for (const el of Array.from(document.querySelectorAll<HTMLElement>('main section.card a, main section.card button'))) {
        const text = (el.textContent || '').trim();
        if (!text) continue;
        const box = el.getBoundingClientRect();
        if (box.width === 0 || box.height < 40) continue;
        const cs = getComputedStyle(el);
        if (cs.backgroundColor !== 'rgba(0, 0, 0, 0)' || cs.backgroundImage !== 'none' || cs.borderTopWidth !== '0px') continue;
        // Space pulled back with negative margins on the control or a close wrapper.
        const pulledBack = [el, el.parentElement, el.parentElement?.parentElement].some(n => {
          if (!n) return false;
          const s = getComputedStyle(n);
          return parseFloat(s.marginTop) < 0 || parseFloat(s.marginBottom) < 0;
        });
        if (pulledBack) continue;
        const range = document.createRange();
        range.selectNodeContents(el);
        const content = range.getBoundingClientRect().height;
        if (box.height - content >= 16) {
          out.push(`"${text.slice(0, 40)}" is ${Math.round(box.height)}px tall for ${Math.round(content)}px of text`);
        }
      }
      return out;
    });
    expect(offenders, `Add tap-compact to these (see globals.css):\n${offenders.join('\n')}`).toEqual([]);
  });
}
