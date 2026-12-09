// BRO-9058: Linear caps an issue at 2000 comments; the runner's log card filled and every summary after it was lost
// while runnerHealth said "No Codex runner summary". These tests call the real functions (CLAUDE.md rule 15).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const C = require('../../scripts/lib/codex-runner-card.js');
const R = require('../../scripts/lib/codex-runner.js');

const QUOTA = 'Linear error: QUOTA_EXCEEDED An issue can have a maximum of 2000 comments';

test('isCommentQuotaError recognises the cap and nothing else', () => {
  assert.equal(C.isCommentQuotaError(QUOTA), true);
  assert.equal(C.isCommentQuotaError('max-comments-per-issue'), true);
  assert.equal(C.isCommentQuotaError({ message: 'x', linearErrors: [{ extensions: { meta: 'max-comments-per-issue' } }] }), true);
  assert.equal(C.isCommentQuotaError('ECONNRESET'), false);
  assert.equal(C.isCommentQuotaError(''), false);
  assert.equal(C.isCommentQuotaError(undefined), false);
});

test('pickCardIds: newest first, legacy last, env pins one card, junk ignored', () => {
  const nodes = [
    { identifier: 'BRO-10', title: 'Codex runner log 2026-12-09 (x)', createdAt: '2026-12-09T00:00:00Z' },
    { identifier: 'BRO-20', title: 'Codex runner log 2027-02-01 (x)', createdAt: '2027-02-01T00:00:00Z' },
    { identifier: 'BRO-30', title: 'Some other card', createdAt: '2027-03-01T00:00:00Z' },
    { identifier: 'nope', title: 'Codex runner log', createdAt: '2027-03-01T00:00:00Z' },
  ];
  assert.deepEqual(C.pickCardIds(nodes, {}), ['BRO-20', 'BRO-10', C.LEGACY_CARD]);
  assert.deepEqual(C.pickCardIds([], {}), [C.LEGACY_CARD]);
  assert.deepEqual(C.pickCardIds(nodes, { CODEX_RUNNER_CARD: 'BRO-77' }), ['BRO-77']);
});

test('readRunnerComments merges cards newest first, uses the windowed query only with a window, refuses a partial read', async () => {
  const seen = [];
  const gql = async (q, v) => {
    seen.push({ q, v });
    if (q.includes('RunnerCards')) return { issues: { nodes: [{ identifier: 'BRO-20', title: 'Codex runner log x', createdAt: '2027-01-01T00:00:00Z' }] } };
    const nodes = v.id === 'BRO-20' ? [{ body: 'new', createdAt: '2027-01-02T00:00:00Z' }] : [{ body: 'old', createdAt: '2026-12-01T00:00:00Z' }];
    return { issue: { comments: { pageInfo: { hasNextPage: false }, nodes } } };
  };
  const all = await C.readRunnerComments(gql, { sinceIso: '2026-11-01T00:00:00Z' });
  assert.deepEqual(all.map((c) => c.body), ['new', 'old']);
  assert.ok(seen.filter((s) => s.v && s.v.id).every((s) => s.q.includes('$since') && s.v.since));
  seen.length = 0;
  await C.readRunnerComments(gql, { sinceIso: null });
  assert.ok(seen.filter((s) => s.v && s.v.id).every((s) => !s.q.includes('$since') && !('since' in s.v)), 'null gte matches nothing in Linear, so no filter');
  const endless = async (q) => (q.includes('RunnerCards') ? { issues: { nodes: [] } } : { issue: { comments: { pageInfo: { hasNextPage: true, endCursor: 'c' }, nodes: [] } } });
  await assert.rejects(C.readRunnerComments(endless, { sinceIso: 'x', maxPages: 3 }), /refusing a partial read/);
});

