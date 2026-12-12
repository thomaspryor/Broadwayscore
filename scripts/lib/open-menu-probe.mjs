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
// Buttons actually opened per page (after skipping hidden and header ones).
const MAX_PROBED = 16;

// Runs in the page (self-contained: Playwright ships its source, so no
// helper may be referenced from outside and no eval is used, which a CSP
// without 'unsafe-eval' would block). Mode 'tag': mark every menu already
// painted and return their ids. Mode 'measure': for every painted menu not
// in `beforeIds`, count how many of 16 sampled points something else paints.
// "Painted" skips mounted-but-hidden popovers, fading tooltips and
// pointer-events:none layers, which would otherwise read as fully covered.
export function menusInPage({ menuSelector, beforeIds = [], mode = 'measure' }) {
  const isPainted = (m) => {
    const r = m.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) return false;
    for (let el = m; el && el.nodeType === 1; el = el.parentElement) {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.pointerEvents === 'none' || Number(cs.opacity) < 0.1) return false;
    }
    return true;
  };
  const menus = [...document.querySelectorAll(menuSelector)].filter(isPainted);
  if (mode === 'tag') return menus.map((m, k) => (m.dataset.__probeId = m.dataset.__probeId || `p${Date.now()}_${k}`));
  const out = [];
  menus.forEach((m, idx) => {
    if (beforeIds.includes(m.dataset.__probeId)) return;
    const r = m.getBoundingClientRect();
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
// Same path, ignoring query and hash. A plain includes() was always true for '/'.
export function samePath(url, path) {
  try { return new URL(url).pathname.replace(/\/$/, '') === new URL(path, 'http://x').pathname.replace(/\/$/, ''); } catch { return false; }
}

export async function probeOpenMenus(page, { path, viewport }) {
  const findings = [];
  const targets = [];
  // Signed-in controls (Add to list) mount after auth and lazy chunks settle:
  // at 375px they were missing from a 2.5s wait. Settle first (bounded).
  await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
  const startUrl = page.url();
  for (const sel of MENU_BUTTON_SELECTORS) {
    // Element handles, not lazy nth() locators: opening a toggle flips its
    // aria-expanded, which would shift every later index.
    targets.push(...(await page.$$(sel)));
  }
  // A menu button usually matches both selectors: probe each element once.
  const seen = new Set();
  const unique = [];
  for (const h of targets) {
    const id = await h.evaluate((el) => (el.dataset.__probeBtn = el.dataset.__probeBtn || String(Math.random()))).catch(() => null);
    if (id && !seen.has(id)) { seen.add(id); unique.push(h); }
  }
  let probed = 0;
  for (const btn of unique) {
    if (probed >= MAX_PROBED) break;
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
      // Tag menus already showing so only the one this click opens is judged.
      // Hidden ones stay untagged: a menu that is always mounted and only
      // toggles visibility must still be judged once it opens.
      const beforeIds = await page.evaluate(menusInPage, { menuSelector: MENU_SELECTOR, mode: 'tag' });
      await btn.click({ timeout: 3000 });
      probed++;
      await page.waitForTimeout(350);
      const measured = await page.evaluate(menusInPage, { menuSelector: MENU_SELECTOR, beforeIds });
      if (process.env.MENU_PROBE_DEBUG) console.error("[menu-probe]", viewport, label, JSON.stringify(measured));
      for (const m of measured) {
        if (isCoveredFinding(m)) findings.push({ path, viewport, button: label, menu: m.label, covered: m.covered, sampled: m.sampled, coveredBy: m.by });
      }
      // Close it again: Escape, then toggle the button if it still says open.
      await page.keyboard.press('Escape').catch(() => {});
      if ((await btn.getAttribute('aria-expanded').catch(() => null)) === 'true') await btn.click({ timeout: 2000 }).catch(() => {});
      await page.waitForTimeout(200); // let a closing menu finish fading before the next button
      // A button that navigated away ends the probe for this page.
      if (page.url() !== startUrl && !samePath(page.url(), path)) break;
    } catch (err) { /* a button that cannot be clicked is not a covered menu */ if (process.env.MENU_PROBE_DEBUG) console.error('[menu-probe] skipped:', err?.message?.split('\n')[0]); }
  }
  // Always say how much was tested, so "0 findings" can't hide "0 probed".
  console.error(`[menu-probe] ${path} @ ${viewport}: opened ${probed} menu button(s), ${findings.length} covered`);
  return findings;
}
