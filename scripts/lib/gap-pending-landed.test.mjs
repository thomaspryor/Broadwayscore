// 2026-12-03: pending_push rows whose text another writer landed on origin/main
// must close as recovered, or the nightly reports a stuck upload forever.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const PL = require('./gap-pending-landed.js');

const NOW = Date.parse('2026-12-03T22:30:00Z');
const pendingRow = (key, ts, extra = {}) => ({ ts, reviewKey: key, strategy: 'ARCHIVE', outcome: 'pending_push', reason: 'accepted', url: extra.url || `https://theaterlife.com/${key}/`, bytesBefore: 2228, bytesAfter: extra.bytesAfter ?? 2210, runId: 'wayback-2872', detail: { via: 'archive.org' } });

function run(rows, origin, { dirty = [] } = {}) {
  return PL.closeLandedPendings({
    pending: PL.latestPending(rows),
    readOrigin: (k) => origin[k] || null,
    listOriginDir: (d) => Object.keys(origin).filter((k) => k.startsWith(`${d}/`)),
    isDirty: (k) => dirty.includes(k),
    nowMs: NOW,
  });
}

test('a wayback accept already on origin/main closes as recovered (the-treasurer case)', () => {
  const key = 'the-treasurer-off-broadway-2017/theater-life--isa-goldberg.json';
  const r = run([pendingRow(key, '2026-12-02T18:34:48Z')], { [key]: { url: 'x', fullText: 'a'.repeat(2228) } });
  assert.deepEqual(r.closed, [{ key, how: 'on_origin' }]);
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].outcome, 'recovered');
  assert.equal(r.rows[0].reviewKey, key);
});

test('a file renamed upstream (critic identified) closes on the sibling with the same url', () => {
  const old = 'bengal-tiger-at-the-baghdad-zoo-off-west-end-2025/camdennewjournal--unknown.json';
  const sib = 'bengal-tiger-at-the-baghdad-zoo-off-west-end-2025/camdennewjournal--lucy-popescu.json';
  const url = 'https://www.camdennewjournal.co.uk/article/review-bengal-tiger';
  const r = run([pendingRow(old, '2026-12-01T11:32:47Z', { url, bytesAfter: 3000 })], {
    [sib]: { url: `${url}/`, fullText: 'b'.repeat(3100) },
    'bengal-tiger-at-the-baghdad-zoo-off-west-end-2025/guardian--arifa-akbar.json': { url: 'https://theguardian.com/x', fullText: 'c'.repeat(5000) },
  });
  assert.deepEqual(r.closed, [{ key: old, how: 'renamed', to: sib }]);
  const outcomes = r.rows.map((x) => [x.reviewKey, x.outcome, x.reason]);
  assert.deepEqual(outcomes, [[sib, 'recovered', 'landed_on_origin_main'], [old, 'non_evidence', 'renamed_upstream']]);
});

test('a real stuck upload stays pending: not on origin, no sibling', () => {
  const key = 'some-show-2020/outlet--critic.json';
  const r = run([pendingRow(key, '2026-12-01T00:00:00Z')], {});
  assert.deepEqual(r.left, [{ key, why: 'not_on_origin' }]);
  assert.equal(r.rows.length, 0);
});

test('origin copy shorter than the accepted text stays pending (the upload did not land)', () => {
  const key = 'some-show-2020/outlet--critic.json';
  const r = run([pendingRow(key, '2026-12-01T00:00:00Z', { bytesAfter: 4000 })], { [key]: { url: 'x', fullText: 'a'.repeat(900) } });
  assert.deepEqual(r.left, [{ key, why: 'origin_copy_shorter' }]);
});

test('uncommitted locally or accepted in the last 6h stays pending (still in flight)', () => {
  const a = 'show-a-2020/o--c.json'; const b = 'show-b-2020/o--c.json';
  const origin = { [a]: { url: 'x', fullText: 'a'.repeat(3000) }, [b]: { url: 'x', fullText: 'a'.repeat(3000) } };
  const r = run([pendingRow(a, '2026-12-01T00:00:00Z'), pendingRow(b, '2026-12-03T20:00:00Z')], origin, { dirty: [a] });
  assert.deepEqual(r.left.sort((x, y) => x.key.localeCompare(y.key)), [{ key: a, why: 'uncommitted_locally' }, { key: b, why: 'too_recent' }]);
});

test('a key whose latest row is already recovered is not touched', () => {
  const key = 'show-c-2020/o--c.json';
  const rows = [pendingRow(key, '2026-12-01T00:00:00Z'), { ts: '2026-12-01T01:00:00Z', reviewKey: key, strategy: 'ARCHIVE', outcome: 'recovered', reason: 'landed_on_origin_main' }];
  const r = run(rows, { [key]: { url: 'x', fullText: 'a'.repeat(3000) } });
  assert.equal(r.rows.length, 0);
  assert.equal(r.closed.length, 0);
});
