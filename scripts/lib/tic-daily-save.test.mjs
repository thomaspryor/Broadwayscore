// BRO-8054: a refused or failed shows.json save must not drop a whole TIC batch, and a transient
// failure must not be remembered as a final refusal (reviewers found both in the first version).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { saveAddedShows } = require('./tic-daily.js');

const setup = () => {
  const doc = { shows: [{ id: 'old' }, { id: 'a' }, { id: 'b' }, { id: 'c' }] };
  const added = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const nextSeen = {
    1: { reason: 'added', id: 'a', retry: false, on: 'd' },
    2: { reason: 'added', id: 'b', retry: false, on: 'd' },
    3: { reason: 'added', id: 'c', retry: false, on: 'd' },
    9: { reason: 'virtual', retry: false, on: 'd' },
  };
  return { doc, added, nextSeen };
};
const ids = (doc) => doc.shows.map((s) => s.id);

test('a clean batch save returns every entry and leaves seen alone', () => {
  const { doc, added, nextSeen } = setup();
  const out = saveAddedShows(doc, added, { save: () => {}, nextSeen, today: 'T' });
  assert.deepEqual(out.map((a) => a.id), ['a', 'b', 'c']);
  assert.equal(nextSeen[2].reason, 'added');
});

test('one duplicate refusal blocks only its own row; the others still land', () => {
  const { doc, added, nextSeen } = setup();
  const save = (d) => { if (d.shows.some((s) => s.id === 'b')) throw new Error('shows-write-guard: refusing to write 1 new duplicate show row(s)\n  - b'); };
  const out = saveAddedShows(doc, added, { save, nextSeen, today: 'T' });
  assert.deepEqual(out.map((a) => a.id), ['a', 'c']);
  assert.deepEqual(ids(doc), ['old', 'a', 'c']);
  assert.equal(nextSeen[2].retry, false);
  assert.match(nextSeen[2].reason, /^write-refused:.*duplicate/);
  assert.equal(nextSeen[1].reason, 'added');
  assert.equal(nextSeen[9].reason, 'virtual', 'unrelated entries untouched');
});

test('RED-THEN-GREEN: a transient failure is retried tomorrow, never stored as a final refusal', () => {
  const { doc, added, nextSeen } = setup();
  const save = () => { throw new Error('timed out after 30000ms waiting for lock'); };
  const out = saveAddedShows(doc, added, { save, nextSeen, today: 'T' });
  assert.deepEqual(out, []);
  assert.deepEqual(ids(doc), ['old']);
  assert.deepEqual(Object.keys(nextSeen), ['9'], 'added entries forgotten so pickCandidates sees them again');
});

test('the log names each row that did not land', () => {
  const { doc, added, nextSeen } = setup();
  const lines = [];
  saveAddedShows(doc, added, { save: () => { throw new Error('boom'); }, nextSeen, today: 'T', log: (m) => lines.push(m) });
  assert.equal(lines.length, 3);
  assert.match(lines[0], /id a: .*will retry.*boom/);
});

test('BRO-8450: a new row whose openingDate equals a same-title sibling drops alone; the rest of the batch lands', () => {
  const doc = { shows: [
    { id: 'tale-2026', title: "The Winter's Tale", openingDate: '2026-10-23', market: 'regional' },
    { id: 'carol-new', title: 'A Christmas Carol', openingDate: '2026-11-24', market: 'regional' },
    { id: 'tale-new', title: "The Winter's Tale", openingDate: '2026-10-23', market: 'regional' },
  ] };
  const added = [{ id: 'carol-new' }, { id: 'tale-new' }];
  const nextSeen = { 1: { reason: 'added', id: 'carol-new', retry: false, on: 'd' }, 2: { reason: 'added', id: 'tale-new', retry: false, on: 'd' } };
  const lines = [];
  let saved = null;
  const out = saveAddedShows(doc, added, { save: (d) => { saved = d.shows.map((s) => s.id); }, nextSeen, today: 'T', log: (m) => lines.push(m) });
  assert.deepEqual(out.map((a) => a.id), ['carol-new']);
  assert.deepEqual(saved, ['tale-2026', 'carol-new']);
  assert.equal(nextSeen[1].reason, 'added');
  assert.deepEqual(nextSeen[2], { reason: 'date-collision:tale-2026', retry: true, on: 'T' }, 'retry verdict: behind never-seen ids, judged again');
  assert.match(lines[0], /tale-new: not added, openingDate equals same-title sibling \(tale-2026\)/);
});

test('BRO-8450: an openingDate match is found even when an earlier sibling only matches previews', () => {
  const doc = { shows: [
    { id: 'p', title: 'Hamlet', openingDate: '2026-01-01', previewsStartDate: '2026-10-01' },
    { id: 'o', title: 'Hamlet', openingDate: '2026-10-20' },
    { id: 'new', title: 'Hamlet', openingDate: '2026-10-20', previewsStartDate: '2026-10-01' },
  ] };
  const nextSeen = { 1: { reason: 'added', id: 'new' } };
  const out = saveAddedShows(doc, [{ id: 'new' }], { save: () => {}, nextSeen, today: 'T' });
  assert.deepEqual(out, []);
  assert.equal(nextSeen[1].reason, 'date-collision:o');
});

test('BRO-8450: a duplicate verdict pointing at a dropped row is forgotten', () => {
  const doc = { shows: [{ id: 'old', title: 'Hamlet', openingDate: '2026-10-20' }, { id: 'a', title: 'Hamlet', openingDate: '2026-10-20' }] };
  const nextSeen = { 1: { reason: 'added', id: 'a' }, 2: { reason: 'duplicate:a', retry: false }, 3: { reason: 'duplicate:old', retry: false } };
  saveAddedShows(doc, [{ id: 'a' }], { save: () => {}, nextSeen, today: 'T' });
  assert.equal(nextSeen[2], undefined);
  assert.equal(nextSeen[3].reason, 'duplicate:old', 'verdicts on landed rows stay');
});

test('BRO-8450: a colliding remount hands its seen entry back to the prior row whatever its reason', () => {
  const doc = { shows: [{ id: 'old', title: 'Hamlet', openingDate: '2026-10-20' }, { id: 'r', title: 'Hamlet', openingDate: '2026-10-20' }] };
  const nextSeen = { 1: { reason: 'stale-old-reason', id: 'r', remountCheckedOn: 'X', listed: 4 } };
  saveAddedShows(doc, [{ id: 'r', remountOf: 'old' }], { save: () => {}, nextSeen, today: 'T' });
  assert.equal(nextSeen[1].id, 'old');
  assert.equal(nextSeen[1].remountCheckedOn, undefined);
  assert.equal(nextSeen[1].listed, 4);
});

test('BRO-8450: two new rows sharing a date: the later one lands, not both dropped', () => {
  const doc = { shows: [{ id: 'x', title: 'Hamlet', openingDate: '2026-10-20' }, { id: 'y', title: 'Hamlet', openingDate: '2026-10-20' }] };
  const nextSeen = { 1: { reason: 'added', id: 'x' }, 2: { reason: 'added', id: 'y' } };
  const out = saveAddedShows(doc, [{ id: 'x' }, { id: 'y' }], { save: () => {}, nextSeen, today: 'T' });
  assert.deepEqual(out.map((a) => a.id), ['y']);
});
