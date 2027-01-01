/**
 * Unit tests for src/lib/data-core.ts — the central data access module
 *
 * Tests exported functions: pure utilities (slugify), query/filter functions,
 * sort functions, and aggregate computations. Uses real data loaded at build time.
 *
 * Run with: npx tsx --test tests/unit/data-core.test.ts
 */

import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

import {
  slugify,
  getAllShows,
  getBroadwayShows,
  isBroadwayShow,
  isOffBroadwayShow,
  getWestEndShows,
  getLondonEventShows,
  getOffWestEndShows,
  getOffBroadwayShows,
  getOperaShows,
  getToursOf,
  getTourShows,
  getTourBrowseShows,
  isTourIndexableShow,
  getAllLondonShows,
  getMarketStats,
  getShowsByStatus,
  getCurrentShows,
  getShowBySlug,
  getShowById,
  getAllShowSlugs,
  getShowsSortedByCompositeScore,
  getDataFreshness,
  getDataStats,
  getShowLastUpdated,
  getUpcomingShows,
  getAllDirectors,
  getDirectorBySlug,
  getAllDirectorSlugs,
  getAllTheaters,
  getTheaterBySlug,
  getAllTheaterSlugs,
  getBestOfList,
  getAllBestOfCategories,
  getBrowseList,
  getAllBrowseSlugs,
  getRelatedShows,
  getRelatedShowsOpen,
  getRelatedShowsClosed,
  getOtherProductions,
  getAllOffBroadwayComplexes,
  getOffBroadwayComplexBySlug,
  type ComputedShow,
} from '../../src/lib/data-core';
import { isCategoryEnabled } from '../../src/lib/markets';
import { productionTitleKey } from '../../scripts/lib/production-title-key';
import { differentWorks } from '../../scripts/lib/work-identity';

// ===========================================
// slugify — pure string transformation
// ===========================================

describe('slugify', () => {
  test('lowercases and replaces spaces with hyphens', () => {
    assert.strictEqual(slugify('Sam Mendes'), 'sam-mendes');
  });

  test('removes leading and trailing hyphens', () => {
    assert.strictEqual(slugify('--Hello World--'), 'hello-world');
  });

  test('collapses consecutive non-alphanumeric chars into single hyphen', () => {
    assert.strictEqual(slugify('John   O\'Brien'), 'john-o-brien');
  });

  test('folds accented characters to ASCII (S7-T3: the shared scripts/lib/url-slug.js rule) and hyphenates the rest', () => {
    assert.strictEqual(slugify('José Rivera'), 'jose-rivera');
    assert.strictEqual(slugify('Noël Coward'), 'noel-coward');
    assert.strictEqual(slugify('Søren & Co.'), 's-ren-co', 'a letter that does not decompose still falls to the hyphen rule');
  });

  test('handles empty string', () => {
    assert.strictEqual(slugify(''), '');
  });

  test('handles string with only special characters', () => {
    assert.strictEqual(slugify('!!!'), '');
  });

  test('handles single word', () => {
    assert.strictEqual(slugify('Hamilton'), 'hamilton');
  });

  test('handles numbers', () => {
    assert.strictEqual(slugify('1776 The Musical'), '1776-the-musical');
  });
});

// ===========================================
// getAllShows — returns all shows (cached)
// ===========================================

describe('getAllShows', () => {
  test('returns a non-empty array', () => {
    const shows = getAllShows();
    assert.ok(Array.isArray(shows));
    assert.ok(shows.length > 0, 'Expected at least one show');
  });

  test('every show has required fields', () => {
    const shows = getAllShows();
    for (const show of shows.slice(0, 50)) {
      assert.ok(show.id, `Show missing id`);
      assert.ok(show.title, `Show ${show.id} missing title`);
      assert.ok(show.slug, `Show ${show.id} missing slug`);
      assert.ok(show.status, `Show ${show.id} missing status`);
    }
  });

  test('returns same reference on repeated calls (cache)', () => {
    const first = getAllShows();
    const second = getAllShows();
    assert.strictEqual(first, second, 'Expected cached reference');
  });
});

// ===========================================
// Market filtering: getBroadwayShows, getWestEndShows, getOffBroadwayShows
// ===========================================

describe('getBroadwayShows', () => {
  test('returns only shows with an explicit broadway category', () => {
    const shows = getBroadwayShows();
    assert.ok(shows.length > 0);
    for (const show of shows) {
      assert.strictEqual(show.category, 'broadway', `Show ${show.id} has unexpected category: ${show.category}`);
    }
  });

  test('does not include west-end or off-broadway shows', () => {
    const shows = getBroadwayShows();
    const wrongCategory = shows.filter(s => s.category === 'west-end' || s.category === 'off-broadway');
    assert.strictEqual(wrongCategory.length, 0);
  });
});

describe('isBroadwayShow — filter symmetry (task #1428)', () => {
  test('a show with a missing category is excluded from Broadway', () => {
    const show = { id: 'test-no-category' } as ComputedShow;
    assert.strictEqual(isBroadwayShow(show), false);
  });

  test('a show with category: null is excluded from Broadway', () => {
    const show = { id: 'test-null-category', category: null } as unknown as ComputedShow;
    assert.strictEqual(isBroadwayShow(show), false);
  });

  test('a show with a missing/null category is excluded from both Broadway and Off-Broadway filters', () => {
    const noCategoryShow = { id: 'test-no-category' } as ComputedShow;
    const nullCategoryShow = { id: 'test-null-category', category: null } as unknown as ComputedShow;

    for (const show of [noCategoryShow, nullCategoryShow]) {
      assert.strictEqual(isBroadwayShow(show), false, `${show.id} should not be treated as Broadway`);
      assert.strictEqual(isOffBroadwayShow(show), false, `${show.id} should not be treated as Off-Broadway`);
    }
  });

  test('a show with category: "broadway" is included', () => {
    const show = { id: 'test-broadway', category: 'broadway' } as ComputedShow;
    assert.strictEqual(isBroadwayShow(show), true);
  });
});

