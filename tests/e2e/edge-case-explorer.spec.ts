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
    await page.getByTestId('star-row').getByRole('button', { name: '3 stars' }).click();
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
    await other.getByTestId('star-row').getByRole('button', { name: '3 stars' }).click();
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
    // Empty catalogs, so "no catalog has it" stays true. The real ones match loosely ("zzyzx follies"
    // finds "Broadway Follies"), and when they finish loading the button below vanishes (BRO-10245).
    for (const file of ['search-shows', 'diary-search']) await page.route(`**/data/${file}.json*`, route => route.fulfill({ json: [] }));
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

  test('stays out of the year picture, which is made to be posted', async ({ page }) => {
    const be = await setup(page);
    await page.clock.setFixedTime(new Date('2026-12-29T17:00:00Z')); // the all-time view offers the picture in December
    const own = 'own-1b4e28ba-2fa1-41d2-883f-0016d3cca427';
    be.tables.user_own_shows = [{ id: own, user_id: USER_ID, title: 'Zzyzx Follies', venue: null, city: null }];
    be.tables.reviews.push(...[own, 'hamilton-2015', 'wicked-2003', 'six-2021'].map((show_id, i) => ({
      id: `r${i}`, user_id: USER_ID, show_id, rating: 5, date_seen: `2026-0${i + 2}-10`, review_text: null, created_at: `2026-0${i + 2}-11T00:00:00.000Z`, updated_at: `2026-0${i + 2}-11T00:00:00.000Z`,
    })));
    await page.goto('/my-shows');
    await expect(page.getByText('Zzyzx Follies').first()).toBeVisible({ timeout: 30_000 });
    await page.goto('/my-shows?tab=stats');
    await page.getByTestId('stats-recap-open').click({ timeout: 30_000 });
    const sheet = page.getByTestId('stats-recap-sheet');
    // Four tied at five stars: the picture offers the three real ones as its top show.
    await expect(sheet.getByText('Your top rating was a tie. Pick your top show:')).toBeVisible();
    await expect(sheet.getByRole('button', { name: /Hamilton/ })).toBeVisible();
    await expect(sheet).not.toContainText('Zzyzx');
  });

  test("someone else's hand-added show page shows nothing", async ({ page }) => {
    await setup(page);
    await page.goto('/diary-show/own-1b4e28ba-2fa1-41d2-883f-0016d3cca427');
    await expect(page.getByRole('heading', { name: 'Show not found' })).toBeVisible({ timeout: 30_000 });
  });
});

test.describe('trip planner (BRO-10206)', () => {
  // The feed is generated and dated, so the test takes a show and day from it rather than naming them.
  async function firstPick(page: Page) {
    const feed = await (await page.request.get('/data/trip/new-york.json')).json();
    const from = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const day = Object.keys(feed.index.days).filter(d => d > from && feed.index.days[d].p.length > 0).sort()[0];
    return { day, showId: feed.index.ids[feed.index.days[day].p[0][0]] as string };
  }

  test('a tapped time is saved, survives a reload, and Undo and a second tap both clear it', async ({ page }) => {
    const be = await setup(page);
    const { day, showId } = await firstPick(page);
    be.tables.watchlist.push({ id: 'w1', user_id: USER_ID, show_id: showId, planned_date: null, time_slot: null, curtain_time: null, created_at: '2026-01-01T00:00:00.000Z' });
    const saved = () => be.tables.watchlist[0].planned_date;
    const url = `/my-shows/trip?city=new-york&from=${day}&to=${day}`;
    await page.goto(url);
    const chip = page.locator('[data-testid="trip-row"] button[aria-pressed]').first();
    await expect(chip).toHaveAttribute('aria-pressed', 'false', { timeout: 60_000 });

    await chip.click();
    await expect.poll(saved).toBe(day);
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect.poll(saved).toBeNull();

    await chip.click();
    await expect.poll(saved).toBe(day);
    await page.goto(url);
    await expect(chip).toHaveAttribute('aria-pressed', 'true', { timeout: 60_000 });
    await chip.click();
    await expect.poll(saved).toBeNull();
    expect(be.tables.watchlist).toHaveLength(1);
  });

  test('a longer trip has a row of days that marks the planned day, and a new pick replaces the message', async ({ page }) => {
    const be = await setup(page);
    const { day, showId } = await firstPick(page);
    be.tables.watchlist.push({ id: 'w1', user_id: USER_ID, show_id: showId, planned_date: null, time_slot: null, curtain_time: null, created_at: '2026-01-01T00:00:00.000Z' });
    const last = new Date(Date.parse(`${day}T12:00:00Z`) + 13 * 86400000).toISOString().slice(0, 10);
    await page.goto(`/my-shows/trip?city=new-york&from=${day}&to=${last}`);
    const days = page.getByTestId('trip-day-jump').getByRole('button');
    await expect(days).toHaveCount(14, { timeout: 60_000 });
    const chips = page.locator('[data-testid="trip-row"] button[aria-pressed]');
    await chips.first().click();
    await expect(days.first()).toHaveAccessibleName(/1 planned/);
    await expect(page.getByText(/^Planned: /)).toBeVisible();
    await chips.last().click();
    await expect(page.getByText(/^Moved: /)).toBeVisible();
    // Well inside the 5 seconds a message stays up on its own.
    await expect(page.getByText(/^Planned: /)).toHaveCount(0, { timeout: 1000 });
    await expect(days.first()).not.toHaveAccessibleName(/planned/);
    // The row stays on screen after a jump to the last day.
    await days.last().click();
    await expect(page.locator('[data-testid="trip-day"]').last()).toBeInViewport();
    await expect(days.last()).toBeInViewport();
    await expect(page.locator('[data-testid="trip-day"] h2').last()).toBeFocused();
  });
});

