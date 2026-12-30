// LIVE-DATA-LANE: checks the tally of the real data/collections.json, which the daily discovery job grows (BRO-9163).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { tallyCollection, normalizeTitle, pickPoints, stripBilling } = require('./collection-tally.js');
const data = require('../../data/collections.json');

test('counts each list once per show and sorts by count', () => {
  const t = tallyCollection([
    { id: 'a', outlet: 'A', ranked: true, entries: [{ title: 'X', showId: 'x' }, { title: 'Y', showId: null }, { title: 'X', showId: 'x' }] },
    { id: 'b', outlet: 'B', entries: [{ title: 'The Y', showId: null }, { title: 'X', showId: 'x' }] },
    { id: 'c', outlet: 'B', entries: [{ title: 'Z', showId: 'z' }, { title: 'X', showId: 'x' }] },
  ]);
  assert.equal(t.rows[0].showId, 'x');
  assert.equal(t.rows[0].count, 3);
  assert.equal(t.rows[0].bestRank, 1);
  assert.equal(t.rows[1].count, 2, 'unmatched titles merge by normalized title ("The Y" = "Y")');
  assert.equal(t.listCount, 3);
  assert.equal(t.outletCount, 2);
});

test('normalizeTitle folds punctuation, accents and a leading The', () => {
  assert.equal(normalizeTitle("The Curious Case of Benjamin Button"), normalizeTitle('Curious Case of Benjamin Button'));
  assert.equal(normalizeTitle('Joe Turner’s Come and Gone'), normalizeTitle("Joe Turner's Come & Gone"));
});

test('best-of-2026: points and list counts on the real data', () => {
  const t = tallyCollection(data.collections['best-of-2026'].lists);
  // BRO-9069: "Salesman leads on list count" broke on Dec 20 when Downstate tied it at 9 (and the
  // daily list finder keeps adding lists, so any leader can be caught). Existing lists are never
  // rewritten, so a show's count can only grow: pin the floor instead of the leader.
  const salesman = t.rows.find(r => r.showId === 'death-of-a-salesman-2026');
  assert.ok(salesman && salesman.count >= 9, 'Salesman is on at least 9 lists');
  // Data-independent: the top row has the most points, and points never rise down the table.
  for (let i = 1; i < t.rows.length; i++) assert.ok(t.rows[i - 1].points >= t.rows[i].points, t.rows[i].title);
  // Moth Days (Holdren No. 1, McHenry No. 3, Shaw unranked) = 10 + 8 + 5.5 at least;
  // existing lists are never rewritten, so new lists can only add points.
  assert.ok(t.rows.find(r => /Moth Days/.test(r.title)).points >= 23.5);
});

test('every collection is well formed', () => {
  for (const [slug, c] of Object.entries(data.collections)) {
    assert.match(slug, /^[a-z0-9-]+$/);
    assert.ok(c.title && c.kind && Array.isArray(c.lists), slug);
    const ids = new Set();
    for (const l of c.lists) {
      assert.ok(l.id && l.outlet && l.outletShort && l.critic && l.url, `${slug}/${l.id}`);
      assert.ok(!ids.has(l.id), `duplicate list id ${l.id}`);
      ids.add(l.id);
      assert.ok(l.entries.length > 0, `${l.id} has entries`);
      // Ranked flags were once backwards for 4 of 6 lists (NYT is chronological, Vulture/EW are numbered).
      // Every list must say what the ranked flag rests on.
      assert.equal(typeof l.ranked, 'boolean', `${l.id} ranked is a boolean`);
      assert.ok(typeof l.rankingNote === 'string' && l.rankingNote.length > 5, `${l.id} needs a rankingNote saying why it is or is not ranked`);
    }
  }
});

test('an unmatched title joins the row of the same title matched elsewhere', () => {
  const t = tallyCollection([
    { id: 'a', outlet: 'A', entries: [{ title: 'Death of a Salesman', showId: 'dos-2026' }] },
    { id: 'b', outlet: 'B', entries: [{ title: 'Death of a Salesman' }] },
  ]);
  assert.equal(t.rows.length, 1);
  assert.equal(t.rows[0].count, 2);
  assert.equal(t.rows[0].showId, 'dos-2026');
});