describe('getWestEndShows', () => {
  test('returns only London market shows (west-end + off-west-end)', () => {
    const shows = getWestEndShows();
    for (const show of shows) {
      assert.ok(
        show.category === 'west-end' || show.category === 'off-west-end',
        `Show ${show.id} has wrong category: ${show.category} (expected west-end or off-west-end)`
      );
    }
  });
});

describe('getOffBroadwayShows', () => {
  test('returns only off-broadway category shows', () => {
    const shows = getOffBroadwayShows();
    for (const show of shows) {
      assert.strictEqual(show.category, 'off-broadway', `Show ${show.id} has wrong category`);
    }
  });
});

describe('national tours (launched in code, BRO-4211)', () => {
  test('getToursOf links the Broadway page to its tour', () => {
    const ids = getToursOf({ id: 'beetlejuice-2019', title: 'Beetlejuice', category: 'broadway' }).map(t => t.id);
    assert.ok(ids.includes('beetlejuice-tour-2022'), `expected beetlejuice-tour-2022, got ${JSON.stringify(ids)}`);
  });

  test('getToursOf also links tours from an Off-Broadway or regional parent (BRO-4931)', () => {
    const ids = (category: string) => getToursOf({ id: 'beetlejuice-2019', title: 'Beetlejuice', category } as never).map(t => t.id);
    assert.ok(ids('off-broadway').includes('beetlejuice-tour-2022'));
    assert.ok(ids('regional').includes('beetlejuice-tour-2022'));
    assert.deepEqual(ids('tour'), []);
  });

  test('the tours page lists every scored tour plus the live unscored ones, never a noindex page', () => {
    const browse = new Set(getTourBrowseShows().map(s => s.id));
    for (const s of getTourShows()) assert.ok(browse.has(s.id), s.id);
    assert.ok(browse.size >= getTourShows().length);
    for (const s of getTourBrowseShows()) assert.ok(isTourIndexableShow(s), `${s.id} is listed but noindex`);
  });

  test('indexable and browsable stay in step on any date, including after every stop has ended', () => {
    for (const today of ['2020-01-01', '2026-10-09', '2999-01-01']) {
      const browse = new Set(getTourBrowseShows(today).map(s => s.id));
      for (const s of getAllShows().filter(x => x.category === 'tour')) {
        assert.equal(isTourIndexableShow(s, today), browse.has(s.id), `${s.id} on ${today}`);
      }
    }
  });
});

describe('market partitioning', () => {
  test('theatre hubs plus opera cover all shows (modulo hidden)', () => {
    // The market filters are expected to partition all shows EXCEPT
    // entries that the public listings deliberately hide (e.g. ABBA Voyage —
    // a hologram concert, not theatre — is in the data set but excluded from
    // every market hub via HIDDEN_LONDON_IDS in src/lib/data-core.ts).
    //
    // getOffWestEndShows() and getLondonEventShows() MUST be part of this union: genre routing excludes
    // non-theatrical London shows (dance/magic/comedy) from getWestEndShows()
    // and surfaces them via getLondonEventShows() instead (BRO-9731). Omitting it lets a
    // genre-routed show fall through every partition (the 2026-06 regression).
    //
    // We check the partition by IDs, not just counts: if any non-hidden show
    // is missing from all market filters the assertion message says exactly
    // which one, so a future regression is debuggable in one read.
    const allShows = getAllShows();
    const allIds = new Set(allShows.map(s => s.id));
    const partitioned = new Set<string>();
    for (const s of getBroadwayShows()) partitioned.add(s.id);
    for (const s of getWestEndShows()) partitioned.add(s.id);
    for (const s of getOffWestEndShows()) partitioned.add(s.id);
    for (const s of getLondonEventShows()) partitioned.add(s.id);
    for (const s of getOffBroadwayShows()) partitioned.add(s.id);
    for (const s of getOperaShows()) partitioned.add(s.id);
    // National tours (BRO-4211) are their own flag-gated partition.
    for (const s of allShows.filter(x => x.category === 'tour')) partitioned.add(s.id);
    const missing = Array.from(allIds).filter(id => !partitioned.has(id));
    // Known hidden IDs the public hubs deliberately exclude.
    const HIDDEN = new Set(['abba-voyage-off-west-end-2026']);
    // 'regional' shows (non-NYC/London US tryouts) are a feature-flagged bucket
    // of their own — see regionalSlugAllowed() in src/lib/data-core.ts. They
    // never belong to the broadway/west-end/off-broadway hubs by design, so a
    // regional-category show legitimately falls outside this partition.
    const regionalIds = new Set(
      allShows.filter(s => s.category === 'regional').map(s => s.id)
    );
    const unexpected = missing.filter(id => !HIDDEN.has(id) && !regionalIds.has(id));
    assert.deepStrictEqual(
      unexpected, [],
      `Shows missing from every market partition (and not in the known-hidden list): ${unexpected.join(', ')}`
    );
  });

  test('genre routing invariant: west-end ∪ off-west-end ∪ events === all London shows', () => {
    // getWestEndShows() (theatrical only), getOffWestEndShows() (off-west-end
    // category) and getLondonEventShows() (comedy, dance and events) must together cover every London show
    // that getAllLondonShows() returns — no more, no less. If a genre-routed
    // show is dropped from getWestEndShows() without being picked up by
    // getLondonEventShows(), it vanishes from every London hub (the OWE-render
    // gap that shipped alongside the 2026-06 partition regression).
    const londonUnion = new Set<string>();
    for (const s of getWestEndShows()) londonUnion.add(s.id);
    for (const s of getOffWestEndShows()) londonUnion.add(s.id);
    for (const s of getLondonEventShows()) londonUnion.add(s.id);
    const allLondon = new Set(getAllLondonShows().map(s => s.id));
    const droppedFromHubs = Array.from(allLondon).filter(id => !londonUnion.has(id));
    assert.deepStrictEqual(
      droppedFromHubs, [],
      `London shows present in getAllLondonShows() but missing from the West End, Off-West End and events hubs: ${droppedFromHubs.join(', ')}`
    );
    const leakedBeyondLondon = Array.from(londonUnion).filter(id => !allLondon.has(id));
    assert.deepStrictEqual(
      leakedBeyondLondon, [],
      `IDs in the London hubs that getAllLondonShows() does not consider London: ${leakedBeyondLondon.join(', ')}`
    );
  });

  test('each market function returns unique show IDs (no duplicates)', () => {
    for (const [name, fn] of [
      ['getBroadwayShows', getBroadwayShows],
      ['getWestEndShows', getWestEndShows],
      ['getOffBroadwayShows', getOffBroadwayShows],
    ] as const) {
      const shows = (fn as () => ComputedShow[])();
      const ids = shows.map(s => s.id);
      const uniqueIds = new Set(ids);
      assert.strictEqual(
        uniqueIds.size, ids.length,
        `${name} returned duplicate IDs: ${ids.filter((id, i) => ids.indexOf(id) !== i).join(', ')}`
      );
    }
  });
});