/**
 * Shows marked as seen with no stars and no date (seen_unrated, BRO-10294).
 * Every screen that asks "have you seen this?" must count them, and deleting
 * a rating must take the mark off wherever it is deleted from.
 */
test.describe('shows marked as seen without stars', () => {
  const mark = (show_id: string) => ({ user_id: USER_ID, show_id, created_at: '2026-01-01T00:00:00.000Z' });

  test('the show page poster says Seen', async ({ page }) => {
    const be = await setup(page);
    be.tables.seen_unrated.push(mark('come-from-away-2017'));
    await page.goto('/show/come-from-away');
    await expect(page.getByTestId('seen-chip').first()).toBeVisible({ timeout: 60_000 });
  });

  test('a critics\' list counts it', async ({ page }) => {
    const be = await setup(page);
    await page.goto('/collections/best-of-2026');
    const top = page.getByTestId('seen-count');
    await expect(top).toContainText(/seen0\/\d+/, { timeout: 60_000 });
    // Mark the whole catalog, so the test holds whatever this year's top ten is.
    const lookup: { id: string }[] = await (await page.request.get('/data/show-lookup.json')).json();
    be.tables.seen_unrated.push(...lookup.map(s => mark(s.id)));
    await page.reload();
    await expect(top).toContainText(/seen[1-9]\d*\/\d+/, { timeout: 60_000 });
  });

  test('deleting the rating on the show page takes the mark off too', async ({ page }) => {
    const be = await setup(page);
    be.tables.seen_unrated.push(mark('come-from-away-2017'));
    be.tables.reviews.push({
      id: '00000000-0000-4000-9000-000000000001', user_id: USER_ID, show_id: 'come-from-away-2017', rating: 4,
      review_text: null, date_seen: '2019-03-02', visibility: 'private', created_at: '2026-01-02T00:00:00.000Z', updated_at: '2026-01-02T00:00:00.000Z',
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/show/come-from-away?edit=1');
    const editor = page.locator('[data-testid="rating-editor"]');
    await editor.getByRole('button', { name: /delete/i }).click({ timeout: 60_000 });
    await editor.getByRole('button', { name: /delete/i }).last().click();
    await expect(editor).not.toBeVisible({ timeout: 15_000 });
    expect(reviews(be)).toHaveLength(0);
    expect(be.tables.seen_unrated).toHaveLength(0);
    await expect(page.getByTestId('seen-chip')).toHaveCount(0);
  });

  test('Stats with nothing logged says the marked shows are known', async ({ page }) => {
    const be = await setup(page);
    be.tables.seen_unrated.push(mark('come-from-away-2017'), mark('hadestown-2019'));
    await page.goto('/my-shows?tab=stats');
    await expect(page.getByTestId('stats-ghost')).toContainText('You have 0, plus 2 marked as seen.', { timeout: 60_000 });
    await expect(page.getByTestId('stats-ghost')).toContainText('Date or rate 3 shows to open your Scorecard');
  });
});
