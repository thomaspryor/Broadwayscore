import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('tsx/cjs/api').register();
// BRO-9790: the real save path, with an in-memory reviews table that, like the
// real one, has no unique key except the primary key.
const { saveNewReview, sameViewingFilter, newReviewId } = require('../../src/lib/review-save.ts');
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
        rows.push({ ...row });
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

test('a stale second tab saving the same viewing updates it instead of adding one', async () => {
  const db = fakeDb();
  await saveNewReview({ userId: 'u', showId: 's', insertId: newReviewId(), fields }, db.deps);
  const res = await saveNewReview({ userId: 'u', showId: 's', insertId: newReviewId(), fields: { ...fields, rating: 3 } }, db.deps);
  assert.equal(res.outcome, 'merged');
  assert.equal(db.rows.length, 1);
  assert.equal(db.rows[0].rating, 3);
});

test('a different date, a different show time, or another reader is a new viewing', async () => {
  const db = fakeDb();
  await saveNewReview({ userId: 'u', showId: 's', insertId: newReviewId(), fields }, db.deps);
  await saveNewReview({ userId: 'u', showId: 's', insertId: newReviewId(), fields: { ...fields, date_seen: '2026-12-21' } }, db.deps);
  await saveNewReview({ userId: 'u', showId: 's', insertId: newReviewId(), fields: { ...fields, time_slot: 'matinee' } }, db.deps);
  await saveNewReview({ userId: 'v', showId: 's', insertId: newReviewId(), fields }, db.deps);
  assert.equal(db.rows.length, 4);
});

test('undated saves are never merged (repeat undated viewings are allowed)', () => {
  assert.equal(sameViewingFilter('u', 's', { date_seen: null }), null);
});

test('import dedupe: the same viewing twice in one file is claimed once', () => {
  const keys = buildReviewKeySet([{ show_id: 'a', date_seen: '2019-01-01' }]);
  assert.equal(claimReviewKey(keys, 'a', '2019-01-01'), true, 'already in the account');
  assert.equal(claimReviewKey(keys, 'b', '2019-03-02'), false, 'first copy imports');
  assert.equal(claimReviewKey(keys, 'b', '2019-03-02'), true, 'second copy skipped');
  keys.delete(reviewDedupeKey('b', '2019-03-02'));
  assert.equal(claimReviewKey(keys, 'b', '2019-03-02'), false, 'a failed row gives its key back');
});