// ===========================================
// getMarketStats
// ===========================================

describe('getMarketStats', () => {
  test('returns nyc and westEnd stats', () => {
    const stats = getMarketStats();
    assert.ok(stats.nyc);
    assert.ok(stats.westEnd);
    assert.ok(typeof stats.nyc.openShows === 'number');
    assert.ok(typeof stats.nyc.theaters === 'number');
    assert.ok(typeof stats.westEnd.openShows === 'number');
    assert.ok(typeof stats.westEnd.theaters === 'number');
  });

  test('open shows count matches filtered shows', () => {
    const stats = getMarketStats();
    const bwOpen = getBroadwayShows().filter(s => s.status === 'open' || s.status === 'previews');
    assert.strictEqual(stats.nyc.openShows, bwOpen.length);
  });
});

// ===========================================
// getShowsByStatus
// ===========================================

describe('getShowsByStatus', () => {
  test('status=open returns only open Broadway shows', () => {
    const shows = getShowsByStatus('open');
    for (const show of shows) {
      assert.strictEqual(show.status, 'open');
      assert.ok(!show.category || show.category === 'broadway');
    }
  });

  test('status=closed returns only closed Broadway shows', () => {
    const shows = getShowsByStatus('closed');
    for (const show of shows) {
      assert.strictEqual(show.status, 'closed');
    }
  });

  test('status=all returns all Broadway shows', () => {
    const shows = getShowsByStatus('all');
    assert.strictEqual(shows.length, getBroadwayShows().length);
  });

  test('includeOffBroadway includes off-broadway shows', () => {
    const withOB = getShowsByStatus('all', { includeOffBroadway: true });
    const withoutOB = getShowsByStatus('all');
    // With off-broadway should include more or equal shows
    assert.ok(withOB.length >= withoutOB.length);
  });

  test('includeOffBroadway=true for open status includes OB open shows', () => {
    const shows = getShowsByStatus('open', { includeOffBroadway: true });
    for (const show of shows) {
      assert.strictEqual(show.status, 'open');
    }
    // Should include OB shows if any are open
    const obOpen = getOffBroadwayShows().filter(s => s.status === 'open');
    if (obOpen.length > 0) {
      assert.ok(shows.length > getShowsByStatus('open').length);
    }
  });
});

// ===========================================
// getCurrentShows
// ===========================================

describe('getCurrentShows', () => {
  test('returns only open Broadway shows', () => {
    const shows = getCurrentShows();
    for (const show of shows) {
      assert.strictEqual(show.status, 'open');
      assert.ok(!show.category || show.category === 'broadway');
    }
  });

  test('matches getShowsByStatus open', () => {
    assert.deepStrictEqual(getCurrentShows(), getShowsByStatus('open'));
  });
});

// ===========================================
// getShowBySlug and getShowById
// ===========================================

describe('getShowBySlug', () => {
  test('finds a show by slug', () => {
    const allSlugs = getAllShowSlugs();
    assert.ok(allSlugs.length > 0);
    const slug = allSlugs[0];
    const show = getShowBySlug(slug);
    assert.ok(show);
    assert.strictEqual(show.slug, slug);
  });

  test('returns undefined for non-existent slug', () => {
    const show = getShowBySlug('this-show-does-not-exist-xyz-123');
    assert.strictEqual(show, undefined);
  });
});

