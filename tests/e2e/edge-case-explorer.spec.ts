import { test, expect } from './helpers/test';
import { type Page } from '@playwright/test';
import { installFakeSupabase, newFakeBackend, signInFake, SUPABASE_URL, USER_ID, type FakeBackend } from './helpers/fake-supabase';

/**
 * Edge-case explorer (BRO-9790): interrupted saves, repeated submissions and
 * re-runs on the signed-in write flows, against an in-memory Supabase. Each
 * test reproduces a failure seen in production data (duplicate rating rows:
 * 44 groups across 8 accounts as of Dec 22, 2026) and asserts what the page
 * actually wrote.
 *
 * Needs a build with NEXT_PUBLIC_SUPABASE_URL set (any value: every request to
 * it is answered locally). UGC-only, like welcome-setup.spec.ts:
 *   RUN_UGC_TESTS=1 TEST_BASE_URL=http://localhost:3111 npx playwright test tests/e2e/edge-case-explorer.spec.ts --project=chromium
 */

test.skip(!SUPABASE_URL, 'needs NEXT_PUBLIC_SUPABASE_URL in the build');

async function setup(page: Page): Promise<FakeBackend> {
  const be = newFakeBackend();
  await signInFake(page);
  await installFakeSupabase(page, be);
  return be;
}

const reviews = (be: FakeBackend) => be.tables.reviews.filter(r => r.user_id === USER_ID);

// Closed productions with fixed dates, so the matcher never drifts.
const mezzFile = (entries: { name: string; date: string; rating: number; theater?: string }[]) => ({
  name: 'mezz-export.json',
  mimeType: 'application/json',
  buffer: Buffer.from(JSON.stringify({
    appVersion: 'e2e-fixture',
    data: {
      diaryEntries: entries.map((e, i) => ({
        show: { name: e.name, id: `fx${i}` }, rating: e.rating, date: e.date, review: null,
        ...(e.theater ? { production: { theater: { name: e.theater } } } : {}),
      })),
      lists: [],
    },
  })),
});

async function runWebImport(page: Page, file: ReturnType<typeof mezzFile>) {
  await page.getByText('Import from Show Score, Mezzanine or Theatr').first().click();
  await page.locator('input[type="file"][accept=".json"]').setInputFiles(file);
  await expect(page.getByRole('heading', { name: 'Review Import' })).toBeVisible({ timeout: 60_000 });
  const importBtn = page.getByRole('button', { name: /^Import \d+ Shows?$/ });
  if (await importBtn.count() === 0 || await importBtn.isDisabled()) return false;
  await importBtn.click();
  await expect(page.getByText(/Import complete|imported/i).first()).toBeVisible({ timeout: 60_000 });
  return true;
}

test.describe('web import', () => {
  test('the same viewing listed twice in one file imports once', async ({ page }) => {
    const be = await setup(page);
    await page.goto('/my-shows');
    await runWebImport(page, mezzFile([
      { name: 'Come From Away', date: '2019-03-02', rating: 4, theater: 'Gerald Schoenfeld Theatre' },
      { name: 'Come From Away', date: '2019-03-02', rating: 4, theater: 'Gerald Schoenfeld Theatre' },
    ]));
    expect(reviews(be)).toHaveLength(1);
  });

  test('importing the same file again adds nothing', async ({ page }) => {
    const be = await setup(page);
    const file = mezzFile([
      { name: 'Come From Away', date: '2019-03-02', rating: 4, theater: 'Gerald Schoenfeld Theatre' },
      { name: 'Hadestown', date: '2019-06-01', rating: 4.5, theater: 'Walter Kerr Theatre' },
    ]);
    await page.goto('/my-shows');
    await runWebImport(page, file);
    expect(reviews(be)).toHaveLength(2);
    await page.goto('/my-shows');
    await runWebImport(page, file);
    expect(reviews(be)).toHaveLength(2);
  });

  test('a lost response mid-import does not double rows on the next import', async ({ page }) => {
    const be = await setup(page);
    const file = mezzFile([
      { name: 'Come From Away', date: '2019-03-02', rating: 4, theater: 'Gerald Schoenfeld Theatre' },
      { name: 'Hadestown', date: '2019-06-01', rating: 4.5, theater: 'Walter Kerr Theatre' },
    ]);
    be.dropResponse.reviews = 1; // first row lands, its response is lost
    await page.goto('/my-shows');
    await runWebImport(page, file);
    await page.goto('/my-shows');
    await runWebImport(page, file);
    expect(reviews(be)).toHaveLength(2);
  });
});

