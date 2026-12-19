import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { nextLivesOf, mergeAnnounced } = require('../../scripts/lib/next-lives.js');
const { announcedTour } = require('../../scripts/discover-running-tours.js');

// Owner (Dec 15): Two Strangers' Off-Broadway move and announced tour were both missed.
const bway = { id: 'two-strangers-bway-2025', slug: 'two-strangers', title: 'Two Strangers (Carry a Cake Across New York)', market: 'broadway', category: 'broadway', status: 'closed', openingDate: '2025-11-20', closingDate: '2026-11-29' };
const ob = { id: 'ts-ob', slug: 'two-strangers-carry-a-cake-across-new-york-off-broadway', title: 'Two Strangers (Carry a Cake Across New York)', market: 'broadway', category: 'off-broadway', status: 'upcoming', previewsStartDate: '2027-03-22' };
const oldWe = { id: 'ts-we', slug: 'ts-we', title: 'Two Strangers (Carry a Cake Across New York)', market: 'west-end', status: 'closed', openingDate: '2024-04-23' };

test('an unlinked Off-Broadway production of the same new work is its next life', () => {
  const n = nextLivesOf(bway, [bway, ob, oldWe], '2026-12-15');
  assert.deepEqual(n, [{ where: 'Off-Broadway', start: '2027-03-22', started: false }]);
});

test('an announced tour with no dates is listed; a dated tour of the same show wins over it', () => {
  const n = nextLivesOf(bway, [bway], '2026-12-15', { announced: [{ slug: 'two-strangers', parentId: 'two-strangers-bway-2025', firstDate: null }] });
  assert.deepEqual(n, [{ where: 'National tour', start: null, started: false, announced: true, year: null }]);
  const y = nextLivesOf(bway, [bway], '2026-12-15', { announced: [{ parentId: 'two-strangers-bway-2025', firstDate: null, tourYear: 2027 }] });
  assert.equal(y[0].year, 2027);
  const tour = { slug: 't', market: 'tour', tourOf: 'two-strangers-bway-2025', status: 'upcoming', openingDate: '2027-09-10' };
  const m = nextLivesOf(bway, [bway, tour], '2026-12-15', { announced: [{ parentId: 'two-strangers-bway-2025' }] });
  assert.equal(m.length, 1);
  assert.equal(m[0].announced, undefined);
});

test('a revival never matches by title alone, and a same-title production long after closing is unrelated', () => {
  const hamlet = { id: 'hamlet-2026', slug: 'hamlet-2026', title: 'Hamlet', market: 'broadway', category: 'broadway', isRevival: true, status: 'open', openingDate: '2026-10-01' };
  const obHamlet = { id: 'h-ob', slug: 'h-ob', title: 'Hamlet', market: 'broadway', category: 'off-broadway', status: 'upcoming', previewsStartDate: '2027-02-01' };
  assert.deepEqual(nextLivesOf(hamlet, [hamlet, obHamlet], '2026-12-15'), []);
  const late = { ...ob, slug: 'late', id: 'late', previewsStartDate: '2031-01-01' };
  assert.deepEqual(nextLivesOf(bway, [bway, late], '2026-12-15'), []);
});

test('announcedTour: a tracked production page with no dates, or only far-off dates; never an ended tour', () => {
  const cls = { class: 'production', parentId: 'two-strangers-bway-2025' };
  const now = new Date('2026-12-15T00:00:00Z');
  // An empty page is an old tour with no dates listed, not an announcement.
  assert.equal(announcedTour({ slug: 'mary-poppins', scheduleUrl: 'u', html: '<html><h2>History</h2>North American Tour 2009–2011</html>', result: { kind: 'nothing-running', pageClass: cls }, now }), null);
  const html = '<div>History North American Tour 2027&#8211; Union status : TBA Announced : Thursday, May 21, 2026 ( source )</div>';
  const ann = announcedTour({ slug: 'two-strangers', scheduleUrl: 'u', html, result: { kind: 'nothing-running', pageClass: cls }, now });
  assert.deepEqual(ann, { slug: 'two-strangers', parentId: 'two-strangers-bway-2025', url: 'u', firstDate: null, tourYear: 2027, announcedOn: 'May 21, 2026' });
  assert.equal(announcedTour({ slug: 's', scheduleUrl: 'u', html: '', result: { kind: 'event', pageClass: { class: 'event' } } }), null);
  assert.equal(announcedTour({ slug: 's', scheduleUrl: 'u', html: '', result: { kind: 'nothing-running', pageClass: { class: 'production' } } }), null);
});

test('mergeAnnounced keeps pages not read this run, replaces read ones, drops unknown parents', () => {
  const shows = [bway, { id: 'x', slug: 'x' }];
  const prev = [{ slug: 'two-strangers', parentId: 'two-strangers-bway-2025', seenAt: '2026-12-01' }, { slug: 'gone', parentId: 'x', seenAt: '2026-12-01' }, { slug: 'orphan', parentId: 'nope' }];
  const out = mergeAnnounced(prev, [{ slug: 'two-strangers', parentId: 'two-strangers-bway-2025' }], ['two-strangers', 'gone'], shows, '2026-12-15T00:00:00Z');
  assert.deepEqual(out.map((a) => [a.slug, a.seenAt, a.lastSeen]), [['two-strangers', '2026-12-01', '2026-12-15T00:00:00Z']]);
});

test('review fixes: fringe is not the West End, the origin market gets no title match, no start means no title match', () => {
  const hp = { id: 'hp', slug: 'hp', title: 'Harry Potter and the Cursed Child', market: 'broadway', category: 'broadway', status: 'open', openingDate: '2018-04-22' };
  const weOrigin = { id: 'hp-we', slug: 'hp-we', title: 'Harry Potter and the Cursed Child', market: 'west-end', category: 'west-end', status: 'closed', openingDate: '2016-07-30' };
  const weNew = { id: 'hp-we2', slug: 'hp-we2', title: 'Harry Potter and the Cursed Child', market: 'west-end', category: 'west-end', status: 'open', previewsStartDate: '2026-10-09' };
  assert.deepEqual(nextLivesOf(hp, [hp, weOrigin, weNew], '2026-12-15'), []);
  const al = { id: 'al', slug: 'al', title: 'Aladdin', market: 'broadway', category: 'broadway', status: 'open', openingDate: '2014-03-20' };
  const fringe = { id: 'al-f', slug: 'al-f', title: 'Aladdin', market: 'west-end', category: 'off-west-end', status: 'upcoming', previewsStartDate: '2027-12-07' };
  assert.deepEqual(nextLivesOf(al, [al, fringe], '2026-12-15'), []);
  assert.deepEqual(nextLivesOf({ ...bway, openingDate: undefined, previewsStartDate: undefined }, [ob], '2026-12-15'), []);
  assert.deepEqual(nextLivesOf({ ...bway, tags: ['revival'] }, [bway, ob], '2026-12-15'), []);
});

test('mergeAnnounced drops a page Tours To You no longer lists as a production', () => {
  const prev = [{ slug: 'two-strangers', parentId: 'two-strangers-bway-2025' }];
  assert.equal(mergeAnnounced(prev, [], [], [bway], '2026-12-15T00:00:00Z', ['other']).length, 0);
  assert.equal(mergeAnnounced(prev, [], [], [bway], '2026-12-15T00:00:00Z', ['two-strangers']).length, 1);
});