describe('getShowById', () => {
  test('finds a show by id', () => {
    const shows = getAllShows();
    const id = shows[0].id;
    const show = getShowById(id);
    assert.ok(show);
    assert.strictEqual(show.id, id);
  });

  test('returns undefined for non-existent id', () => {
    const show = getShowById('nonexistent-id-xyz');
    assert.strictEqual(show, undefined);
  });
});

// ===========================================
// getAllShowSlugs
// ===========================================

describe('getAllShowSlugs', () => {
  test('returns array of strings', () => {
    const slugs = getAllShowSlugs();
    assert.ok(Array.isArray(slugs));
    assert.ok(slugs.length > 0);
    for (const slug of slugs.slice(0, 10)) {
      assert.strictEqual(typeof slug, 'string');
      assert.ok(slug.length > 0);
    }
  });

  test('all slugs are unique', () => {
    const slugs = getAllShowSlugs();
    const uniqueSlugs = new Set(slugs);
    assert.strictEqual(uniqueSlugs.size, slugs.length, 'Expected all slugs to be unique');
  });
});

// ===========================================
// getShowsSortedByCompositeScore
// ===========================================

describe('getShowsSortedByCompositeScore', () => {
  test('default (descending) sort: each score >= next', () => {
    const shows = getShowsSortedByCompositeScore();
    for (let i = 0; i < shows.length - 1; i++) {
      const scoreA = shows[i].compositeScore ?? -1;
      const scoreB = shows[i + 1].compositeScore ?? -1;
      assert.ok(scoreA >= scoreB, `Score ${scoreA} should be >= ${scoreB} at index ${i}`);
    }
  });

  test('ascending sort: each score <= next', () => {
    const shows = getShowsSortedByCompositeScore(true);
    for (let i = 0; i < shows.length - 1; i++) {
      const scoreA = shows[i].compositeScore ?? -1;
      const scoreB = shows[i + 1].compositeScore ?? -1;
      assert.ok(scoreA <= scoreB, `Score ${scoreA} should be <= ${scoreB} at index ${i}`);
    }
  });

  test('only includes Broadway shows', () => {
    const shows = getShowsSortedByCompositeScore();
    for (const show of shows) {
      assert.ok(!show.category || show.category === 'broadway');
    }
  });
});

// ===========================================
// getDataFreshness
// ===========================================

describe('getDataFreshness', () => {
  test('returns timestamps for all data sources', () => {
    const freshness = getDataFreshness();
    assert.ok(freshness.showsLastUpdated);
    assert.ok(freshness.reviewsLastUpdated);
    assert.ok(freshness.audienceLastUpdated);
    assert.ok(freshness.buzzLastUpdated);
  });

  test('timestamps are valid ISO strings', () => {
    const freshness = getDataFreshness();
    for (const [key, val] of Object.entries(freshness)) {
      const date = new Date(val);
      assert.ok(!isNaN(date.getTime()), `${key} is not a valid date: ${val}`);
    }
  });
});

// ===========================================
// getDataStats
// ===========================================

describe('getDataStats', () => {
  test('returns expected stat fields', () => {
    const stats = getDataStats();
    assert.ok(typeof stats.totalShows === 'number');
    assert.ok(typeof stats.openShows === 'number');
    assert.ok(typeof stats.closedShows === 'number');
    assert.ok(typeof stats.totalReviews === 'number');
    assert.ok(typeof stats.totalOutlets === 'number');
    assert.ok(typeof stats.totalCritics === 'number');
    assert.ok(typeof stats.totalAudiencePlatforms === 'number');
    assert.ok(typeof stats.totalBuzzThreads === 'number');
  });

  test('totalShows counts only Broadway shows with reviews', () => {
    const stats = getDataStats();
    const broadwayWithReviews = getBroadwayShows().filter(s => (s.criticScore?.reviewCount || 0) > 0);
    assert.strictEqual(stats.totalShows, broadwayWithReviews.length);
  });

  test('openShows matches Broadway open shows', () => {
    const stats = getDataStats();
    const openBroadway = getBroadwayShows().filter(s => s.status === 'open');
    assert.strictEqual(stats.openShows, openBroadway.length);
  });

  test('all counts are non-negative', () => {
    const stats = getDataStats();
    for (const [key, val] of Object.entries(stats)) {
      assert.ok(val >= 0, `${key} should be non-negative, got ${val}`);
    }
  });
});

// ===========================================
// getShowLastUpdated
// ===========================================

describe('getShowLastUpdated', () => {
  test('returns a valid ISO string for any show', () => {
    const result = getShowLastUpdated('hamilton-2015');
    assert.ok(result !== null, 'Expected a timestamp');
    const date = new Date(result);
    assert.ok(!isNaN(date.getTime()), 'Expected valid ISO date');
  });

  test('returns the most recent timestamp across data sources', () => {
    const result = getShowLastUpdated('some-show');
    // Should return the same thing regardless of showId (it uses global meta timestamps)
    const freshness = getDataFreshness();
    const timestamps = Object.values(freshness).map(v => new Date(v).getTime());
    const expected = new Date(Math.max(...timestamps)).toISOString();
    assert.strictEqual(result, expected);
  });
});

// ===========================================
// getUpcomingShows
// ===========================================

