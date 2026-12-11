/**
 * BRO-9116: the app's critic + outlet profile files and the cs/oi link check.
 * Calls the real exported builders (CLAUDE.md rule 15) on fixture profiles:
 * no data files are read, so this runs in test.yml's blocking batch.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildMobileCritic, buildMobileOutlet, buildMobileCriticFeeds, rowDate, rowScore, newestFirst, meanScore,
  isAppOutletId, showIdsBySlug, OUTLET_ROW_CAP, CRITIC_OUTLETS_MAX,
  buildMobileOutletIndex, OUTLET_INDEX_ID, OUTLET_INDEX_SCHEMA_VERSION,
  buildMobileCriticIndex, CRITIC_INDEX_MIN_REVIEWS,
} from '../../src/lib/mobile-critics';
import { mobileBucket } from '../../src/lib/mobile-bucket';
import { computeStats } from '../../src/lib/profile-stats';
import { canonicalOutletId, outletSlugForId } from '../../src/lib/outlet-id-fixes';
import type { CriticProfile, OutletProfile, ProfileReview } from '../../src/lib/data-types';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { findDanglingLinks, criticLinksWith, isDetailFileName } = require('../../scripts/lib/mobile-critic-links.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { writeFileSet, planFileSet } = require('../../scripts/lib/people-mobile-write.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { decideCriticOutletWrite } = require('../../scripts/generate-critics-mobile.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');

function rev(o: Partial<ProfileReview> & { showSlug: string; publishDate: string | null }): ProfileReview {
  const parsedDate = o.publishDate ? new Date(o.publishDate + 'T00:00:00').getTime() : null;
  return {
    showTitle: o.showSlug.toUpperCase(), showThumbnail: null, showVenue: '', showOpeningDate: '', showStatus: 'open',
    showType: 'musical', showCategory: 'broadway', outletId: 'nyt', outlet: 'NYT', outletSlug: 'the-new-york-times',
    criticName: 'Jane Doe', criticSlug: 'jane-doe', url: '', parsedDate, reviewScore: 70, tier: 1,
    originalRating: null, quote: null, ...o,
  } as ProfileReview;
}

const ids = new Map([['show-a', 'show-a-2020'], ['show-b', 'show-b-2021'], ['show-c', 'show-c-2022']]);

test('rowScore rounds like the web critic page and nulls non-numbers', () => {
  assert.equal(rowScore({ reviewScore: 71.5 }), 72);
  assert.equal(rowScore({ reviewScore: NaN }), null);
  assert.equal(rowScore({ reviewScore: null as unknown as number }), null);
});

test('rowDate: ISO kept, "Month D, YYYY" converted, missing null', () => {
  assert.equal(rowDate({ publishDate: '2024-03-05', parsedDate: new Date('2024-03-05T00:00:00').getTime() }), '2024-03-05');
  assert.equal(rowDate({ publishDate: 'March 5, 2024', parsedDate: new Date('March 5, 2024').getTime() }), '2024-03-05');
  assert.equal(rowDate({ publishDate: null, parsedDate: null }), null);
});

test('rowDate: the same day on every build machine time zone; NaN parsedDate → null', () => {
  const prevTz = process.env.TZ;
  try {
    for (const tz of ['UTC', 'America/Los_Angeles', 'America/New_York', 'Europe/London', 'Asia/Tokyo', 'Pacific/Kiritimati']) {
      process.env.TZ = tz;
      // parsedDate exactly as data-reviews.ts parseReviewDate builds it, in this zone.
      assert.equal(rowDate({ publishDate: '2026-01', parsedDate: new Date('2026-01').getTime() }), '2026-01-01', tz);
      assert.equal(rowDate({ publishDate: 'March 5, 2024', parsedDate: new Date('March 5, 2024').getTime() }), '2024-03-05', tz);
      assert.equal(rowDate({ publishDate: 'Sept. 9, 2023', parsedDate: new Date('Sept 9, 2023').getTime() }), '2023-09-09', tz);
      assert.equal(rowDate({ publishDate: '2024-03-05', parsedDate: new Date('2024-03-05T00:00:00').getTime() }), '2024-03-05', tz);
    }
  } finally {
    if (prevTz === undefined) delete process.env.TZ; else process.env.TZ = prevTz;
  }
  assert.equal(rowDate({ publishDate: 'garbage', parsedDate: NaN }), null);
  assert.equal(rowDate({ publishDate: '2024-03-05', parsedDate: NaN }), null);
});

test('meanScore is the web page average (computeStats): every review counts, a null score as 0', () => {
  const withNull = [{ reviewScore: 80 }, { reviewScore: null as unknown as number }];
  assert.equal(meanScore(withNull), computeStats(withNull).avg);
  assert.equal(meanScore(withNull), 40);
  assert.equal(meanScore([{ reviewScore: 60 }, { reviewScore: 81 }]), 71);
  assert.equal(meanScore([{ reviewScore: 60 }, { reviewScore: NaN }]), null, 'never ships NaN');
  assert.equal(meanScore([]), null);
  const critic = buildMobileCritic({ name: 'X', reviews: [rev({ showSlug: 'show-a', publishDate: '2020-01-01', reviewScore: 80 }), rev({ showSlug: 'show-b', publishDate: '2021-01-01', reviewScore: null as unknown as number })], reviewCount: 2 }, ids, new Map());
  assert.deepEqual([critic.c, critic.a], [2, 40], 'average over the same 2 reviews "c" counts, as on /critics/<slug>');
  assert.equal(critic.r[0][2], null, 'the unscored row itself shows no score');
});

test('newestFirst puts undated last and keeps input order on ties', () => {
  const a = rev({ showSlug: 'show-a', publishDate: '2020-01-01' });
  const b = rev({ showSlug: 'show-b', publishDate: null });
  const c = rev({ showSlug: 'show-c', publishDate: '2022-01-01' });
  const d = rev({ showSlug: 'show-a', publishDate: '2022-01-01' });
  assert.deepEqual(newestFirst([a, b, c, d]).map(r => r.showSlug), ['show-c', 'show-a', 'show-a', 'show-b']);
  // "YYYY-MM" (UTC instant) and the 1st of that month (local instant) tie in every time zone.
  const prevTz = process.env.TZ;
  try {
    for (const tz of ['UTC', 'America/Los_Angeles', 'Asia/Tokyo']) {
      process.env.TZ = tz;
      const m = { ...rev({ showSlug: 'month', publishDate: null }), publishDate: '2016-11', parsedDate: new Date('2016-11').getTime() };
      const day = rev({ showSlug: 'day', publishDate: '2016-11-01' });
      assert.deepEqual(newestFirst([m, day]).map(r => r.showSlug), ['month', 'day'], tz);
      assert.deepEqual(newestFirst([day, m]).map(r => r.showSlug), ['day', 'month'], tz);
    }
  } finally {
    if (prevTz === undefined) delete process.env.TZ; else process.env.TZ = prevTz;
  }
});

test('buildMobileCritic: schema shape, rows newest first, outlets by count then recency, max 5', () => {
  const reviews = [
    rev({ showSlug: 'show-a', publishDate: '2020-01-01', outletSlug: 'old', outlet: 'Old' }),
    rev({ showSlug: 'show-b', publishDate: '2021-01-01', outletSlug: 'old', outlet: 'Old' }),
    rev({ showSlug: 'show-c', publishDate: '2022-06-01', outletSlug: 'new', outlet: 'New raw', reviewScore: 88.4 }),
    ...['o1', 'o2', 'o3', 'o4'].map(o => rev({ showSlug: 'show-a', publishDate: '2019-01-01', outletSlug: o, outlet: o })),
  ];
  const c = buildMobileCritic({ name: 'Jane Doe', reviews, reviewCount: reviews.length }, ids, new Map([['new', 'New Display']]));
  assert.equal(c.n, 'Jane Doe');
  assert.equal(c.c, 7);
  assert.equal(c.a, 73); // (6×70 + 88.4) / 7
  assert.equal(c.o.length, CRITIC_OUTLETS_MAX);
  assert.deepEqual(c.o[0], ['old', 'Old']);
  assert.deepEqual(c.o[1], ['new', 'New Display']);
  assert.deepEqual(c.r[0], ['show-c-2022', 'SHOW-C', 88, '2022-06-01', 'new']);
  assert.equal(c.r.length, 7);
});

test('buildMobileOutlet: newest 400 rows, true total in c, critic slug + page name', () => {
  const reviews: ProfileReview[] = [];
  for (let i = 0; i < OUTLET_ROW_CAP + 25; i++) {
    const day = String((i % 28) + 1).padStart(2, '0');
    reviews.push(rev({ showSlug: 'show-a', publishDate: `${2000 + Math.floor(i / 28)}-01-${day}`, criticSlug: i === 0 ? null : 'jane-doe', criticName: i === 0 ? null : 'JANE DOE' }));
  }
  const o = buildMobileOutlet({ slug: 'the-new-york-times', name: 'The New York Times', tier: 1, reviews, reviewCount: reviews.length }, ids, new Map([['jane-doe', 'Jane Doe']]));
  assert.equal(o.v, 1);
  assert.equal(o.id, 'the-new-york-times');
  assert.equal(o.t, 1);
  assert.equal(o.c, OUTLET_ROW_CAP + 25);
  assert.equal(o.r.length, OUTLET_ROW_CAP);
  assert.ok(o.r[0][3]! >= o.r[OUTLET_ROW_CAP - 1][3]!);
  assert.deepEqual(o.r[0].slice(4), ['jane-doe', 'Jane Doe']);
  assert.ok(!o.r.some(r => r[4] === null), 'the dropped oldest row is the byline-less one');
});

test('buildMobileCriticFeeds: critics land in their mobileBucket shard', () => {
  const critic = { name: 'Jane Doe', slug: 'jane-doe', reviews: [rev({ showSlug: 'show-a', publishDate: '2020-01-01' })], reviewCount: 1 } as CriticProfile;
  const outlet = { slug: 'the-new-york-times', name: 'The New York Times', tier: 1, reviews: critic.reviews, reviewCount: 1 } as OutletProfile;
  const f = buildMobileCriticFeeds([critic], [outlet], ids);
  assert.deepEqual(Object.keys(f.criticShards), [mobileBucket('jane-doe')]);
  assert.equal(f.criticShards[mobileBucket('jane-doe')].v, 1);
  assert.equal(f.criticShards[mobileBucket('jane-doe')].critics['jane-doe'].r[0][0], 'show-a-2020');
  assert.ok(f.outlets['the-new-york-times']);
  assert.deepEqual(f.skippedOutlets, []);
});

test('buildMobileCriticFeeds: one bad outlet slug is skipped (not thrown), and no row links it', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const good = rev({ showSlug: 'show-a', publishDate: '2020-01-01' });
  const bad = rev({ showSlug: 'show-b', publishDate: '2021-01-01', outletSlug: 'Bad Slug', outlet: 'Bad' });
  const critic = { name: 'Jane Doe', slug: 'jane-doe', reviews: [good, bad], reviewCount: 2 } as CriticProfile;
  const f = buildMobileCriticFeeds([critic], [
    { slug: 'the-new-york-times', name: 'NYT', tier: 1, reviews: [good], reviewCount: 1 } as OutletProfile,
    { slug: 'Bad Slug', name: 'Bad', tier: 3, reviews: [bad], reviewCount: 1 } as OutletProfile,
  ], ids);
  assert.deepEqual(Object.keys(f.outlets), ['the-new-york-times']);
  assert.deepEqual(f.skippedOutlets, ['Bad Slug']);
  assert.equal(warn.mock.callCount(), 1);
  const c = f.criticShards[mobileBucket('jane-doe')].critics['jane-doe'];
  assert.deepEqual(c.r.map(r => r[4]), [null, 'the-new-york-times']);
  assert.deepEqual(c.o.map(o => o[0]), ['the-new-york-times']);
});

test('isAppOutletId is the one accept rule the detail rows (criticLinksWith) and the outlet files share', () => {
  assert.equal(isAppOutletId('the-new-york-times'), true);
  assert.equal(isAppOutletId('Bad Slug'), false);
  assert.equal(isAppOutletId('../x'), false);
  assert.equal(isAppOutletId(null), false);
  const lib = { getCriticSlugByName: () => 'jane-doe', getOutletSlugById: (id: string) => (id === 'bad' ? 'Bad Slug' : 'nyt'), isAppOutletId };
  assert.deepEqual(criticLinksWith(lib, { criticName: 'Jane', outletId: 'nyt' }), { cs: 'jane-doe', oi: 'nyt' });
  assert.deepEqual(criticLinksWith(lib, { criticName: 'Jane', outletId: 'bad' }), { cs: 'jane-doe', oi: null });
  assert.deepEqual(criticLinksWith(null, { criticName: 'Jane', outletId: 'nyt' }), { cs: null, oi: null });
});

test('outlet links canonicalize variant outlet ids first (OUTLET_ID_FIXES), as the profile pages group them', () => {
  const pages = new Map([['vulture', 'vulture'], ['nypost', 'new-york-post']]);
  assert.equal(canonicalOutletId('vulturecom'), 'vulture');
  assert.equal(canonicalOutletId('constructor'), 'constructor');
  assert.equal(outletSlugForId(pages, 'vulturecom'), 'vulture');
  assert.equal(outletSlugForId(pages, 'ny-post'), 'new-york-post');
  assert.equal(outletSlugForId(pages, 'nypost'), 'new-york-post');
  assert.equal(outletSlugForId(pages, 'unknown'), null);
});

test('a slug two shows share gets no show link (never the wrong production); a resolver wins', () => {
  const bySlug = showIdsBySlug([{ id: 'x-2001', slug: 'x' }, { id: 'x-2020', slug: 'x' }, { id: 'y-2020', slug: 'y' }, { id: 'y-2020', slug: 'y' }]);
  assert.equal(bySlug.get('x'), null);
  assert.equal(bySlug.get('y'), 'y-2020');
  const reviews = [rev({ showSlug: 'x', publishDate: '2021-01-01' }), rev({ showSlug: 'y', publishDate: '2020-01-01' })];
  const c = buildMobileCritic({ name: 'J', reviews, reviewCount: 2 }, bySlug, new Map());
  assert.deepEqual(c.r.map(r => r[0]), [null, 'y-2020']);
  const exact = buildMobileCritic({ name: 'J', reviews, reviewCount: 2 }, r => (r.showSlug === 'x' ? 'x-2020' : 'y-2020'), new Map());
  assert.deepEqual(exact.r.map(r => r[0]), ['x-2020', 'y-2020']);
});

const v7 = (rv: unknown[]) => ({ _v: 7, rv });

test('findDanglingLinks: every cs/oi must resolve', () => {
  const details = [
    { id: 's1', detail: v7([{ cs: 'jane-doe', oi: 'the-new-york-times' }, {}]) },
    { id: 's2', detail: v7([{ cs: 'ghost', oi: 'Bad Id' }]) },
    { id: 's3', detail: { _v: 7 } },
  ];
  const r = findDanglingLinks(details, (s: string) => s === 'jane-doe', (o: string) => o === 'the-new-york-times');
  assert.equal(r.rows, 3);
  assert.equal(r.cs, 2);
  assert.equal(r.oi, 2);
  assert.deepEqual(r.dangling, [{ show: 's2', kind: 'cs', value: 'ghost' }, { show: 's2', kind: 'oi', value: 'Bad Id' }]);
  assert.deepEqual(r.failures, []);
  assert.equal(r.ok, false);
  assert.equal(findDanglingLinks(details.slice(0, 1), () => true, () => true).ok, true);
});

test('findDanglingLinks never passes vacuously: old schema, unreadable, zero links, bad files, no files', () => {
  const yes = () => true;
  const linked = { id: 'ok', detail: v7([{ cs: 'a', oi: 'b' }]) };
  const old = findDanglingLinks([linked, { id: 'old', detail: { _v: 4, rv: [{}] } }, { id: 'nov', detail: {} }], yes, yes);
  assert.equal(old.ok, false);
  assert.match(old.failures.join('\n'), /2 detail files are older than schema v7.*old \(_v 4\), nov \(_v missing\)/);
  const unreadable = findDanglingLinks([linked], yes, yes, { unreadable: ['broken.json'] });
  assert.equal(unreadable.ok, false);
  assert.match(unreadable.failures[0], /1 detail files are not valid JSON: broken\.json/);
  const noLinks = findDanglingLinks([{ id: 'a', detail: v7([{}, {}]) }], yes, yes);
  assert.equal(noLinks.ok, false);
  assert.match(noLinks.failures[0], /2 review rows but not one cs or oi link/);
  const badFile = findDanglingLinks([linked], yes, yes, { badFiles: ['outlets/x.json'] });
  assert.equal(badFile.ok, false);
  assert.match(badFile.failures[0], /outlets\/x\.json/);
  assert.equal(findDanglingLinks([], yes, yes).ok, false);
  assert.equal(findDanglingLinks([{ id: 'empty', detail: v7([]) }], yes, yes).ok, true, 'no review rows anywhere is not a link failure');
});

test('check-mobile-critic-links.js exits 1 on v4 files and an invalid outlet file, 0 on a good set', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const root = makeTmpDir(t, 'critic-links-');
  const data = path.join(root, 'public', 'data');
  for (const d of ['shows', 'critics', 'outlets']) fs.mkdirSync(path.join(data, d), { recursive: true });
  const write = (rel: string, body: string) => fs.writeFileSync(path.join(data, rel), body);
  write(`critics/c-${mobileBucket('jane-doe')}.json`, JSON.stringify({ v: 1, critics: { 'jane-doe': {} } }));
  write('outlets/nyt.json', '{"v":1}');
  write('shows/a.json', JSON.stringify({ _v: 4, rv: [{}] }));
  write('shows/a.social.json', JSON.stringify({ r: 1 })); // a sidecar, not a detail file
  assert.equal(isDetailFileName('a.json'), true);
  assert.equal(isDetailFileName('a.social.json'), false);
  const script = path.join(__dirname, '..', '..', 'scripts', 'check-mobile-critic-links.js');
  const run = () => { try { execFileSync(process.execPath, [script, `--root=${root}`], { stdio: 'pipe' }); return 0; } catch (e) { return (e as { status: number }).status; } };
  assert.equal(run(), 1, 'v4 detail files fail');
  write('shows/a.json', JSON.stringify(v7([{ cs: 'jane-doe', oi: 'nyt' }])));
  assert.equal(run(), 0);
  write('outlets/broken.json', '{not json');
  assert.equal(run(), 1, 'an outlet file that is not JSON fails');
});

test('writeFileSet: writes, skips unchanged, removes stale; shrink floor keeps old files', (t) => {
  const dir = makeTmpDir(t, 'critics-mobile-');
  const pat = /^c-[0-9a-f]{3}\.json$/;
  fs.writeFileSync(path.join(dir, 'other.txt'), 'x');
  let r = writeFileSet(dir, { 'c-001.json': { a: 1 }, 'c-002.json': { b: 2 } }, pat);
  assert.equal(r.written, 2);
  r = writeFileSet(dir, { 'c-001.json': { a: 1 }, 'c-003.json': { c: 3 } }, pat);
  assert.deepEqual([r.written, r.removed], [1, 1]);
  r = writeFileSet(dir, {}, pat);
  assert.ok(r.kept);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['c-001.json', 'c-003.json', 'other.txt']);
  assert.throws(() => writeFileSet(dir, { 'c-001.json': {}, 'c-003.json': {}, 'nope.json': {} }, pat));
});

test('writeFileSet replaces each file atomically (temp file + rename, no temp left behind)', (t) => {
  const dir = makeTmpDir(t, 'critics-atomic-');
  const pat = /^c-[0-9a-f]{3}\.json$/;
  writeFileSet(dir, { 'c-001.json': { a: 1 } }, pat);
  const before = fs.statSync(path.join(dir, 'c-001.json')).ino;
  writeFileSet(dir, { 'c-001.json': { a: 2 } }, pat);
  assert.notEqual(fs.statSync(path.join(dir, 'c-001.json')).ino, before, 'a new file was renamed into place, not rewritten in place');
  assert.deepEqual(fs.readdirSync(dir), ['c-001.json']);
  assert.equal(fs.readFileSync(path.join(dir, 'c-001.json'), 'utf8'), '{"a":2}');
});

test('critics and outlets are written together or not at all', (t) => {
  const critics = makeTmpDir(t, 'critics-both-');
  const outlets = makeTmpDir(t, 'outlets-both-');
  const writer = { planFileSet };
  const dirs = { critics, outlets };
  for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(outlets, `o${i}.json`), '{}');
  const criticFiles = { 'c-001.json': { v: 1, critics: { a: {} } } };
  // Outlets collapse from 10 files to 1: the critic set must not be written either.
  assert.match(decideCriticOutletWrite(writer, criticFiles, { 'o0.json': {} }, 1, dirs), /outlets: 1 files built, 10 on disk/);
  assert.equal(decideCriticOutletWrite(writer, criticFiles, Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`o${i}.json`, {}])), 1, dirs), null);
  // A fresh container with nothing on disk: zero critics or outlets is still a failure, not a clean run.
  const fresh = { critics: makeTmpDir(t, 'critics-fresh-'), outlets: makeTmpDir(t, 'outlets-fresh-') };
  assert.match(decideCriticOutletWrite(writer, {}, { 'o0.json': {} }, 0, fresh), /0 critics and 1 outlets built/);
  assert.match(decideCriticOutletWrite(writer, criticFiles, {}, 1, fresh), /1 critics and 0 outlets built/);
});

test('the detail generator warns loudly (::warning::) when the critic-link library fails to load', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'generate-mobile-show-details.js'), 'utf8');
  const fn = src.slice(src.indexOf('function getCriticLinkLib()'), src.indexOf('function criticLinksForReview('));
  assert.ok(fn.length > 0, 'getCriticLinkLib exists');
  assert.match(fn.slice(fn.indexOf('catch')), /::warning::\[mobile-show-details\] critic\/outlet links skipped/);
  assert.match(src, /criticLinksWith\(getCriticLinkLib\(\), r\)/, 'rows go through the shared isAppOutletId rule');
});

test('buildMobileOutletIndex (BRO-9116 Round 1): every outlet, most reviews first, name breaks ties, true total', () => {
  const mk = (id: string, n: string, t: 1 | 2 | 3 | 4 | null, c: number, a: number | null) => ({ v: 1, id, n, t, c, a, r: [] });
  const idx = buildMobileOutletIndex({
    b: mk('b', 'Beta', 2, 10, 70), a: mk('a', 'Alpha', 1, 10, null), c: mk('c', 'Gamma', null, 40, 55), [OUTLET_INDEX_ID]: mk(OUTLET_INDEX_ID, 'Index', 4, 999, 1),
  });
  assert.equal(idx.v, OUTLET_INDEX_SCHEMA_VERSION);
  assert.deepEqual(idx.o, [['c', 'Gamma', null, 40, 55], ['a', 'Alpha', 1, 10, null], ['b', 'Beta', 2, 10, 70]]);
  assert.equal(idx.total, 60);
});

test('buildMobileCriticFeeds: an outlet slugged "index" gets no file, so it cannot overwrite outlets/index.json', (t) => {
  t.mock.method(console, 'warn', () => {});
  const feeds = buildMobileCriticFeeds([], [{ slug: OUTLET_INDEX_ID, name: 'Index', tier: 3, reviews: [], reviewCount: 0 } as unknown as OutletProfile], new Map());
  assert.equal(feeds.outlets[OUTLET_INDEX_ID], undefined);
  assert.deepEqual(feeds.skippedOutlets, [OUTLET_INDEX_ID]);
});

test('buildMobileCriticIndex: drops thin critics, most reviews first, name breaks ties, average rounded (BRO-9116 Round 2)', () => {
  const c = (slug: string, reviewCount: number, avgScore: number | null = 70.4, primaryOutlet = 'Outlet') => ({ slug, name: slug.toUpperCase(), primaryOutlet, reviewCount, avgScore });
  const idx = buildMobileCriticIndex([c('b', 10), c('a', 10, null, ''), c('thin', CRITIC_INDEX_MIN_REVIEWS - 1), c('z', 50, 81.6)]);
  assert.equal(idx.v, 1);
  assert.equal(idx.total, 3);
  assert.deepEqual(idx.c, [['z', 'Z', 'Outlet', 50, 82], ['a', 'A', null, 10, null], ['b', 'B', 'Outlet', 10, 70]]);
});