test.describe('show page rating', () => {
  const SHOW_URL = '/show/come-from-away';

  async function openEditor(page: Page) {
    await page.setViewportSize({ width: 1280, height: 900 });
    // The signed-in rating read means the session has restored; clicking Save
    // before it gets "Still restoring your session" instead of a save.
    const ratingRead = page.waitForRequest(r => r.url().includes('/rest/v1/reviews'), { timeout: 60_000 });
    await page.goto(SHOW_URL);
    await ratingRead;
    await page.getByRole('button', { name: 'Rate it' }).first().click();
    const editor = page.locator('[data-testid="rating-editor"]');
    await expect(editor).toBeVisible({ timeout: 30_000 });
    await editor.getByRole('button', { name: '4 stars' }).click();
    return editor;
  }

  test('a save whose response is lost, then Retry, keeps one rating', async ({ page }) => {
    const be = await setup(page);
    const editor = await openEditor(page);
    be.dropResponse.reviews = 1;
    await editor.getByRole('button', { name: /^save$/i }).click();
    const retry = editor.getByRole('button', { name: /^retry$/i });
    await expect(retry).toBeVisible({ timeout: 15_000 });
    await retry.click();
    await expect(editor).not.toBeVisible({ timeout: 15_000 });
    expect(reviews(be)).toHaveLength(1);
  });

  test('double-clicking Save keeps one rating', async ({ page }) => {
    const be = await setup(page);
    const editor = await openEditor(page);
    await editor.getByRole('button', { name: /^save$/i }).dblclick();
    await expect(editor).not.toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(1000);
    expect(reviews(be)).toHaveLength(1);
  });

  test('a rating saved in another tab, then saved again in a stale tab, keeps one rating', async ({ page, context }) => {
    const be = await setup(page);
    const other = await context.newPage();
    await installFakeSupabase(other, be);
    const editorA = await openEditor(page);
    await other.setViewportSize({ width: 1280, height: 900 });
    await other.goto(SHOW_URL);
    await other.getByRole('button', { name: 'Rate it' }).first().click();
    const editorB = other.locator('[data-testid="rating-editor"]');
    await expect(editorB).toBeVisible({ timeout: 30_000 });
    await editorB.getByRole('button', { name: '4 stars' }).click();
    await editorA.getByRole('button', { name: /^save$/i }).click();
    await expect(editorA).not.toBeVisible({ timeout: 15_000 });
    await editorB.getByRole('button', { name: /^save$/i }).click();
    await expect(editorB).not.toBeVisible({ timeout: 15_000 });
    expect(reviews(be)).toHaveLength(1);
  });
});