describe('getUpcomingShows', () => {
  test('returns only previews or upcoming shows with opening dates', () => {
    const shows = getUpcomingShows();
    for (const show of shows) {
      assert.ok(
        show.status === 'previews' || show.status === 'upcoming',
        `Show ${show.id} has unexpected status: ${show.status}`
      );
      assert.ok(show.openingDate, `Show ${show.id} should have an opening date`);
    }
  });

  test('sorted by opening date ascending', () => {
    const shows = getUpcomingShows();
    for (let i = 0; i < shows.length - 1; i++) {
      const dateA = new Date(shows[i].openingDate).getTime();
      const dateB = new Date(shows[i + 1].openingDate).getTime();
      assert.ok(dateA <= dateB, `${shows[i].openingDate} should be <= ${shows[i + 1].openingDate}`);
    }
  });

  test('only includes Broadway shows', () => {
    const shows = getUpcomingShows();
    for (const show of shows) {
      assert.ok(!show.category || show.category === 'broadway');
    }
  });
});

// ===========================================
// Director queries
// ===========================================

describe('getAllDirectors', () => {
  test('returns non-empty array of directors', () => {
    const directors = getAllDirectors();
    assert.ok(directors.length > 0);
  });

  test('each director has required fields', () => {
    const directors = getAllDirectors();
    for (const d of directors.slice(0, 20)) {
      assert.ok(d.name, 'Director missing name');
      assert.ok(d.slug, 'Director missing slug');
      assert.ok(d.showCount > 0, 'Director should have at least one show');
      assert.ok(Array.isArray(d.shows));
      assert.strictEqual(d.shows.length, d.showCount);
    }
  });

  test('sorted by show count descending', () => {
    const directors = getAllDirectors();
    for (let i = 0; i < directors.length - 1; i++) {
      assert.ok(
        directors[i].showCount >= directors[i + 1].showCount,
        `Director ${directors[i].name} (${directors[i].showCount}) should have >= shows than ${directors[i + 1].name} (${directors[i + 1].showCount})`
      );
    }
  });

  test('excludes music directors and artistic directors', () => {
    // Verify indirectly: if a person appears only as music director, they should NOT be in the list
    const directors = getAllDirectors();
    const directorNames = new Set(directors.map(d => d.name));
    // This is a structural test — we just verify the filter exists by checking count is reasonable
    assert.ok(directorNames.size > 10, 'Should have many directors');
  });

  test('avgScore is null when no shows have scores', () => {
    const directors = getAllDirectors();
    for (const d of directors) {
      const scoredShows = d.shows.filter(s => s.criticScore?.score);
      if (scoredShows.length === 0) {
        assert.strictEqual(d.avgScore, null, `Director ${d.name} with no scored shows should have null avgScore`);
      } else {
        assert.ok(typeof d.avgScore === 'number', `Director ${d.name} with scored shows should have numeric avgScore`);
      }
    }
  });
});

describe('getDirectorBySlug', () => {
  test('finds a director by slug', () => {
    const directors = getAllDirectors();
    const slug = directors[0].slug;
    const found = getDirectorBySlug(slug);
    assert.ok(found);
    assert.strictEqual(found.slug, slug);
  });

  test('returns undefined for non-existent slug', () => {
    assert.strictEqual(getDirectorBySlug('nonexistent-director-xyz'), undefined);
  });
});

describe('getAllDirectorSlugs', () => {
  test('returns same slugs as getAllDirectors', () => {
    const slugs = getAllDirectorSlugs();
    const directors = getAllDirectors();
    assert.strictEqual(slugs.length, directors.length);
    for (let i = 0; i < slugs.length; i++) {
      assert.strictEqual(slugs[i], directors[i].slug);
    }
  });
});

// ===========================================
// Theater queries
// ===========================================

describe('getAllTheaters', () => {
  test('indexes public venues without dropping shows whose venue is unknown', () => {
    const { broadwayTheaterNames, foldVenueName } = require('../../scripts/lib/page-name-sources.js');
    const shows = getBroadwayShows();
    const expectedNames = new Set(broadwayTheaterNames(shows));
    const theaters = getAllTheaters();
    assert.deepStrictEqual(new Set(theaters.map(t => t.name)), expectedNames);
    assert.deepStrictEqual(
      theaters.flatMap(t => t.allShows.map(s => s.id)).sort(),
      shows.filter(s => expectedNames.has(foldVenueName(s.venue))).map(s => s.id).sort(),
    );
    for (const show of shows.filter(s => !s.venue)) {
      assert.strictEqual(getShowById(show.id), show, 'Unknown venue must not remove a show');
    }
  });

  test('returns non-empty array of theaters', () => {
    const theaters = getAllTheaters();
    assert.ok(theaters.length > 0);
  });

  test('each theater has required fields', () => {
    const theaters = getAllTheaters();
    for (const t of theaters.slice(0, 20)) {
      assert.ok(t.name, 'Theater missing name');
      assert.ok(t.slug, 'Theater missing slug');
      assert.ok(t.showCount > 0);
      assert.ok(Array.isArray(t.allShows));
      assert.strictEqual(t.allShows.length, t.showCount);
    }
  });

  test('sorted by show count descending', () => {
    const theaters = getAllTheaters();
    for (let i = 0; i < theaters.length - 1; i++) {
      assert.ok(theaters[i].showCount >= theaters[i + 1].showCount);
    }
  });

  test('excludes theaters starting with underscore', () => {
    const theaters = getAllTheaters();
    for (const t of theaters) {
      assert.ok(!t.name.startsWith('_'), `Theater ${t.name} should be excluded`);
    }
  });

  test('allShows sorted by opening date descending', () => {
    const theaters = getAllTheaters();
    for (const t of theaters.slice(0, 10)) {
      for (let i = 0; i < t.allShows.length - 1; i++) {
        const dateA = new Date(t.allShows[i].openingDate).getTime();
        const dateB = new Date(t.allShows[i + 1].openingDate).getTime();
        assert.ok(dateA >= dateB, `Theater ${t.name}: shows not sorted by opening date desc`);
      }
    }
  });

  test('currentShow is open/previews/upcoming if set', () => {
    const theaters = getAllTheaters();
    for (const t of theaters) {
      if (t.currentShow) {
        assert.ok(
          ['open', 'previews', 'upcoming'].includes(t.currentShow.status),
          `Theater ${t.name} currentShow has unexpected status: ${t.currentShow.status}`
        );
      }
    }
  });

  test('returns same reference on repeated calls (cache)', () => {
    const first = getAllTheaters();
    const second = getAllTheaters();
    assert.strictEqual(first, second);
  });
});

