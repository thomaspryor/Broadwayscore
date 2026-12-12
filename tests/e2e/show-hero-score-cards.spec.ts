import { test, expect } from './helpers/test';
import { assertTextInsideBoxes, assertNoHorizontalOverflow } from './helpers/layout-assertions';

/**
 * Show hero score containment (BRO-4525, BRO-8977). Phones now show separate
 * critic and audience rows; sm through lg still uses side-by-side cards.
 * Check both layouts and their breakpoint edges. Schmigadoon exercises the
 * long "Recommended" verdict and an audience grade.
 *
 * Skips while the redesign is off on the target (it was demo-only before the
 * soft launch); runs against prod in test.yml once it ships there.
 */
const SHOW = '/show/schmigadoon';

for (const width of [320, 360, 390, 639, 640, 1023]) {
  test.describe(`hero score cards at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 } });

    test('labels and counts stay inside both cards', async ({ page }) => {
      await page.goto(SHOW, { waitUntil: 'domcontentloaded' });
      // Wait for either hero before deciding which layout this deployment runs.
      const hero = page.getByTestId('show-hero-redesign');
      const legacyHero = page.getByTestId('show-header-card');
      await expect(hero.or(legacyHero).first()).toBeVisible();
      test.skip(await legacyHero.isVisible(), 'show page redesign is not enabled on this deployment');

      const cards = hero.locator('a[href="#critic-reviews"], a[href="#audience"]').filter({ visible: true });
      await expect(cards.first()).toBeVisible();
      await expect(cards, 'expected one visible critic score and one audience grade').toHaveCount(2);
      const critic = hero.locator('a[href="#critic-reviews"]').filter({ visible: true });
      const audience = hero.locator('a[href="#audience"]').filter({ visible: true });
      // The phone row says "Based on N reviews"; tablet cards say "N critic
      // reviews". Require a count without pinning the layout's wording.
      await expect(critic).toContainText(/\b\d[\d,]* (?:critic )?reviews?\b/i, { useInnerText: true });
      await expect(audience).toContainText(/\b\d[\d,]* (?:audience reviews|ratings)\b/i, { useInnerText: true });
      await page.evaluate(() => document.fonts.ready);

      await assertTextInsideBoxes(cards);
      await assertNoHorizontalOverflow(page);
    });
  });
}
