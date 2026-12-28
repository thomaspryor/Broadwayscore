import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('tsx/cjs/api').register();
// BRO-9790: the real save path, with an in-memory reviews table that, like the
// real one, has no unique key except the primary key.
const { saveNewReview, insertIdFor, newReviewId } = require('../../src/lib/review-save.ts');
const { buildReviewKeySet, claimReviewKey, reviewDedupeKey } = require('../../src/lib/import-dedupe.ts');

function fakeDb({ dropNextInsertReply = false } = {}) {
  const rows = [];
  let drop = dropNextInsertReply;
  const match = (r, q) => {
    const p = new URLSearchParams(q);
    for (const [k, v] of p) {
      if (['select', 'order', 'limit'].includes(k)) continue;
      if (v === 'is.null') { if (r[k] != null) return false; continue; }
      if (v.startsWith('eq.') && String(r[k]) !== v.slice(3)) return false;
      if (v.startsWith('gte.') && !(String(r[k]) >= v.slice(4))) return false;
    }
    return true;
  };
  return {
    rows,
    deps: {
      select: async (_t, q) => ({ data: rows.filter(r => match(r, q)), error: null }),
      update: async (_t, q, u) => { const hit = rows.filter(r => match(r, q)); hit.forEach(r => Object.assign(r, u)); return { data: hit[0] ?? null, error: null }; },
      insert: async (_t, row) => {
        if (rows.some(r => r.id === row.id)) return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "reviews_pkey"' } };
        rows.push({ created_at: new Date().toISOString(), ...row });
        if (drop) { drop = false; throw new TypeError('Failed to fetch'); }
        return { data: row, error: null };
      },
    },
  };
}

const fields = { rating: 4, review_text: 'Loved it', date_seen: '2026-12-20' };

test('a retry after a lost reply keeps one row and the latest values', async () => {
  const db = fakeDb({ dropNextInsertReply: true });
  const insertId = newReviewId();
  await assert.rejects(saveNewReview({ userId: 'u', showId: 's', insertId, fields }, db.deps));
  const res = await saveNewReview({ userId: 'u', showId: 's', insertId, fields: { ...fields, rating: 4.5 } }, db.deps);
  assert.equal(res.error, null);
  assert.equal(db.rows.length, 1);
  assert.equal(db.rows[0].rating, 4.5);
});

test('an undated retry after a lost reply still keeps one row (primary key)', async () => {
  const db = fakeDb({ dropNextInsertReply: true });
  const insertId = newReviewId();
  const undated = { ...fields, date_seen: null };
  await assert.rejects(saveNewReview({ userId: 'u', showId: 's', insertId, fields: undated }, db.deps));
  const res = await saveNewReview({ userId: 'u', showId: 's', insertId, fields: undated }, db.deps);
  assert.equal(res.outcome, 'retried');
  assert.equal(db.rows.length, 1);
});

test('an exact copy saved again (stale tab, or Cancel then the same save) keeps one row', async () => {
  const db = fakeDb();
  await saveNewReview({ userId: 'u', showId: 's', insertId: newReviewId(), fields }, db.deps);
  const res = await saveNewReview({ userId: 'u', showId: 's', insertId: newReviewId(), fields: { ...fields } }, db.deps);
  assert.equal(res.outcome, 'merged');
  assert.equal(db.rows.length, 1);
});

test('a second viewing the same day with a different rating or note is added, never overwritten', async () => {
  const db = fakeDb();
  await saveNewReview({ userId: 'u', showId: 's', insertId: newReviewId(), fields }, db.deps);
  await saveNewReview({ userId: 'u', showId: 's', insertId: newReviewId(), fields: { ...fields, rating: 3 } }, db.deps);
  await saveNewReview({ userId: 'u', showId: 's', insertId: newReviewId(), fields: { ...fields, review_text: 'Better the second time' } }, db.deps);
  assert.equal(db.rows.length, 3);
  assert.deepEqual(db.rows.map(r => r.rating), [4, 3, 4]);
  assert.equal(db.rows[0].review_text, 'Loved it');
});