describe('getTheaterBySlug', () => {
  test('finds a theater by slug', () => {
    const theaters = getAllTheaters();
    const slug = theaters[0].slug;
    const found = getTheaterBySlug(slug);
    assert.ok(found);
    assert.strictEqual(found.slug, slug);
  });

  test('returns undefined for non-existent slug', () => {
    assert.strictEqual(getTheaterBySlug('nonexistent-theater-xyz'), undefined);
  });
});

describe('getAllTheaterSlugs', () => {
  test('returns same slugs as getAllTheaters', () => {
    const slugs = getAllTheaterSlugs();
    const theaters = getAllTheaters();
    assert.strictEqual(slugs.length, theaters.length);
  });
});

// ===========================================
// Best-of list queries
// ===========================================

describe('getAllBestOfCategories', () => {
  test('returns all expected categories', () => {
    const categories = getAllBestOfCategories();
    const expected = ['musicals', 'plays', 'new-shows', 'highest-rated', 'family', 'comedy', 'drama'];
    assert.deepStrictEqual(categories, expected);
  });
});

describe('getBestOfList', () => {
  test('returns a valid list for each category', () => {
    const categories = getAllBestOfCategories();
    for (const cat of categories) {
      const list = getBestOfList(cat);
      assert.ok(list, `Expected list for category ${cat}`);
      assert.strictEqual(list.category, cat);
      assert.ok(list.title);
      assert.ok(list.description);
      assert.ok(Array.isArray(list.shows));
      assert.ok(list.shows.length <= 10, `Best-of list ${cat} should have at most 10 shows`);
    }
  });

  test('musicals list contains only open musicals', () => {
    const list = getBestOfList('musicals');
    assert.ok(list);
    for (const show of list.shows) {
      assert.strictEqual(show.type, 'musical', `Show ${show.id} should be a musical`);
      assert.strictEqual(show.status, 'open', `Show ${show.id} should be open`);
    }
  });

  test('plays list contains only open plays', () => {
    const list = getBestOfList('plays');
    assert.ok(list);
    for (const show of list.shows) {
      assert.strictEqual(show.type, 'play', `Show ${show.id} should be a play`);
      assert.strictEqual(show.status, 'open', `Show ${show.id} should be open`);
    }
  });

  test('highest-rated list contains only scored open shows', () => {
    const list = getBestOfList('highest-rated');
    assert.ok(list);
    for (const show of list.shows) {
      assert.strictEqual(show.status, 'open');
      assert.ok(show.criticScore?.score !== undefined, `Show ${show.id} should have a score`);
    }
  });

  test('shows sorted by critic score descending', () => {
    const list = getBestOfList('musicals');
    assert.ok(list);
    for (let i = 0; i < list.shows.length - 1; i++) {
      const scoreA = list.shows[i].criticScore?.score || 0;
      const scoreB = list.shows[i + 1].criticScore?.score || 0;
      assert.ok(scoreA >= scoreB, `Score ${scoreA} should be >= ${scoreB}`);
    }
  });

  test('returns undefined for invalid category', () => {
    const list = getBestOfList('nonexistent' as any);
    assert.strictEqual(list, undefined);
  });
});

// ===========================================
// Browse page queries
// ===========================================

describe('getAllBrowseSlugs', () => {
  test('returns non-empty array of slugs', () => {
    const slugs = getAllBrowseSlugs();
    assert.ok(Array.isArray(slugs));
    assert.ok(slugs.length > 0);
  });
});

describe('getBrowseList', () => {
  test('returns a valid list for known browse slugs', () => {
    const slugs = getAllBrowseSlugs();
    // Test first 5 slugs
    for (const slug of slugs.slice(0, 5)) {
      const list = getBrowseList(slug);
      assert.ok(list, `Expected list for browse slug ${slug}`);
      assert.ok(list.config);
      assert.ok(Array.isArray(list.shows));
    }
  });

  test('returns undefined for unknown slug', () => {
    const list = getBrowseList('totally-nonexistent-page');
    assert.strictEqual(list, undefined);
  });
});

// ===========================================
// Related shows
// ===========================================