test('postWithRotation: posts to the active card, rotates on the cap, fails loudly on anything else', async () => {
  const calls = [];
  const mk = (full) => async (card, body) => { calls.push(card); return full.has(card) ? { ok: false, out: QUOTA } : { ok: true, out: 'ok' }; };
  let cards = ['BRO-1'];
  const createCard = async (title) => { assert.match(title, /^Codex runner log \d{4}-\d{2}-\d{2}/); cards = ['BRO-2', 'BRO-1']; return null; };
  const r1 = await C.postWithRotation({ body: 'b', post: mk(new Set()), createCard, cards: async () => cards, env: {} });
  assert.deepEqual([r1.ok, r1.card, r1.rotated], [true, 'BRO-1', false]);
  const r2 = await C.postWithRotation({ body: 'b', post: mk(new Set(['BRO-1'])), createCard, cards: async () => cards, env: {} });
  assert.deepEqual([r2.ok, r2.card, r2.rotated], [true, 'BRO-2', true]);
  // Not the cap: no rotation, the error text comes back.
  const r3 = await C.postWithRotation({ body: 'b', post: async () => ({ ok: false, out: 'ECONNRESET' }), createCard: async () => { throw new Error('must not create'); }, cards: async () => ['BRO-2'], env: {} });
  assert.equal(r3.ok, false); assert.match(r3.out, /ECONNRESET/);
  // The cap hit but no new card shows up: failure, not a silent success.
  const r4 = await C.postWithRotation({ body: 'b', post: mk(new Set(['BRO-1'])), createCard: async () => null, cards: async () => ['BRO-1'], env: {} });
  assert.equal(r4.ok, false); assert.match(r4.out, /no new card/);
  // A pinned card (test or dry run) never rotates.
  const r5 = await C.postWithRotation({ body: 'b', post: mk(new Set(['BRO-9'])), createCard: async () => { throw new Error('must not create'); }, cards: async () => ['BRO-9'], env: { CODEX_RUNNER_CARD: 'BRO-9' } });
  assert.equal(r5.ok, false);
});

test('postWithRotation: a runner that finds another runner already rotated posts there and makes no second card', async () => {
  let cards = ['BRO-1'];
  const posted = [];
  const post = async (card) => { posted.push(card); return card === 'BRO-1' ? { ok: false, out: QUOTA } : { ok: true, out: 'ok' }; };
  const calls = { cards: 0 };
  const r = await C.postWithRotation({ body: 'b', post, createCard: async () => { throw new Error('must not create'); }, env: {},
    cards: async () => { calls.cards++; return calls.cards === 1 ? ['BRO-1'] : ['BRO-2', 'BRO-1']; } });
  assert.deepEqual([r.ok, r.card, r.rotated, posted], [true, 'BRO-2', true, ['BRO-1', 'BRO-2']]);
});

test('the poster asks linear-brain for a NEW card (its near-duplicate rule would reuse the full one)', () => {
  assert.match(fs.readFileSync(new URL('../../scripts/codex/post-runner-note.js', import.meta.url), 'utf8'), /'--new-anyway'/);
});

test('the BRO-9058 symptom: a full card means an empty window, and the health row must read the rotated card instead', async () => {
  const now = Date.parse('2026-12-09T12:00:00Z');
  const body = '## Codex runner 2026-12-09: 1 picked\n- Landed and Done: BRO-1\n';
  // Reading the full legacy card alone (the old reader) sees nothing in the last 24h.
  assert.equal(R.runnerHealth([], now).status, 'error');
  const gql = async (q, v) => {
    if (q.includes('RunnerCards')) return { issues: { nodes: [{ identifier: 'BRO-9098', title: 'Codex runner log 2026-12-09 (x)', createdAt: '2026-12-09T00:00:00Z' }] } };
    return { issue: { comments: { pageInfo: { hasNextPage: false }, nodes: v.id === 'BRO-9098' ? [{ body, createdAt: '2026-12-09T10:00:00Z' }] : [] } } };
  };
  const comments = await C.readRunnerComments(gql, { sinceIso: '2026-12-06T00:00:00Z' });
  assert.equal(R.runnerHealth(comments, now).status, 'pass');
});

test('class guard: no consumer hardcodes the legacy runner card as the one to read or post to', () => {
  const allow = new Set(['scripts/lib/codex-runner-card.js']);
  const files = [
    'scripts/codex/daily-runner.js', 'scripts/codex/post-runner-note.js', 'scripts/health-check.js', 'scripts/codex-lane-alarm.js',
    'scripts/lib/board-numbers.js', 'scripts/lib/board-targets.js', 'scripts/codex-ab-report.js', 'docs/cloud-routines/cloud-worker-check.md',
  ];
  for (const f of files) {
    if (allow.has(f)) continue;
    const src = fs.readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');
    const bad = src.split('\n').filter((l) => /(['"`])BRO-4745\1/.test(l) && !/^\s*(\/\/|\*|#)/.test(l));
    assert.deepEqual(bad, [], `${f} reads or posts a fixed card; use scripts/lib/codex-runner-card.js`);
  }
});
