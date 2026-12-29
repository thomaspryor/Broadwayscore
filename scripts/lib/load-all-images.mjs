/**
 * Load the pictures below the fold before a tall screenshot. The site loads them on scroll, so a full-page shot showed
 * blank posters and ChatGPT and Gemini reported them as broken (BRO-10228). Never throws; waits at most `ms`.
 * @param {import('playwright').Page} page
 */
export async function loadAllImages(page, ms = 8000) {
  try {
    await page.evaluate(() => { for (const i of document.images) if (i.loading === 'lazy') i.loading = 'eager'; });
    await page.waitForFunction(() => [...document.images].every((i) => i.complete), null, { timeout: ms }).catch(() => {}); // a stuck image does not hold the shot
    await page.waitForTimeout(400); // fade-ins
  } catch { /* the page moved on; the screenshot is still taken */ }
}