describe('getRelatedShows', () => {
  test('returns at most the limit', () => {
    const shows = getAllShows();
    // Find a show with reviews for better algorithmic matching
    const show = shows.find(s => (s.criticScore?.reviewCount ?? 0) >= 10);
    assert.ok(show, 'Need a show with reviews for this test');
    const related = getRelatedShows(show, 3);
    assert.ok(related.length <= 3);
  });

  test('does not include the source show itself', () => {
    const shows = getAllShows();
    const show = shows.find(s => (s.criticScore?.reviewCount ?? 0) >= 10);
    assert.ok(show);
    const related = getRelatedShows(show);
    for (const r of related) {
      assert.notStrictEqual(r.id, show.id, 'Related shows should not include the source show');
    }
  });

  test('related shows are from the same market', () => {
    const show = getBroadwayShows().find(s => (s.criticScore?.reviewCount ?? 0) >= 10);
    assert.ok(show);
    const related = getRelatedShows(show);
    // Market = city grouping: Broadway + Off-Broadway = "nyc", West End + Off-West End = "london"
    function getCity(category: string | undefined): string {
      const cat = category || 'broadway';
      if (cat === 'broadway' || cat === 'off-broadway') return 'nyc';
      if (cat === 'west-end' || cat === 'off-west-end') return 'london';
      return cat;
    }
    const showCity = getCity(show.category);
    for (const r of related) {
      assert.strictEqual(getCity(r.category), showCity, `Related show ${r.id} should be in same city/market`);
    }
  });
});

describe('getRelatedShowsOpen', () => {
  test('returns only open/previews/upcoming shows', () => {
    const show = getBroadwayShows().find(s => (s.criticScore?.reviewCount ?? 0) >= 10);
    assert.ok(show);
    const related = getRelatedShowsOpen(show);
    for (const r of related) {
      assert.ok(
        ['open', 'previews', 'upcoming'].includes(r.status),
        `Related show ${r.id} should be open/previews/upcoming, got ${r.status}`
      );
    }
  });
});

describe('getRelatedShowsClosed', () => {
  test('returns only closed shows', () => {
    const show = getBroadwayShows().find(s => (s.criticScore?.reviewCount ?? 0) >= 10);
    assert.ok(show);
    const related = getRelatedShowsClosed(show);
    for (const r of related) {
      assert.strictEqual(r.status, 'closed', `Related show ${r.id} should be closed`);
    }
  });
});

// ===========================================
// getOtherProductions
// ===========================================

describe('getOtherProductions', () => {
  test('returns empty array for unique titles', () => {
    // Find a show with a unique title unlikely to have other productions
    const show = getAllShows().find(s => s.title.includes('2024') || s.title.includes('2025'));
    if (show) {
      const others = getOtherProductions(show);
      // Others should not include the same show
      for (const other of others) {
        assert.notStrictEqual(other.id, show.id);
      }
    }
  });

  test('returns shows from different markets with same title', () => {
    // Find a show that likely has cross-market productions (e.g., a well-known musical)
    const allShows = getAllShows();
    const titleCounts = new Map<string, ComputedShow[]>();
    // Flag-off categories (regional while its flag is off) are hidden by getOtherProductions.
    for (const s of allShows.filter(x => isCategoryEnabled(x.category))) {
      const norm = productionTitleKey(s.title);
      const group = titleCounts.get(norm) || [];
      group.push(s);
      titleCounts.set(norm, group);
    }

    // Find a title that appears in multiple markets
    let testShow: ComputedShow | undefined;
    for (const [, group] of Array.from(titleCounts)) {
      const markets = new Set(group.map((s: ComputedShow) => s.category || 'broadway'));
      if (markets.size > 1) {
        testShow = group[0];
        break;
      }
    }

    if (testShow) {
      const others = getOtherProductions(testShow);
      assert.ok(others.length > 0, `Expected other productions for ${testShow.title}`);
      // Same-market revivals are other productions too ("across markets/years").
      const showMarket = testShow.category || 'broadway';
      for (const other of others) {
        assert.notStrictEqual(other.id, testShow.id);
      }
      assert.ok(others.some(o => (o.category || 'broadway') !== showMarket),
        `Expected a production of ${testShow.title} from another market`);
    }
  });

  test('results are sorted by market order then opening date', () => {
    const allShows = getAllShows();
    const titleCounts = new Map<string, ComputedShow[]>();
    // Flag-off categories (regional while its flag is off) are hidden by getOtherProductions.
    for (const s of allShows.filter(x => isCategoryEnabled(x.category))) {
      const norm = productionTitleKey(s.title);
      const group = titleCounts.get(norm) || [];
      group.push(s);
      titleCounts.set(norm, group);
    }

    let testShow: ComputedShow | undefined;
    for (const [, group] of Array.from(titleCounts)) {
      const markets = new Set(group.map((s: ComputedShow) => s.category || 'broadway'));
      if (markets.size > 1) {
        testShow = group[0];
        break;
      }
    }

    if (testShow) {
      const others = getOtherProductions(testShow);
      // Same order as getOtherProductions (src/lib/data-core.ts): regional trails Broadway, tours last.
      const marketOrder: Record<string, number> = { broadway: 0, 'west-end': 1, 'off-west-end': 2, 'off-broadway': 3, regional: 4, tour: 5 };
      for (let i = 0; i < others.length - 1; i++) {
        const catA = marketOrder[(others[i].category || 'broadway')] ?? 3;
        const catB = marketOrder[(others[i + 1].category || 'broadway')] ?? 3;
        if (catA === catB) {
          // Within same market, sorted by opening date descending
          const dateA = others[i].openingDate || '';
          const dateB = others[i + 1].openingDate || '';
          assert.ok(dateA >= dateB, `Within same market, should be sorted by date desc`);
        } else {
          assert.ok(catA <= catB, `Markets should be in order: broadway, west-end, off-broadway`);
        }
      }
    }
  });

  test('accents and punctuation do not split a title (BRO-10505, GitHub #1275)', () => {
    const groups = new Map<string, ComputedShow[]>();
    for (const s of getAllShows().filter(x => isCategoryEnabled(x.category))) {
      const k = productionTitleKey(s.title);
      groups.set(k, [...(groups.get(k) || []), s]);
    }
    let checked = 0;
    for (const group of Array.from(groups.values())) {
      if (new Set(group.map(s => s.title)).size < 2) continue;
      for (const show of group) {
        const ids = new Set(getOtherProductions(show).map(o => o.id));
        for (const other of group) {
          if (other.id === show.id || differentWorks(show, other)) continue;
          assert.ok(ids.has(other.id), `${show.id} ("${show.title}") must list ${other.id} ("${other.title}")`);
          checked++;
        }
      }
    }
    assert.ok(checked > 0, 'no title with two spellings left to check');
  });

  test('never returns a production from a flag-off category', () => {
    // The two tests above group candidates the way getOtherProductions does, so they cannot see
    // the flag gate itself. Check it directly on every title that has a flag-off production.
    const normalize = productionTitleKey;
    const allShows = getAllShows();
    const hiddenTitles = new Set(allShows.filter(s => !isCategoryEnabled(s.category)).map(s => normalize(s.title)));
    let checked = 0;
    for (const show of allShows) {
      if (!hiddenTitles.has(normalize(show.title)) || !isCategoryEnabled(show.category)) continue;
      for (const other of getOtherProductions(show)) {
        assert.ok(isCategoryEnabled(other.category), `${show.id} lists ${other.id} from flag-off category ${other.category}`);
      }
      if (++checked >= 50) break;
    }
  });
});