test.describe('diary page rating', () => {
  // A diary-only production (not in the scored catalog): same editor, its own save handler.
  const DIARY_URL = '/diary-show/newsies-us-regional-mz1WVaw6Oz?rate=1&stars=4';

  test('a save whose response is lost, then Retry, keeps one rating', async ({ page }) => {
    const be = await setup(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    const ratingRead = page.waitForRequest(r => r.url().includes('/rest/v1/reviews'), { timeout: 60_000 });
    await page.goto(DIARY_URL);
    await ratingRead;
    const editor = page.locator('[data-testid="rating-editor"]');
    await expect(editor).toBeVisible({ timeout: 30_000 });
    be.dropResponse.reviews = 1;
    await editor.getByRole('button', { name: /^save$/i }).click();
    const retry = editor.getByRole('button', { name: /^retry$/i });
    await expect(retry).toBeVisible({ timeout: 15_000 });
    await retry.click();
    await expect(editor).not.toBeVisible({ timeout: 15_000 });
    expect(reviews(be)).toHaveLength(1);
    expect(reviews(be)[0].show_id).toBe('newsies-us-regional-mz1WVaw6Oz');
  });
});

test.describe('a show no catalog has (BRO-10232)', () => {
  const ownRows = (be: FakeBackend) => be.tables.user_own_shows ?? [];

  async function openSheet(page: Page, trigger: string, query: string) {
    await page.route('**/functions/v1/mezzanine-search', route => route.fulfill({
      status: 200, contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' },
      body: JSON.stringify({ ok: true, candidates: [] }),
    }));
    await page.getByRole('button', { name: trigger }).click();
    await page.getByPlaceholder(/^Search to/).fill(query);
    await page.getByRole('button', { name: /Search the wider theater catalog/ }).click();
    await page.getByTestId('add-own-show').click();
    await expect(page.getByTestId('own-show-title')).toHaveValue(query);
  }

  test('added by hand, rated, renamed, and kept out of the public tables', async ({ page }) => {
    const be = await setup(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/my-shows');
    await openSheet(page, 'Add a show to Seen', 'Our Town at Northwood');
    const sheet = page.getByTestId('own-show-sheet');
    await page.getByTestId('own-show-venue').fill('Northwood High School');

    // A failed save keeps the sheet and what was typed.
    be.failNext.user_own_shows = 1;
    await sheet.getByRole('button', { name: 'Continue to rating' }).click();
    await expect(sheet.getByRole('alert')).toBeVisible();
    await expect(page.getByTestId('own-show-venue')).toHaveValue('Northwood High School');
    await sheet.getByRole('button', { name: 'Continue to rating' }).click();

    const editor = page.locator('[data-testid="rating-editor"]');
    await expect(editor).toBeVisible({ timeout: 30_000 });
    await editor.getByRole('button', { name: '4 stars' }).click();
    await editor.getByRole('button', { name: /^save$/i }).click();
    await expect(editor).not.toBeVisible({ timeout: 15_000 });
    expect(ownRows(be)).toHaveLength(1);
    const id = ownRows(be)[0].id as string;
    expect(reviews(be).map(r => r.show_id)).toEqual([id]);
    expect(be.writes.filter(w => w.table === 'user_show_stubs')).toHaveLength(0);

    // Fresh load: the name comes back from the private table, and the page opens.
    await page.goto('/my-shows');
    await page.getByRole('link', { name: 'View Our Town at Northwood' }).first().click();
    await expect(page.getByText('You added this show. Only you can see it.')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("critic reviews for this production")).toHaveCount(0);
    await page.getByTestId('edit-own-show').click();
    await page.getByTestId('own-show-title').fill('Our Town');
    await sheet.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('heading', { name: 'Our Town', exact: true })).toBeVisible();
    expect(ownRows(be)[0].title).toBe('Our Town');

    // A second visit: the search knows it, so it isn't typed in again.
    await page.goto('/my-shows');
    await expect(page.getByRole('link', { name: 'View Our Town' }).first()).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: 'Add a show to Seen' }).click();
    await page.getByPlaceholder(/^Search to/).fill('our tow');
    await page.getByRole('button', { name: /Our Town.*Northwood High School/ }).click();
    await expect(editor).toBeVisible({ timeout: 30_000 });
    await expect(editor).toContainText('Our Town');
    expect(ownRows(be)).toHaveLength(1);
  });

  test('adding the same show again on To See reuses it', async ({ page }) => {
    const be = await setup(page);
    be.tables.user_own_shows = [{ id: 'own-1b4e28ba-2fa1-41d2-883f-0016d3cca427', user_id: USER_ID, title: 'Zzyzx Follies', venue: null, city: null }];
    await page.goto('/my-shows?tab=watchlist');
    await openSheet(page, 'Add to To See', 'zzyzx follies');
    await page.getByTestId('own-show-sheet').getByRole('button', { name: 'Add to To See' }).click();
    await expect(page.getByTestId('just-added-prompt')).toContainText('Zzyzx Follies');
    expect(ownRows(be)).toHaveLength(1);
    expect(be.tables.watchlist.map(r => r.show_id)).toEqual(['own-1b4e28ba-2fa1-41d2-883f-0016d3cca427']);
  });

  test("someone else's hand-added show page shows nothing", async ({ page }) => {
    await setup(page);
    await page.goto('/diary-show/own-1b4e28ba-2fa1-41d2-883f-0016d3cca427');
    await expect(page.getByRole('heading', { name: 'Show not found' })).toBeVisible({ timeout: 30_000 });
  });
});
