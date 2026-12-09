import { test, expect } from './helpers/test';

/**
 * BRO-6843 / BRO-7615: on the homepage, tapping a row's "Scroll right" arrow
 * fast until the row ends used to drop the extra tap onto the poster under the
 * arrow and open that show. The arrow now swallows taps for a moment after the
 * row stops, then gets out of the way.
 *
 * Desktop only (the arrows are hidden below sm). Local-only (testIgnore unless
 * RUN_UGC_TESTS) because the main CI run targets production, which has the old
 * arrow until this deploys:
 *   RUN_UGC_TESTS=1 TEST_BASE_URL=http://localhost:3000 npx playwright test tests/e2e/scroll-row-arrow.spec.ts --project=chromium
 */
test.use({ viewport: { width: 1280, height: 900 } });

test('a fast extra tap on a row arrow at the end of the row does not open the show under it', async ({ page }) => {
  await page.goto('/', { waitUntil: 'load' });
  const arrow = page.locator('button[aria-label="Scroll right"]:not([disabled])').first();
  await expect(arrow).toBeVisible({ timeout: 20000 });
  await arrow.scrollIntoViewIfNeeded();
  const box = (await arrow.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const handle = await arrow.elementHandle();
  const atEnd = () => handle!.evaluate((el) => el.getAttribute('data-state') !== 'shown');

  let taps = 0;
  for (; taps < 30 && !(await atEnd()); taps++) {
    await page.mouse.click(x, y);
    await page.waitForTimeout(450);
  }
  expect(await atEnd(), 'the row reached its end').toBe(true);
  const url = page.url();

  // The impatient extra taps (PostHog: about 0.5 s apart).
  await page.mouse.click(x, y);
  await page.waitForTimeout(450);
  await page.mouse.click(x, y);
  await page.waitForTimeout(1200);
  expect(page.url()).toBe(url);

  // Once the window has passed, the arrow is out of the way again.
  await expect.poll(() => handle!.evaluate((el) => getComputedStyle(el).visibility)).toBe('hidden');
});

test('a keyboard user who presses the arrow to the end of a row keeps focus on the row arrows', async ({ page }) => {
  await page.goto('/', { waitUntil: 'load' });
  const arrow = page.locator('button[aria-label="Scroll right"]:not([disabled])').first();
  await expect(arrow).toBeVisible({ timeout: 20000 });
  await arrow.scrollIntoViewIfNeeded();
  await arrow.focus();
  const handle = await arrow.elementHandle();
  for (let i = 0; i < 30 && (await handle!.getAttribute('data-state')) === 'shown'; i++) {
    await page.keyboard.press('Enter');
    await page.waitForTimeout(450);
  }
  expect(await handle!.getAttribute('data-state'), 'the row reached its end').not.toBe('shown');
  // Focused and absorbing: never aria-hidden while it holds focus.
  expect(await handle!.getAttribute('aria-hidden')).toBeNull();
  // After the window closes the arrow hides; focus moves to "Scroll left", not <body>.
  await expect.poll(() => handle!.evaluate((el) => getComputedStyle(el).visibility)).toBe('hidden');
  expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('Scroll left');
});

test('a mouse user clicking to the end of a row does not get focus moved to the other arrow', async ({ page }) => {
  await page.goto('/', { waitUntil: 'load' });
  const arrow = page.locator('button[aria-label="Scroll right"]:not([disabled])').first();
  await expect(arrow).toBeVisible({ timeout: 20000 });
  await arrow.scrollIntoViewIfNeeded();
  const box = (await arrow.boundingBox())!;
  const handle = await arrow.elementHandle();
  for (let i = 0; i < 30 && (await handle!.getAttribute('data-state')) === 'shown'; i++) {
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(450);
  }
  await expect.poll(() => handle!.evaluate((el) => getComputedStyle(el).visibility)).toBe('hidden');
  // A later Enter must not scroll the row backwards for a mouse user.
  expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? null)).not.toBe('Scroll left');
});

test('if the row reflows (shrinks) while the arrow is fading, keyboard focus lands on a poster, not the page', async ({ page }) => {
  await page.goto('/', { waitUntil: 'load' });
  const arrow = page.locator('button[aria-label="Scroll right"]:not([disabled])').first();
  await expect(arrow).toBeVisible({ timeout: 20000 });
  await arrow.scrollIntoViewIfNeeded();
  await arrow.focus();
  const handle = await arrow.elementHandle();
  for (let i = 0; i < 30 && (await handle!.getAttribute('data-state')) === 'shown'; i++) {
    await page.keyboard.press('Enter');
    await page.waitForTimeout(450);
  }
  // Within the window, the row reflows so it fits: neither arrow can scroll.
  await handle!.evaluate((el) => {
    const track = el.parentElement!.firstElementChild!;
    while (track.children.length > 1) track.lastElementChild!.remove();
  });
  await expect.poll(() => handle!.evaluate((el) => getComputedStyle(el).visibility)).toBe('hidden');
  expect(await page.evaluate(() => document.activeElement?.tagName)).toBe('A');
});