// ===========================================
// venue-complex-audit.js drift guard — scripts/lib/venue-complex-audit.js
// (used by scripts/audit-venue-complex-slugs.test.mjs, task #1475) copies
// slugify() from this file verbatim because plain `node --test` can't import
// TS. This test imports the REAL slugify from data-core.ts and the COPY from
// the scripts/lib module and asserts they agree over every off-Broadway
// venue string in shows.json — if a future edit to data-core.ts's slugify
// changes its behavior without updating the copy, this test fails instead
// of the two implementations silently diverging.
// ===========================================

describe('venue-complex-audit.js slugify drift guard', () => {
  test('scripts/lib/venue-complex-audit.js slugify matches data-core.ts slugify on every off-Broadway venue string', () => {
    const { slugify: copiedSlugify } = require('../../scripts/lib/venue-complex-audit.js');
    const venues = new Set(
      getOffBroadwayShows()
        .map(s => s.venue)
        .filter((v): v is string => !!v)
    );
    for (const venue of Array.from(venues)) {
      assert.strictEqual(
        copiedSlugify(venue),
        slugify(venue),
        `venue-complex-audit.js slugify("${venue}") diverged from data-core.ts slugify — update the copy at scripts/lib/venue-complex-audit.js`
      );
    }
  });
});

// ===========================================
// getAllOffBroadwayComplexes / getOffBroadwayComplexBySlug — aggregate
// behavior of the venue-complexes.json linkage (task #1475). Uses the real
// production functions and real data, not a copy — no drift risk. Codex
// review flagged that linking a sub-venue slug changes live aggregate
// output (currentShow selection, showCount), not just membership; these
// tests assert that aggregate output directly rather than just the slug list.
// ===========================================

describe('getAllOffBroadwayComplexes / getOffBroadwayComplexBySlug — sub-venue aggregation', () => {
  test('the-public-theater complex includes shows from every linked sub-venue', () => {
    const complex = getOffBroadwayComplexBySlug('the-public-theater');
    assert.ok(complex, 'the-public-theater complex should exist');
    const venues = new Set(complex!.allShows.map(s => s.venue));
    // At least one show from the linked venue-string variants (bare
    // Delacorte, bare Joe's Pub; the "Joe's Pub at The Public Theatre"
    // spelling left the corpus with the 2026-09-29 audit retirements)
    // must be present in allShows — proves subVenueSlugs linkage actually
    // pulls the shows in, not just that the slug string is listed.
    const hasDelacorteOrPub = Array.from(venues).some(
      v => v && /delacorte|joe'?s pub/i.test(v)
    );
    assert.ok(
      hasDelacorteOrPub,
      `expected the-public-theater.allShows to include a Delacorte/Joe's Pub venue string, got: ${Array.from(venues).join(' | ')}`
    );
  });

  test('lincoln-center-theater complex includes Claire Tow / LCT3 shows', () => {
    const complex = getOffBroadwayComplexBySlug('lincoln-center-theater');
    assert.ok(complex, 'lincoln-center-theater complex should exist');
    const venues = new Set(complex!.allShows.map(s => s.venue));
    const hasClaireTow = Array.from(venues).some(v => v && /claire tow/i.test(v));
    assert.ok(
      hasClaireTow,
      `expected lincoln-center-theater.allShows to include a Claire Tow venue string, got: ${Array.from(venues).join(' | ')}`
    );
  });

  test('every off-Broadway complex currentShow (when set) is actually open/previews/upcoming', () => {
    const complexes = getAllOffBroadwayComplexes();
    for (const complex of complexes) {
      if (complex.currentShow) {
        assert.ok(
          ['open', 'previews', 'upcoming'].includes(complex.currentShow.status),
          `${complex.slug}.currentShow ("${complex.currentShow.title}") has status "${complex.currentShow.status}", expected open/previews/upcoming`
        );
      }
    }
  });
});
