// Open-menu probe (BRO-9113). Visual QA photographs pages with every menu
// closed, so a dropdown that opens UNDER the next card (the show page's
// "Add to list" menu behind the Critic Scorecard) passed review. This opens
// each menu button on the page and checks the menu that appears is on top:
// it samples a grid of points inside the menu and asks the browser what is
// painted there. A point owned by anything else means the menu is covered.
//
// Pure page-side helpers are exported for the self-test
// (scripts/lib/open-menu-probe.test.mjs).

// Menu buttons first (aria-haspopup), then any collapsed toggle (aria-expanded
// false: tier-chip info pop-ups set aria-controls only once open).
export const MENU_BUTTON_SELECTORS = ['button[aria-haspopup]:not([aria-haspopup="false"])', 'button[aria-expanded="false"]'];
export const MENU_SELECTOR = '[data-popover], [role="menu"], [role="listbox"]';
// A few edge points can legitimately land on a border or rounded corner.
export const COVERED_POINT_THRESHOLD = 3;
const MAX_PER_SELECTOR = 8;

// Runs in the page. Returns, for every visible menu not listed in `before`,
// how many of 16 sampled points are painted by something outside it.
export function measureMenusInPage({ menuSelector, beforeIds }) {
  const out = [];
  const menus = [...document.querySelectorAll(menuSelector)];
  menus.forEach((m, idx) => {
    if (beforeIds.includes(m.dataset.__probeId)) return;
    const r = m.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) return;
    let covered = 0; let sampled = 0; const by = [];
    for (let i = 1; i < 5; i++) for (let j = 1; j < 5; j++) {
      const x = r.left + (r.width * i) / 5; const y = r.top + (r.height * j) / 5;
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue; // off screen: not judged
      sampled++;
      const el = document.elementFromPoint(x, y);
      if (el && !m.contains(el)) { covered++; if (by.length < 2) by.push((el.className && el.className.toString().slice(0, 60)) || el.tagName); }
    }
    out.push({ idx, sampled, covered, by, label: (m.getAttribute('aria-label') || m.textContent || '').trim().slice(0, 40) });
  });
  return out;
}

export function isCoveredFinding(m) {
  return m.sampled >= 4 && m.covered >= COVERED_POINT_THRESHOLD;
}

// Runs in Node with a Playwright page already loaded.
export async function probeOpenMenus(page, { path, viewport }) {
  const findings = [];
  const targets = [];
  for (const sel of MENU_BUTTON_SELECTORS) {
    // Element handles, not lazy nth() locators: opening a toggle flips its
    // aria-expanded, which would shift every later index.
    targets.push(...(await page.$$(sel)).slice(0, MAX_PER_SELECTOR));
  }
  // A menu button usually matches both selectors: probe each element once.
  const seen = new Set();
  const unique = [];
  for (const h of targets) {
    const id = await h.evaluate((el) => (el.dataset.__probeBtn = el.dataset.__probeBtn || String(Math.random())));
    if (!seen.has(id)) { seen.add(id); unique.push(h); }
  }
  for (const btn of unique) {
    try {
      if (!(await btn.isVisible())) continue;
      // Skip the site header (its menus sit above the page by design) and the
      // Next.js dev-tools badge, which only exists on a dev server.
      if (await btn.evaluate((el) => !!el.closest('header, nav[aria-label="Main"], nextjs-portal') || /next\.js dev tools/i.test(el.getAttribute('aria-label') || ''))) continue;
      const label = ((await btn.getAttribute('aria-label')) || (await btn.innerText()) || '').trim().slice(0, 40);
      // Instant scroll, then let it settle: the site sets smooth scrolling, and
      // a menu measured mid-scroll reads as covered by the sticky header.
      await btn.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
      await page.waitForTimeout(150);
      // Tag menus already open so only the one this click opens is judged.
      const beforeIds = await page.evaluate((sel) => [...document.querySelectorAll(sel)].map((m, k) => (m.dataset.__probeId = m.dataset.__probeId || `p${Date.now()}_${k}`)), MENU_SELECTOR);
      await btn.click({ timeout: 3000 });
      await page.waitForTimeout(350);
      const measured = await page.evaluate(measureMenusInPage, { menuSelector: MENU_SELECTOR, beforeIds });
      if (process.env.MENU_PROBE_DEBUG) console.error("[menu-probe]", viewport, label, JSON.stringify(measured));
      for (const m of measured) {
        if (isCoveredFinding(m)) findings.push({ path, viewport, button: label, menu: m.label, covered: m.covered, sampled: m.sampled, coveredBy: m.by });
      }
      // Close it again: Escape, then toggle the button if it still says open.
      await page.keyboard.press('Escape').catch(() => {});
      if ((await btn.getAttribute('aria-expanded').catch(() => null)) === 'true') await btn.click({ timeout: 2000 }).catch(() => {});
      // A button that navigated away ends the probe for this page.
      if (!page.url().includes(path.split('?')[0])) break;
    } catch { /* a button that cannot be clicked is not a covered menu */ }
  }
  return findings;
}
