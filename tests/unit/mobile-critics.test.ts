/**
 * BRO-9116: the app's critic + outlet profile files and the cs/oi link check.
 * Calls the real exported builders (CLAUDE.md rule 15) on fixture profiles:
 * no data files are read, so this runs in test.yml's blocking batch.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildMobileCritic, buildMobileOutlet, buildMobileCriticFeeds, rowDate, rowScore, newestFirst, meanScore,
  OUTLET_ROW_CAP, CRITIC_OUTLETS_MAX,
} from '../../src/lib/mobile-critics';
import { mobileBucket } from '../../src/lib/mobile-bucket';
import type { CriticProfile, OutletProfile, ProfileReview } from '../../src/lib/data-types';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { findDanglingLinks } = require('../../scripts/lib/mobile-critic-links.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { writeFileSet } = require('../../scripts/lib/people-mobile-write.js');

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

test('newestFirst puts undated last and keeps input order on ties', () => {
  const a = rev({ showSlug: 'show-a', publishDate: '2020-01-01' });
  const b = rev({ showSlug: 'show-b', publishDate: null });
  const c = rev({ showSlug: 'show-c', publishDate: '2022-01-01' });
  const d = rev({ showSlug: 'show-a', publishDate: '2022-01-01' });
  assert.deepEqual(newestFirst([a, b, c, d]).map(r => r.showSlug), ['show-c', 'show-a', 'show-a', 'show-b']);
  assert.equal(meanScore([{ reviewScore: 60 }, { reviewScore: 81 }, { reviewScore: NaN }]), 71);
  assert.equal(meanScore([]), null);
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

test('buildMobileCriticFeeds: critics land in their mobileBucket shard; bad outlet slugs throw', () => {
  const critic = { name: 'Jane Doe', slug: 'jane-doe', reviews: [rev({ showSlug: 'show-a', publishDate: '2020-01-01' })], reviewCount: 1 } as CriticProfile;
  const outlet = { slug: 'the-new-york-times', name: 'The New York Times', tier: 1, reviews: critic.reviews, reviewCount: 1 } as OutletProfile;
  const f = buildMobileCriticFeeds([critic], [outlet], ids);
  assert.deepEqual(Object.keys(f.criticShards), [mobileBucket('jane-doe')]);
  assert.equal(f.criticShards[mobileBucket('jane-doe')].v, 1);
  assert.equal(f.criticShards[mobileBucket('jane-doe')].critics['jane-doe'].r[0][0], 'show-a-2020');
  assert.ok(f.outlets['the-new-york-times']);
  assert.throws(() => buildMobileCriticFeeds([], [{ ...outlet, slug: 'Bad Slug' }], ids));
});

test('findDanglingLinks: every cs/oi must resolve (the blocking prebuild check)', () => {
  const details = [
    { id: 's1', detail: { rv: [{ cs: 'jane-doe', oi: 'the-new-york-times' }, {}] } },
    { id: 's2', detail: { rv: [{ cs: 'ghost', oi: 'Bad Id' }] } },
    { id: 's3', detail: {} },
  ];
  const r = findDanglingLinks(details, (s: string) => s === 'jane-doe', (o: string) => o === 'the-new-york-times');
  assert.equal(r.rows, 3);
  assert.equal(r.cs, 2);
  assert.equal(r.oi, 2);
  assert.deepEqual(r.dangling, [{ show: 's2', kind: 'cs', value: 'ghost' }, { show: 's2', kind: 'oi', value: 'Bad Id' }]);
});

test('writeFileSet: writes, skips unchanged, removes stale; shrink floor keeps old files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'critics-mobile-'));
  try {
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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
