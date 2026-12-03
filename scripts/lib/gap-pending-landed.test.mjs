// 2026-12-03: pending_push rows whose text another writer landed on origin/main
// must close as recovered, or the nightly reports a stuck upload forever.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const PL = require('./gap-pending-landed.js');

const NOW = Date.parse('2026-12-03T22:30:00Z');
const pendingRow = (key, ts, extra = {}) => ({ ts, reviewKey: key, strategy: 'ARCHIVE', outcome: 'pending_push', reason: 'accepted', url: extra.url || `https://theaterlife.com/${key}/`, bytesBefore: 2228, bytesAfter: extra.bytesAfter ?? 2210, runId: 'wayback-2872', detail: { via: 'archive.org' } });

// before: origin/main as of the pending row's ts (default: file absent then)
// Mirrors review-texts-checkpoint findSuccessor's url rule (same outlet prefix, same url incl. query); one match only.
function successorIn(origin) {
  return (key, info) => {
    const dir = key.split('/')[0]; const outlet = key.split('/')[1].split('--')[0];
    const m = Object.keys(origin).filter((k) => k !== key && k.startsWith(`${dir}/${outlet}--`) && String(origin[k].url).replace(/\/$/, '') === String(info.url).replace(/\/$/, ''));
    return m.length === 1 ? m[0] : null;
  };
}
function run(rows, origin, { dirty = [], before = {}, journal = [] } = {}) { // dirty: local copy differs from origin
  return PL.closeLandedPendings({
    pending: PL.latestPending(rows),
    readOrigin: (k) => origin[k] || null,
    readOriginBefore: (k) => (k in before ? before[k] : null),
    hashText: PL.sha256Text,
    findSuccessor: successorIn(origin),
    inCheckpointJournal: (k) => journal.includes(k),
    localDiffers: (k) => dirty.includes(k),
    nowMs: NOW,
  });
}