test('an old row with the same values is a real repeat viewing, not a copy', async () => {
  const db = fakeDb();
  db.rows.push({ id: 'old', user_id: 'u', show_id: 's', ...fields, created_at: '2026-01-01T00:00:00.000Z' });
  const res = await saveNewReview({ userId: 'u', showId: 's', insertId: newReviewId(), fields }, db.deps);
  assert.equal(res.outcome, 'inserted');
  assert.equal(db.rows.length, 2);
});

test('a different date, a different show time, or another reader is a new viewing', async () => {
  const db = fakeDb();
  await saveNewReview({ userId: 'u', showId: 's', insertId: newReviewId(), fields }, db.deps);
  await saveNewReview({ userId: 'u', showId: 's', insertId: newReviewId(), fields: { ...fields, date_seen: '2026-12-21' } }, db.deps);
  await saveNewReview({ userId: 'u', showId: 's', insertId: newReviewId(), fields: { ...fields, time_slot: 'matinee' } }, db.deps);
  await saveNewReview({ userId: 'v', showId: 's', insertId: newReviewId(), fields }, db.deps);
  assert.equal(db.rows.length, 4);
});

test('after a lost reply on show A, cancelling and rating show B never touches A', async () => {
  const db = fakeDb({ dropNextInsertReply: true });
  const ref = { current: null };
  await assert.rejects(saveNewReview({ userId: 'u', showId: 'A', insertId: insertIdFor(ref, 'A', fields), fields }, db.deps));
  const b = { ...fields, rating: 2, review_text: null };
  const res = await saveNewReview({ userId: 'u', showId: 'B', insertId: insertIdFor(ref, 'B', b), fields: b }, db.deps);
  assert.equal(res.error, null);
  assert.equal(db.rows.length, 2);
  assert.equal(db.rows.find(r => r.show_id === 'A').rating, 4);
  assert.equal(db.rows.find(r => r.show_id === 'B').rating, 2);
});

test('even a reused id for another show is refused onto the earlier row', async () => {
  const db = fakeDb();
  const id = newReviewId();
  await saveNewReview({ userId: 'u', showId: 'A', insertId: id, fields }, db.deps);
  await saveNewReview({ userId: 'u', showId: 'B', insertId: id, fields: { ...fields, rating: 1 } }, db.deps);
  assert.equal(db.rows.length, 2);
  assert.equal(db.rows.find(r => r.show_id === 'A').rating, 4);
});

test('insertIdFor keeps one id per viewing and a fresh one for another', () => {
  const ref = { current: null };
  const a1 = insertIdFor(ref, 's', { date_seen: '2026-12-20' });
  assert.equal(insertIdFor(ref, 's', { date_seen: '2026-12-20' }), a1);
  assert.notEqual(insertIdFor(ref, 's', { date_seen: '2026-12-21' }), a1);
  assert.notEqual(insertIdFor(ref, 't', { date_seen: '2026-12-21' }), a1);
});

test('import dedupe: an exact copy of one viewing is claimed once', () => {
  const keys = buildReviewKeySet([{ show_id: 'a', date_seen: '2019-01-01', rating: '4.0', review_text: null }]);
  assert.equal(claimReviewKey(keys, 'a', '2019-01-01', 4, null), true, 'already in the account (rating read as text)');
  assert.equal(claimReviewKey(keys, 'b', '2019-03-02', 4, 'Great'), false, 'first copy imports');
  assert.equal(claimReviewKey(keys, 'b', '2019-03-02', 4, 'Great'), true, 'second copy skipped');
  keys.delete(reviewDedupeKey('b', '2019-03-02', 4, 'Great'));
  assert.equal(claimReviewKey(keys, 'b', '2019-03-02', 4, 'Great'), false, 'a failed row gives its key back');
});

test('import dedupe: undated visits or same-day viewings that differ all import', () => {
  const keys = new Set();
  assert.equal(claimReviewKey(keys, 'c', null, 4, 'First time'), false);
  assert.equal(claimReviewKey(keys, 'c', null, 5, 'Second time'), false);
  assert.equal(claimReviewKey(keys, 'c', '2020-01-01', 3, null), false);
  assert.equal(claimReviewKey(keys, 'c', '2020-01-01', 4.5, null), false);
});
