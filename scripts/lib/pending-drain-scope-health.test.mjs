// BRO-9893: scheduled runs sweep the open shows AND every show with a _pending dir. These pin what makes that safe:
// health is judged per scope, history spans weeks, each scope alternates tiers on its own count, every fetch is
// stamped, a link fetched in the last week is not paid for again, and that skip never clears an owner alert.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([]));
process.env.ALERT_LEDGER_PATH = path.join(os.tmpdir(), `pending-drain-bro9893-alert-ledger-${process.pid}.json`);
// The drain script reads REVIEW_TEXTS_DIR at load: point it away from the live copy.
process.env.REVIEW_TEXTS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bro9893-root-'));
process.on('exit', () => fs.rmSync(process.env.REVIEW_TEXTS_DIR, { recursive: true, force: true }));
const ds = require('./pending-drain-state.js');
const { MAX_HISTORY, REFETCH_AFTER_DAYS, scopeTurn, fetchedRecently, evaluateDrainHealth, loadState, saveState } = ds;
const { processShow } = require('../replay-pending-bylines.js');

const DAY = 864e5;
const row = (scope, over = {}) => ({ scope, inspected: 5, promoted: 0, dropped: 0, rejected: 0, tagged: 0, pending: 100, ...over });
const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bro9893-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('a dead open sweep fires even while the all-pending sweep after it keeps promoting', () => {
  const h = [];
  for (let i = 0; i < 4; i++) h.push(row('all-open'), row('all-pending', { promoted: 3 }));
  assert.equal(evaluateDrainHealth(h).zeroPromote, true);
  assert.equal(evaluateDrainHealth(h).zeroRuns, 4);
  assert.equal(evaluateDrainHealth([...h, row('all-open', { promoted: 1 })]).zeroPromote, false);
});

test('two scopes with two dead sweeps each are not four in a row', () => {
  assert.equal(evaluateDrainHealth([row('all-open'), row('all-pending'), row('all-open'), row('all-pending')]).zeroPromote, false);
});

test('a sweep that had nothing to try neither counts nor clears the count', () => {
  const idle = row('all-pending', { inspected: 0 });
  assert.equal(evaluateDrainHealth([row('all-pending'), idle, row('all-pending'), idle, row('all-pending'), row('all-pending'), idle]).zeroPromote, true);
  assert.equal(evaluateDrainHealth([idle, idle, idle, idle]).zeroPromote, false);
});

test('sweeps that only retried the hard remainder are not a stuck drain; new links all failing are', () => {
  const retry = row('all-pending', { inspected: 33, tried: 0 });
  assert.equal(evaluateDrainHealth([retry, retry, retry, retry, retry]).zeroPromote, false);
  const dead = row('all-pending', { tried: 2 });
  assert.equal(evaluateDrainHealth([dead, retry, dead, retry, dead, dead]).zeroPromote, true);
});

test('growth is seen through the two rows a scheduled run writes', () => {
  const h = [];
  for (const n of [100, 130, 160, 190]) h.push(row('all-open', { pending: n }), row('all-pending', { pending: n - 10, promoted: 10 }));
  assert.deepEqual([evaluateDrainHealth(h).growth, evaluateDrainHealth(h).delta], [true, 90]);
});

test('history holds at least two weeks of eight sweeps a day, and per-scope turns survive a save', (t) => {
  assert.ok(MAX_HISTORY >= 14 * 8);
  const dir = tmp(t);
  saveState(dir, { cursors: {}, turn: 5, turns: { 'all-open': 3, 'all-pending': 2 }, history: Array.from({ length: 300 }, (_, i) => ({ i })) });
  const s = loadState(dir);
  assert.deepEqual(s.turns, { 'all-open': 3, 'all-pending': 2 });
  assert.equal(s.history.length, MAX_HISTORY);
  assert.equal(s.history.at(-1).i, 299);
});

test('each scope alternates which tier goes first, though the two always run back to back', () => {
  const state = { turn: 4, turns: {} };
  const seen = { 'all-open': [], 'all-pending': [] };
  for (let run = 0; run < 4; run++) for (const scope of ['all-open', 'all-pending']) {
    seen[scope].push(scopeTurn(state, scope) % 2);
    state.turns[scope] = scopeTurn(state, scope) + 1; state.turn++;
  }
  for (const s of Object.values(seen)) assert.ok(s.every((v, i) => i === 0 || v !== s[i - 1]), JSON.stringify(seen));
});

test('fetchedRecently: last attempt wins, first attempt is the fallback, never-fetched and future stamps are due', () => {
  const now = Date.parse('2026-12-29T00:00:00Z');
  const ago = (d) => new Date(now - d * DAY).toISOString();
  assert.equal(fetchedRecently({ pendingLastFetchAt: ago(1), pendingFetchAttemptedAt: ago(40) }, now), true);
  assert.equal(fetchedRecently({ pendingLastFetchAt: ago(REFETCH_AFTER_DAYS + 1) }, now), false);
  assert.equal(fetchedRecently({ pendingFetchAttemptedAt: ago(2) }, now), true);
  for (const d of [{}, null, { pendingLastFetchAt: 'nope' }, { pendingLastFetchAt: ago(-3) }]) assert.equal(fetchedRecently(d, now), false);
});

