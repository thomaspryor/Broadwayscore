/** Click one control, viewport-diff before/after. Navigation always counts as a visible change. */
async function testControlForDeadness(page, loc) {
  if (await loc.count() === 0) return null;
  // Playwright's :visible (in locateTarget) checks bounding box + CSS
  // visibility but NOT opacity — discoverInteractiveTargets' own filter
  // does. If a future breakpoint duplicate is hidden via opacity:0 instead
  // of display/size collapse, :visible alone would resolve to it again,
  // reproducing the exact false-positive class the :visible fix closed for
  // the display/size case (second-opinion review finding, 2026-07-21).
  const opacity = await loc.evaluate(el => parseFloat(getComputedStyle(el).opacity)).catch(() => 1);
  if (opacity === 0) return null;
  const beforeUrl = page.url();
  // Park the pointer off-element before EITHER screenshot: Playwright's
  // .click() leaves the mouse hovering the target, and hover:scale/shadow
  // styles (btn-primary etc.) make virtually every button "change" on click
  // regardless of whether its handler fired — silently defeating the whole
  // detector (a real dead control masked as "changed" by its own hover
  // state; caught by --selftest, 2026-07-20). 250ms covers the app's
  // standard `transition-all duration-200`.
  await page.mouse.move(0, 0).catch(() => {});
  await page.waitForTimeout(250);
  let before;
  try { before = await page.screenshot({ fullPage: false }); } catch { return null; }
  // A rejected pointer action provides no evidence about the control.
  try { await loc.click({ timeout: 5000 }); } catch { return null; }
  // 1500ms, matching this file's own convention for post-interaction settle
  // waits elsewhere (captureMatrix uses 1200-1500ms after navigations). Live
  // verification runs against the real demo showed the Grid/List view
  // re-render intermittently landing after 600-1000ms under real network/
  // data-fetch load, occasionally misclassifying a working toggle as dead —
  // adversarial review's timing-budget concern, confirmed empirically
  // 2026-07-21 (flagged on ~1-2 of ~60 controls per run, not the same
  // control every run — a genuine timing flake, not a logic bug: DOM
  // inspection confirmed aria-pressed correctly reflects state and only the
  // truly-visible mobile toggle is ever selected as the test target).
  await page.waitForTimeout(1500);
  const afterUrl = page.url();
  if (afterUrl !== beforeUrl) return { dead: false, navigated: true };
  await page.mouse.move(0, 0).catch(() => {});
  await page.waitForTimeout(250);
  let after;
  try { after = await page.screenshot({ fullPage: false }); } catch { return null; }
  // Raw-byte equality as the "pixel diff": two headless screenshots of the
  // same deterministic render, with the pointer parked in the same neutral
  // spot for both, are byte-identical iff nothing painted differently — no
  // pixelmatch dependency needed for a binary "did anything change" check.
  return { dead: before.equals(after) };
}

module.exports = { testControlForDeadness };
