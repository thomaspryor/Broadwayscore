/**
 * Load the pictures below the fold before a tall screenshot. The site loads them on scroll, so a full-page shot showed
 * blank posters and ChatGPT and Gemini reported them as broken (BRO-10228). Never throws; waits at most `ms`.
 * @param {import('playwright').Page} page
 */
export async function loadAllImages(page, ms = 8000) {
  try {
    await page.evaluate((limit) => {
      const imgs = [...document.images];
      for (const i of imgs) if (i.loading === 'lazy') i.loading = 'eager';
      const done = Promise.all(imgs.map((i) => (i.complete ? null : new Promise((r) => { i.addEventListener('load', r); i.addEventListener('error', r); }))));
      return Promise.race([done.then(() => null), new Promise((r) => { setTimeout(r, limit); })]);
    }, ms);
    await page.waitForTimeout(400); // fade-ins
  } catch { /* the page moved on; the screenshot is still taken */ }
}