const SHOW = { id: 'zz-bro9893-broadway-2026', title: 'Lantern Harbour Nights', venue: 'V', openingDate: '2026-11-01', previewsStartDate: '2026-10-10', closingDate: '2026-12-20', category: 'broadway', market: 'broadway', status: 'closed' };
const URL_ = 'https://www.example-paper.com/theater/lantern-harbour-nights-review/';
const PAGE = (author = '') => `<html><head><title>Lantern Harbour Nights review</title>${author ? `<script type="application/ld+json">${JSON.stringify({ '@type': 'NewsArticle', datePublished: '2026-11-02T08:00:00Z', author: { '@type': 'Person', name: author } })}</script>` : ''}</head><body><article>${'<p>Lantern Harbour Nights is staged with conviction and the cast of Lantern Harbour Nights delivers across both acts.</p>'.repeat(14)}</article></body></html>`;
const BODY = 'Lantern Harbour Nights is staged with conviction and its cast delivers across both acts on Broadway. '.repeat(20);

async function drain(t, stub, { html = PAGE(), at = '2026-12-29T00:00:00Z', skipRecent, landed } = {}) {
  const root = tmp(t);
  const dir = path.join(root, '_pending', SHOW.id); fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(path.join(root, SHOW.id));
  const file = path.join(dir, 'example-paper--1a2b3c4d.json');
  fs.writeFileSync(file, JSON.stringify({ showId: SHOW.id, outletId: 'example-paper', outlet: 'Example Paper', criticName: 'Unknown', url: URL_, pendingReason: 'no-byline', fullText: BODY, contentTier: 'complete', ...stub }));
  if (landed) fs.writeFileSync(path.join(root, SHOW.id, landed.name), JSON.stringify(landed.data));
  const calls = { fetch: 0, resolve: 0 };
  const r = await processShow(SHOW.id, {
    root, show: SHOW, allShows: [SHOW], explicitScope: false, dryRun: false, now: () => new Date(at), skipRecent,
    budget: { exceeded: () => false, minutes: 0 }, fetch: async () => { calls.fetch++; return { content: html, source: 'mock' }; },
    alert: async () => ({}), emit: () => {}, resolve: () => { calls.resolve++; },
  });
  return { r, calls, after: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null };
}
const FIRST = '2026-12-01T00:00:00.000Z';

test('a second no-byline attempt moves the last-fetch stamp and keeps the first one', async (t) => {
  const { r, calls, after } = await drain(t, { pendingFetchAttemptedAt: FIRST, pendingFetchAttemptResult: 'no-byline' }, { skipRecent: true });
  assert.deepEqual([calls.fetch, r.tried], [1, 0]);
  assert.equal((await drain(t, {})).r.tried, 1);
  assert.equal(after.pendingFetchAttemptedAt, FIRST);
  assert.equal(after.pendingLastFetchAt, '2026-12-29T00:00:00.000Z');
});

test('a stub kept because its target file already exists is stamped on every attempt too', async (t) => {
  const landed = { name: 'example-paper--jane-critic.json', data: { showId: SHOW.id, outletId: 'example-paper', criticName: 'Jane Critic', url: URL_, contentTier: 'stub' } };
  const { calls, after } = await drain(t, { pendingFetchAttemptedAt: FIRST, pendingFetchAttemptResult: 'x', assignedScore: 80 }, { html: PAGE('Jane Critic'), skipRecent: true, landed });
  assert.equal(calls.fetch, 1);
  assert.equal(after.pendingFetchAttemptedAt, FIRST);
  assert.equal(after.pendingLastFetchAt, '2026-12-29T00:00:00.000Z');
});

test('a link fetched this week is left alone: no fetch, not counted as tried, and the show alert is not cleared', async (t) => {
  const recent = { fullText: null, contentTier: 'stub', pendingLastFetchAt: '2026-12-27T00:00:00.000Z', pendingFetchAttemptedAt: FIRST };
  const { r, calls, after } = await drain(t, recent, { skipRecent: true });
  assert.deepEqual([calls.fetch, r.tried, r.kept, calls.resolve], [0, 0, 1, 0]);
  assert.equal(after.pendingLastFetchAt, recent.pendingLastFetchAt);
  // A skipped stub that has text cannot be what an "unrecoverable" alert is about, so it must not hold one open.
  const withText = await drain(t, { ...recent, fullText: BODY, contentTier: 'complete' }, { skipRecent: true });
  assert.deepEqual([withText.calls.fetch, withText.calls.resolve > 0], [0, true]);
  const open = await drain(t, recent, { skipRecent: false }); // the open-show sweep still tries it every run
  assert.equal(open.calls.fetch, 1);
});

test('the enrich workflow runs the all-shows drain on every schedule, with room in the job for both', () => {
  const wf = require('js-yaml').load(fs.readFileSync(new URL('../../.github/workflows/enrich-reviews.yml', import.meta.url), 'utf8'));
  const step = wf.jobs.enrich.steps.find((s) => /--all-pending/.test(s.run || '') && /replay-pending-bylines/.test(s.run));
  assert.match(step.if, /github\.event_name == 'schedule'/);
  assert.match(step.if, /PENDING_DRAIN_CATCHUP_DISABLED != '1'/);
  assert.match(step.run, /"\$DRAIN_SCOPE" != "all-pending"[^\n]*--skip-empty-body-retry/); // Sunday and a dispatch keep the retry
  assert.equal(step.env.DRAIN_SCOPE, '${{ steps.drain-scope.outputs.scope }}');
  const [, backfill, normal] = String(wf.jobs.enrich['timeout-minutes']).match(/&& (\d+) \|\| (\d+)/);
  assert.ok(Number(normal) >= 170 && Number(backfill) >= 240);
});