test('a wayback accept already on origin/main closes as recovered (the-treasurer case)', () => {
  const key = 'the-treasurer-off-broadway-2017/theater-life--isa-goldberg.json';
  // Real shape: bytesAfter (2210) < bytesBefore (2228); the old text was a different 2228 chars.
  const r = run([pendingRow(key, '2026-12-02T18:34:48Z')], { [key]: { url: 'x', fullText: 'n'.repeat(2210) } }, { before: { [key]: { fullText: 'o'.repeat(2228) } } });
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

test('origin copy shorter than the accepted text: pending while the local copy differs, undone (not recovered) once local equals origin', () => {
  const key = 'some-show-2020/outlet--critic.json';
  const rows = [pendingRow(key, '2026-12-01T00:00:00Z', { bytesAfter: 4000 })];
  const origin = { [key]: { url: 'x', fullText: 'a'.repeat(900) } };
  assert.deepEqual(run(rows, origin, { dirty: [key] }).left, [{ key, why: 'local_differs_from_origin' }]);
  const r = run(rows, origin);
  assert.deepEqual(r.closed, [{ key, how: 'undone', why: 'origin_copy_shorter' }]);
  assert.equal(r.rows[0].outcome, 'non_evidence');
  assert.equal(r.rows[0].reason, 'accepted_write_undone');
});

test('uncommitted locally or accepted in the last 6h stays pending (still in flight)', () => {
  const a = 'show-a-2020/o--c.json'; const b = 'show-b-2020/o--c.json';
  const origin = { [a]: { url: 'x', fullText: 'a'.repeat(3000) }, [b]: { url: 'x', fullText: 'a'.repeat(3000) } };
  const r = run([pendingRow(a, '2026-12-01T00:00:00Z'), pendingRow(b, '2026-12-03T20:00:00Z')], origin, { dirty: [a] });
  assert.deepEqual(r.left.sort((x, y) => x.key.localeCompare(y.key)), [{ key: a, why: 'local_differs_from_origin' }, { key: b, why: 'too_recent' }]);
});

test('a key whose latest row is already recovered is not touched', () => {
  const key = 'show-c-2020/o--c.json';
  const rows = [pendingRow(key, '2026-12-01T00:00:00Z'), { ts: '2026-12-01T01:00:00Z', reviewKey: key, strategy: 'ARCHIVE', outcome: 'recovered', reason: 'landed_on_origin_main' }];
  const r = run(rows, { [key]: { url: 'x', fullText: 'a'.repeat(3000) } });
  assert.equal(r.rows.length, 0);
  assert.equal(r.closed.length, 0);
});

test('REVIEWER CASE (the real treasurer row): origin still holds the OLD text, so it is never counted recovered', () => {
  const key = 'the-treasurer-off-broadway-2017/theater-life--isa-goldberg.json';
  const old = { url: 'x', fullText: 'o'.repeat(2228) };
  const rows = [pendingRow(key, '2026-12-02T18:34:48Z')];
  // local copy still holds the accepted text, unpushed: a real stuck upload, stays pending
  assert.deepEqual(run(rows, { [key]: old }, { before: { [key]: old }, dirty: [key] }).left, [{ key, why: 'local_differs_from_origin' }]);
  // local copy equals origin: the accepted write was undone; closed, not recovered
  const r = run(rows, { [key]: old }, { before: { [key]: old } });
  assert.deepEqual(r.closed, [{ key, how: 'undone', why: 'origin_unchanged_since_accept' }]);
  assert.equal(r.rows.some((x) => x.outcome === 'recovered'), false);
});

test('a row with acceptedHash closes only when origin holds exactly that text', () => {
  const key = 'show-h-2020/o--c.json';
  const accepted = 'accepted review text '.repeat(150);
  const row = { ...pendingRow(key, '2026-12-01T00:00:00Z', { bytesAfter: accepted.length }), detail: { via: 'archive.org', acceptedHash: PL.sha256Text(accepted) } };
  const ok = run([row], { [key]: { url: 'x', fullText: accepted } });
  assert.deepEqual(ok.closed, [{ key, how: 'on_origin' }]);
  const other = 'some other text of equal or greater length '.repeat(80);
  const bad = run([row], { [key]: { url: 'x', fullText: other } }, { dirty: [key] });
  assert.deepEqual(bad.left, [{ key, why: 'local_differs_from_origin' }]);
  const gone = run([row], { [key]: { url: 'x', fullText: other } });
  assert.deepEqual(gone.closed, [{ key, how: 'undone', why: 'origin_hash_differs' }]);
});

test('REVIEWER CASE: two critics sharing one url is ambiguous, not a rename', () => {
  const old = 'roundup-show-2020/outlet--unknown.json';
  const url = 'https://example.com/roundup';
  const r = run([pendingRow(old, '2026-12-01T00:00:00Z', { url, bytesAfter: 2000 })], {
    'roundup-show-2020/outlet--critic-a.json': { url, fullText: 'a'.repeat(3000) },
    'roundup-show-2020/outlet--critic-b.json': { url, fullText: 'b'.repeat(3000) },
  });
  assert.deepEqual(r.left, [{ key: old, why: 'not_on_origin' }]);
  assert.equal(r.rows.length, 0);
});

test('a renamed sibling that already existed unchanged before the accept is not a rename', () => {
  const old = 'show-r-2020/outlet--unknown.json'; const sib = 'show-r-2020/outlet--named.json';
  const url = 'https://example.com/r'; const same = { url, fullText: 's'.repeat(3000) };
  const r = run([pendingRow(old, '2026-12-01T00:00:00Z', { url, bytesAfter: 2900 })], { [sib]: same }, { before: { [sib]: same } });
  assert.deepEqual(r.left, [{ key: old, why: 'rename_origin_unchanged_since_accept' }]);
});

test('wayback recordAccepted now writes detail.acceptedHash (root cause: legacy rows carried no proof)', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const W = require('./wayback-ledger.js');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-'));
  const f = path.join(d, 'some-show-2020', 'o--c.json'); fs.mkdirSync(path.dirname(f));
  fs.writeFileSync(f, JSON.stringify({ fullText: 'hello review' }));
  const ledger = path.join(d, 'attempts.jsonl');
  W.recordAccepted({ filePath: f, url: 'https://x' }, { bytesBefore: 0, ledgerPath: ledger });
  const row = JSON.parse(fs.readFileSync(ledger, 'utf8').trim().split('\n').pop());
  assert.equal(row.outcome, 'pending_push');
  assert.equal(row.detail.acceptedHash, PL.sha256Text('hello review'));
  fs.rmSync(d, { recursive: true, force: true });
});

test('notAnUpgrade: the 8 real theater-life accepts (archive 18-24 chars shorter than stored) are skipped at the source', () => {
  const G = require('./review-text-downgrade-guard.js');
  const real = [[2156, 2132], [2860, 2838], [2361, 2343], [3042, 3024], [2228, 2210], [3075, 3057], [2815, 2793], [1205, 1187]];
  for (const [have, got] of real) assert.equal(G.notAnUpgrade({ fullText: 'x'.repeat(have), contentTier: 'complete' }, got), true, `${have}->${got}`);
  assert.equal(G.notAnUpgrade({ fullText: 'x'.repeat(2000) }, 2500), false, 'longer copy is an upgrade');
  assert.equal(G.notAnUpgrade({ fullText: 'x'.repeat(2000), wrongArticle: true }, 1500), false, 'stored text judged wrong may be replaced');
  assert.equal(G.notAnUpgrade({ fullText: '' }, 1500), false, 'empty stored text');
  assert.equal(G.notAnUpgrade(null, 1500), false, 'new file');
});

test('REVIEWER CASE: unreadable origin history (git rev-list failed) never closes, stays pending', () => {
  const key = 'show-u-2020/o--c.json';
  const r = run([pendingRow(key, '2026-12-01T00:00:00Z')], { [key]: { url: 'x', fullText: 'n'.repeat(2300) } }, { before: { [key]: undefined } });
  assert.deepEqual(r.left, [{ key, why: 'origin_history_unreadable' }]);
  assert.equal(r.rows.length, 0);
});

test('CODEX CASE: a union merge appending an older pending row last does not make a fresh accept look old', () => {
  const key = 'show-m-2020/o--c.json';
  const rows = [pendingRow(key, '2026-12-03T22:00:00Z'), pendingRow(key, '2026-11-01T00:00:00Z')];
  const r = run(rows, { [key]: { url: 'x', fullText: 'o'.repeat(2228) } }, { before: { [key]: { fullText: 'o'.repeat(2228) } } });
  assert.deepEqual(r.left, [{ key, why: 'too_recent' }]);
  assert.equal(r.rows.length, 0);
});

test('CODEX CASE: a path a checkpoint journal still holds stays pending (the journal may restore and push it)', () => {
  const key = 'show-j-2020/o--c.json'; const old = { url: 'x', fullText: 'o'.repeat(2228) };
  const r = run([pendingRow(key, '2026-12-01T00:00:00Z')], { [key]: old }, { before: { [key]: old }, journal: [key] });
  assert.deepEqual(r.left, [{ key, why: 'in_checkpoint_journal' }]);
});

test('CODEX CASE: legacy row, origin replaced by a much longer unrelated text is not counted recovered', () => {
  const key = 'show-l-2020/o--c.json';
  const r = run([pendingRow(key, '2026-12-01T00:00:00Z')], { [key]: { url: 'x', fullText: 'z'.repeat(9000) } }, { before: { [key]: { fullText: 'o'.repeat(2228) } } });
  assert.equal(r.rows.some((x) => x.outcome === 'recovered'), false);
  assert.deepEqual(r.closed, [{ key, how: 'undone', why: 'origin_copy_much_longer' }]);
});

test('CODEX CASE: urls differing only by query string are different articles, no rename', () => {
  const old = 'show-q-2020/outlet--unknown.json';
  const r = run([pendingRow(old, '2026-12-01T00:00:00Z', { url: 'https://e.com/review?id=1', bytesAfter: 2000 })], {
    'show-q-2020/outlet--someone.json': { url: 'https://e.com/review?id=2', fullText: 'a'.repeat(2100) },
  });
  assert.deepEqual(r.left, [{ key: old, why: 'not_on_origin' }]);
});

test('CODEX CASE: notAnUpgrade lets a shorter COMPLETE copy replace a partial stored text (shared guard policy)', () => {
  const G = require('./review-text-downgrade-guard.js');
  assert.equal(G.notAnUpgrade({ fullText: 'x'.repeat(3000), contentTier: 'truncated' }, 2500, 'complete'), false);
  assert.equal(G.notAnUpgrade({ fullText: 'x'.repeat(3000), contentTier: 'truncated' }, 2500, 'truncated'), true);
  assert.equal(G.notAnUpgrade({ fullText: 'x'.repeat(3000), contentTier: 'complete' }, 2500, 'complete'), true);
});

test('CLAUDE REVIEW CASE: missing evidence (empty origin text, no accepted length) stays pending, never closed as undone', () => {
  const a = 'show-e-2020/o--c.json'; const b = 'show-n-2020/o--c.json';
  const rows = [pendingRow(a, '2026-12-01T00:00:00Z'), pendingRow(b, '2026-12-01T00:00:00Z', { bytesAfter: 0 })];
  const r = run(rows, { [a]: { url: 'x', fullText: '' }, [b]: { url: 'x', fullText: 'n'.repeat(2000) } }, { before: { [b]: { fullText: 'o'.repeat(1000) } } });
  assert.deepEqual(r.left.sort((x, y) => x.key.localeCompare(y.key)), [{ key: a, why: 'origin_empty' }, { key: b, why: 'no_accepted_length' }]);
  assert.equal(r.rows.length, 0);
});
