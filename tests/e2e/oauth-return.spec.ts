import { test, expect } from './helpers/test';
import { type Page } from '@playwright/test';
import { ACCESS_TOKEN, installFakeSupabase, newFakeBackend, SUPABASE_URL } from './helpers/fake-supabase';

/**
 * Google sign-in return (BRO-9806). The page takes tokens from the address only when this browser
 * pressed the Google button. Every request to the backend is answered locally, so it is safe anywhere:
 *   RUN_UGC_TESTS=1 TEST_BASE_URL=http://localhost:3111 npx playwright test tests/e2e/oauth-return.spec.ts --project=chromium
 */
test.skip(!SUPABASE_URL, 'needs NEXT_PUBLIC_SUPABASE_URL in the build');

const HASH = `#access_token=${ACCESS_TOKEN}&refresh_token=r&token_type=bearer&expires_in=86400`;
const session = (page: Page) => page.evaluate(() => localStorage.getItem('bsc_auth'));

test('pressing the Google button and coming back signs the visitor in', async ({ page }) => {
  await installFakeSupabase(page, newFakeBackend());
  await page.route(`${SUPABASE_URL}/auth/v1/authorize**`, (route) => route.fulfill({
    status: 302, headers: { location: new URL(route.request().url()).searchParams.get('redirect_to') + HASH },
  }));
  await page.goto('/my-shows');
  await page.getByRole('button', { name: /google/i }).first().click();
  await expect.poll(() => session(page).catch(() => null), { timeout: 20_000 }).toContain(ACCESS_TOKEN);
  await expect(page).not.toHaveURL(/auth\/(complete|callback)/, { timeout: 20_000 });
});

for (const path of ['/', '/auth/complete']) {
  test(`a link carrying someone else's tokens signs nobody in (${path})`, async ({ page }) => {
    await installFakeSupabase(page, newFakeBackend());
    let asked = 0;
    await page.route(`${SUPABASE_URL}/auth/v1/user**`, (route) => { asked++; return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: '{}' }); });
    await page.goto(path + HASH);
    await page.waitForTimeout(6000);
    expect(await session(page)).toBeNull();
    expect(asked, 'the tokens were never used').toBe(0);
  });
}
