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
    expect(res?.status(), `${slug} must load (a skipped page would let the guard pass on nothing)`).toBe(200);
    // Lazy cards mount on scroll.
    await page.evaluate(async () => {
      for (let y = 0; y < document.body.scrollHeight; y += 600) {
        window.scrollTo(0, y);
        await new Promise(r => setTimeout(r, 80));
      }
    });
    await page.waitForTimeout(500);

    const { offenders, inspected, compact } = await page.evaluate(() => {
      const out: string[] = [];
      let inspected = 0;
      // Touch areas (globals.css .tap-compact::before, inset -12px -4px) must not
      // reach another link's text, or the later one steals the tap.
      const rects = Array.from(document.querySelectorAll<HTMLElement>('main .tap-compact'))
        .map(el => ({ el, r: el.getBoundingClientRect() }))
        .filter(({ r }) => r.width > 1 && r.height > 1);
      for (const a of rects) {
        for (const b of rects) {
          if (a.el === b.el || a.el.contains(b.el) || b.el.contains(a.el)) continue;
          const t = { top: a.r.top - 12, bottom: a.r.bottom + 12, left: a.r.left - 4, right: a.r.right + 4 };
          if (t.left < b.r.right && t.right > b.r.left && t.top < b.r.bottom && t.bottom > b.r.top) {
            out.push(`touch area of "${(a.el.textContent || '').trim().slice(0, 30)}" covers "${(b.el.textContent || '').trim().slice(0, 30)}"`);
          }
        }
      }
      for (const el of Array.from(document.querySelectorAll<HTMLElement>('main section.card a, main section.card button'))) {
        const text = (el.textContent || '').trim();
        if (!text) continue;
        inspected++;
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
      return { offenders: out, inspected, compact: rects.length };
    });
    // Guard against passing on nothing: the cards (and their compact links) must have mounted.
    expect(inspected, 'show-page card links found').toBeGreaterThan(5);
    expect(compact, '.tap-compact links found').toBeGreaterThan(2);
    expect(offenders, `Add tap-compact to these (see globals.css):\n${offenders.join('\n')}`).toEqual([]);
  });
}

// Same class on the Award Score list: each show title was a 44px box over an
// 18px line, leaving a band above its badge on 1,300+ rows (2026-12-10).
test('no inflated show-title links on the Award Score list @mobile', async ({ page }) => {
  await page.setViewportSize({ width: 430, height: 932 });
  const res = await page.goto('/award-score', { waitUntil: 'networkidle' });
  expect(res?.status()).toBe(200);
  const heights = await page.$$eval('main a[href^="/show/"]', els => els
    .filter(e => /[A-Za-z]/.test(e.textContent || '') && !e.querySelector('img'))
    .slice(0, 20).map(e => {
      // Box height minus the text's own height, so a 3-line title is fine.
      const r = document.createRange(); r.selectNodeContents(e);
      return Math.round(e.getBoundingClientRect().height - r.getBoundingClientRect().height);
    }));
  expect(heights.length, 'show-title links found').toBeGreaterThan(5);
  expect(heights.filter(h => h >= 16), 'title links still a 44px box: add tap-compact').toEqual([]);
});

// Site-wide: plain brand-colored text links ("See all ->", "All Shows", "How
// scores work ->") are compact on phones through one globals.css rule
// (BRO-9118). Fails if one is a 44px box again, or if two links' touch areas
// (12px above/below, 4px aside) reach each other's text.
const TEXT_LINK_PAGES = ['/biz', '/west-end', '/off-broadway', '/audience-buzz', '/box-office', '/critics'];
for (const path of TEXT_LINK_PAGES) {
  test(`compact brand text links @mobile: ${path}`, async ({ page }) => {
    await page.setViewportSize({ width: 430, height: 932 });
    const res = await page.goto(path, { waitUntil: 'networkidle' });
    expect(res?.status()).toBe(200);
    const { n, problems } = await page.evaluate(() => {
      // Must match the globals.css selector: boxed controls (bg, border,
      // vertical padding) keep the 44px floor and are checked below.
      const not = ':not([class*="min-h-"]):not([class*="bg-"]):not([class*="border"]):not([class*="py-"]):not([class*=" p-"]):not([class^="p-"])';
      const sel = `main .tap-compact, main a.text-brand${not}, main button.text-brand${not}`;
      const els = Array.from(document.querySelectorAll<HTMLElement>(sel))
        .map(el => ({ el, r: el.getBoundingClientRect(), cs: getComputedStyle(el) }))
        .filter(x => x.r.width > 1 && x.r.height > 1);
      const out: string[] = [];
      for (const x of els) {
        if (x.cs.backgroundColor !== 'rgba(0, 0, 0, 0)' || x.cs.borderTopWidth !== '0px') continue;
        const rg = document.createRange();
        rg.selectNodeContents(x.el);
        if (x.r.height >= 40 && x.r.height - rg.getBoundingClientRect().height >= 16) out.push(`"${(x.el.textContent || '').trim().slice(0, 30)}" is ${Math.round(x.r.height)}px tall`);
      }
      for (const a of els) for (const b of els) {
        if (a.el === b.el || a.el.contains(b.el) || b.el.contains(a.el)) continue;
        if (a.r.left - 4 < b.r.right && a.r.right + 4 > b.r.left && a.r.top - 12 < b.r.bottom && a.r.bottom + 12 > b.r.top) {
          out.push(`touch area of "${(a.el.textContent || '').trim().slice(0, 25)}" covers "${(b.el.textContent || '').trim().slice(0, 25)}"`);
        }
      }
      // Boxed brand controls (filter chips, pill CTAs, active tabs) must
      // still get the 44px tap floor on phones.
      for (const el of Array.from(document.querySelectorAll<HTMLElement>('main a.text-brand, main button.text-brand'))) {
        if (el.matches('.tap-compact') || el.matches(`a${not}, button${not}`) || /min-h-/.test(el.className)) continue;
        const cs = getComputedStyle(el), h = el.getBoundingClientRect().height;
        if (cs.display !== 'inline' && h > 1 && h < 43) out.push(`boxed control "${(el.textContent || '').trim().slice(0, 25)}" shrank to ${Math.round(h)}px`);
      }
      return { n: els.length, problems: out };
    });
    expect(n, 'brand text links found').toBeGreaterThan(0);
    expect(problems).toEqual([]);
  });
}