test('tiedAtTop counts the rows sharing the top points', () => {
  const t = tallyCollection([
    { id: 'a', outlet: 'A', entries: [{ title: 'X' }, { title: 'Y' }] },
    { id: 'b', outlet: 'B', entries: [{ title: 'Y' }, { title: 'X' }, { title: 'Z' }] },
  ]);
  assert.equal(t.tiedAtTop, 2);
  assert.equal(tallyCollection([{ id: 'a', outlet: 'A', entries: [{ title: 'X' }] }, { id: 'b', outlet: 'B', entries: [{ title: 'X' }, { title: 'Y' }] }]).tiedAtTop, 1);
  assert.equal(tallyCollection([]).tiedAtTop, 0);
});

test('list points: No. 1 = 10 down to 1, unranked = 5.5', () => {
  assert.equal(pickPoints(1), 10);
  assert.equal(pickPoints(10), 1);
  assert.equal(pickPoints(14), 1);
  assert.equal(pickPoints(null), 5.5);
});

test('points set the order: two No. 1s beat three unranked mentions', () => {
  const t = tallyCollection([
    { id: 'a', outlet: 'A', ranked: true, entries: [{ title: 'Top' }, { title: 'Wide' }] },
    { id: 'b', outlet: 'B', ranked: true, entries: [{ title: 'Top' }] },
    { id: 'c', outlet: 'C', entries: [{ title: 'Wide' }] },
    { id: 'd', outlet: 'D', entries: [{ title: 'Wide' }] },
  ]);
  // Top: 10 + 10 = 20. Wide: 9 + 5.5 + 5.5 = 20 -> tie on points, more lists wins the tiebreak.
  assert.equal(t.rows[0].title, 'Wide');
  assert.equal(t.rows[0].points, 20);
  assert.equal(t.tiedAtTop, 2);
  assert.deepEqual(t.rows[1].ranks, { a: 1, b: 1 });
  assert.equal(t.rows[0].ranks.c, null);
});

test('a staff list pick earns half an unranked pick and never a rank (owner 2026-12-22)', () => {
  const t = tallyCollection([
    { id: 'crit', outlet: 'A', ranked: true, entries: [{ title: 'X', showId: 'x' }] },
    { id: 'team', outlet: 'Playbill', staff: true, ranked: true, entries: [{ title: 'X', showId: 'x' }, { title: 'Y', showId: 'y' }] },
  ]);
  const x = t.rows.find(r => r.showId === 'x');
  assert.equal(x.points, 10 + 2.75);
  assert.equal(x.ranks.team, null, 'a staff list is never read as ranked');
  assert.equal(x.criticCount, 1);
  assert.equal(x.staffCount, 1);
  assert.equal(t.staffListCount, 1);
  assert.equal(t.criticListCount, 1);
  assert.equal(pickPoints(1, true), 2.75);
});

test('a billing line does not make a second show ("The Lost Boys: A New Musical", BRO-10337)', () => {
  const t = tallyCollection([
    { id: 'a', outlet: 'A', entries: [{ title: 'The Lost Boys', showId: 'lb' }] },
    { id: 'b', outlet: 'B', entries: [{ title: 'The Lost Boys: A New Musical', showId: null }] },
  ]);
  assert.equal(t.showCount, 1);
  assert.equal(t.rows[0].count, 2);
  assert.equal(stripBilling(normalizeTitle('Penelope: An Epic New Musical')), 'penelope');
  assert.equal(stripBilling(normalizeTitle('Copperfield! The New Musical')), 'copperfield');
  const mean = normalizeTitle('School Girls; Or, The African Mean Girls Play');
  assert.equal(stripBilling(mean), mean, 'a real title ending in "play" is untouched');
});

test('no entry on a real list joins two shows with a slash (BRO-10337)', () => {
  for (const c of Object.values(data.collections)) {
    const titles = new Set(c.lists.flatMap(l => l.entries.map(e => stripBilling(normalizeTitle(e.title)))));
    for (const e of c.lists.flatMap(l => l.entries)) {
      if (!e.title.includes('/')) continue;
      const hit = e.title.split('/').find(h => titles.has(stripBilling(normalizeTitle(h))));
      assert.equal(hit, undefined, `"${e.title}" holds another listed show: "${hit}"`);
    }
  }
});
