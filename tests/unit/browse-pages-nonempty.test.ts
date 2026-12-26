// LIVE-DATA-LANE: builds every browse page's list from data/shows.json, data/reviews.json and data/awards.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
/**
 * BRO-9116 class guard: no filtered browse page may list 0 shows.
 *
 * Two pages shipped broken for months without any check noticing:
 *   - tony-nominated-2025 filtered on a 'tony-nominated-2025' show tag that no
 *     show carries, so it always listed 0 shows;
 *   - new-broadway-shows-2025 promised "all the new Broadway shows that opened
 *     in 2025" but kept only status === 'open', so it fell to 4 once the year's
 *     openings closed.
 *
 * This builds every page's list through the real getBrowseList() over the real
 * data the build reads (no copied filter logic, CLAUDE.md §15) and fails on any
 * page with a filter that comes out empty. Every flag-gated market is switched
 * on first so pages hidden by default are checked too.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

// Pages that can be empty for a while without being broken. Each entry says why.
// Keep this short: a page that is empty for good should be fixed or removed, not
// listed here.
const MAY_BE_EMPTY: Record<string, string> = {
  // Broadway League season May 2020 - May 2021: theaters were shut, nothing opened (BRO-9451).
  '2020-2021-broadway-season': 'pandemic season, no openings',
  // Lists shows closing within 120 days; between announcements there can be none.
  'broadway-shows-closing-soon': 'depends on closing announcements',
  // Upcoming pages empty out when every announced show has started previews.
  'upcoming-broadway-shows': 'depends on announcements',
  'upcoming-west-end-shows': 'depends on announcements',
  'upcoming-off-broadway-shows': 'depends on announcements',
  'upcoming-off-west-end-shows': 'depends on announcements',
  // Off-Broadway shows that opened in the last days and are still awaiting reviews.
  'recently-opened-off-broadway': 'only shows inside a short post-opening window',
};

// Feature flags read at import, so set them before loading the modules.
const FLAGS = ['westEnd', 'offBroadway', 'regional', 'tour', 'commercial'];
const current = (process.env.NEXT_PUBLIC_FEATURES || '').split(',').map((s) => s.trim()).filter(Boolean);
process.env.NEXT_PUBLIC_FEATURES = Array.from(new Set([...current, ...FLAGS])).join(',');

test('six list pages omit the invisible FAQ and keep their other structured data (BRO-9971)', async () => {
  const pages = {
    browse: (await import('../../src/app/browse/[slug]/page')).default,
    best: (await import('../../src/app/best/[category]/page')).default,
    guides: (await import('../../src/app/guides/[slug]/page')).default,
  };
  const cases = [
    ['best', 'highest-rated'],
    ['browse', 'best-off-broadway-shows'],
    ['browse', 'best-west-end-musicals'],
    ['browse', 'broadway-ticket-prices'],
    ['browse', 'broadway-shows-for-teens'],
    ['guides', 'best-broadway-shows-for-teens'],
  ] as const;
  for (const [section, slug] of cases) {
    const page = await pages[section]({ params: Promise.resolve({ slug, category: slug }) });
    const scripts = page.props.children.filter((child: React.ReactElement<{ type?: string }> | null) =>
      child?.type === 'script' && child.props.type === 'application/ld+json');
    const nodes = scripts.flatMap((script: React.ReactElement<{ dangerouslySetInnerHTML: { __html: string } }>) =>
      JSON.parse(script.props.dangerouslySetInnerHTML.__html));
    const types = nodes.map((node: { '@type': string }) => node['@type']);
    assert.ok(types.includes('BreadcrumbList'), slug);
    assert.ok(types.includes('ItemList'), slug);
    assert.ok(!types.includes('FAQPage'), slug);
  }
});

test('every browse page with a filter lists at least one show (BRO-9116)', async () => {
  const { BROWSE_PAGES } = await import('../../src/config/browse-pages');
  const { getAllBrowseSlugs, getBrowseList } = await import('../../src/lib/data-core');

  const slugs = getAllBrowseSlugs();
  assert.ok(slugs.length > 50, `expected the full browse page set, got ${slugs.length} slugs`);

  const empty: string[] = [];
  let checked = 0;
  for (const slug of slugs) {
    const config = BROWSE_PAGES[slug];
    if (!config.filter && !config.dataFilter) continue;
    if (slug in MAY_BE_EMPTY) continue;
    checked++;
    const list = getBrowseList(slug);
    assert.ok(list, `getBrowseList('${slug}') returned undefined`);
    if (list.shows.length === 0) empty.push(slug);
  }

  assert.ok(checked > 50, `expected to check most pages, checked ${checked}`);
  assert.deepEqual(empty, [], `browse pages listing 0 shows: ${empty.join(', ')}. Fix the filter (a tag nobody has? a status filter on a page that promises every show?) or, if the page is legitimately empty at times, add it to MAY_BE_EMPTY with the reason.`);
});

test('MAY_BE_EMPTY names only real browse pages', async () => {
  const { BROWSE_PAGES } = await import('../../src/config/browse-pages');
  const stale = Object.keys(MAY_BE_EMPTY).filter((slug) => !BROWSE_PAGES[slug]);
  assert.deepEqual(stale, [], 'allowlisted slugs with no browse page');
});

test('the two BRO-9116 pages list what their titles promise', async () => {
  const { getBrowseList } = await import('../../src/lib/data-core');
  const { getShowAwards } = await import('../../src/lib/data-awards');

  const new2025 = getBrowseList('new-broadway-shows-2025');
  assert.ok(new2025);
  // "All the new Broadway shows that opened in 2025": closed shows stay listed.
  assert.ok(new2025.shows.some((s) => s.status === 'closed'), 'no closed 2025 opening listed');
  for (const s of new2025.shows) {
    assert.equal(s.category, 'broadway', `${s.id} is not a Broadway show`);
    assert.equal(s.openingDate?.slice(0, 4), '2025', `${s.id} did not open in 2025`);
  }

  const tony = getBrowseList('tony-nominated-2025');
  assert.ok(tony);
  for (const s of tony.shows) {
    const t = getShowAwards(s.id)?.tony;
    assert.equal(t?.season, '2024-25', `${s.id} is not in the 2025 (78th) Tony season`);
    assert.ok((t?.nominations ?? 0) > 0 || (t?.wins?.length ?? 0) > 0, `${s.id} has no 2025 Tony nomination`);
    assert.equal(s.status, 'open', `${s.id} is not still playing`);
  }

  // Completeness, from fixed facts rather than the page's own filter: these
  // shows opened on Broadway in 2025 (some since closed) and must all be listed.
  const KNOWN_2025_OPENINGS = [
    'all-out-2025', 'marjorie-prime-2025', 'chess-2025',
    'just-in-time-2025', 'operation-mincemeat-2025', 'buena-vista-social-club-2025',
  ];
  const new2025Ids = new Set(new2025.shows.map((s) => s.id));
  for (const id of KNOWN_2025_OPENINGS) assert.ok(new2025Ids.has(id), `${id} missing from new-broadway-shows-2025`);

  // 2025 (78th) Tony nominees: each one still running must be on the page.
  const KNOWN_2025_TONY_NOMINEES = [
    'oh-mary-2024', 'maybe-happy-ending-2024', 'buena-vista-social-club-2025',
    'just-in-time-2025', 'operation-mincemeat-2025', 'stranger-things-2024',
  ];
  const { getShowById } = await import('../../src/lib/data-core');
  const tonyIds = new Set(tony.shows.map((s) => s.id));
  for (const id of KNOWN_2025_TONY_NOMINEES) {
    if (getShowById(id)?.status !== 'open') continue;
    assert.ok(tonyIds.has(id), `${id} is a running 2025 Tony nominee missing from tony-nominated-2025`);
  }
});

test('no browse page lists an Off-Off-Broadway show without a critic score (BRO-9209)', async () => {
  const { getAllBrowseSlugs, getBrowseList } = await import('../../src/lib/data-core');
  const { displaysCriticScore } = await import('../../src/lib/critic-score-display');
  const leaks: string[] = [];
  for (const slug of getAllBrowseSlugs()) {
    for (const s of getBrowseList(slug)?.shows || []) {
      if ((s as { offOffBroadway?: boolean }).offOffBroadway && !displaysCriticScore(s)) leaks.push(`${slug}:${s.id}`);
    }
  }
  assert.deepEqual(leaks, [], 'unscored Off-Off-Broadway shows belong behind the /off-broadway pill, not on browse pages');
});

test('no show is told "no critic reviews found" while reviews.json holds reviews for it (BRO-9209)', async () => {
  const { getAllShows } = await import('../../src/lib/data-core');
  const { noCriticReviewsExpected } = await import('../../src/lib/review-expectation');
  const fs = await import('node:fs');
  const raw = JSON.parse(fs.readFileSync(new URL('../../data/reviews.json', import.meta.url), 'utf8'));
  const list: Array<{ showId: string }> = Array.isArray(raw) ? raw : raw.reviews;
  const found = new Set(list.map((r) => r.showId));
  const flagged = getAllShows().filter((s) => noCriticReviewsExpected(s as never, s.criticScore?.reviewCount || 0));
  assert.ok(flagged.length > 0, 'expected some shows to carry the no-reviews notice');
  const wrong = flagged.filter((s) => found.has(s.id)).map((s) => s.id);
  assert.deepEqual(wrong, [], `these shows have reviews on file but would say none were found: ${wrong.join(', ')}`);
});
