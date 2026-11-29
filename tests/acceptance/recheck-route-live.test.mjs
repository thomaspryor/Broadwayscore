/**
 * Acceptance for BRO-7138 part 3 (route failed done claims back to work), run
 * by the nightly acceptance recheck after RECHECK-AFTER. Routing armed on
 * 2026-11-15 (recheck-route.js DEFAULT_ROUTE_FROM). Done means: the recheck
 * ran since then, every routing row since then is live (not shadow, not
 * refused unless a later night recovered), at most one batch card a night,
 * and every real failure not handed off sits in a routed batch. Reads the ledger from origin/main
 * (fetched), so it judges what CI wrote, not this checkout.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { recheckVerdict } = require('../../scripts/lib/check-env-cause.js');

const ARMED = '2026-11-15';
// Two nights after arming, so the first live night has happened.
const RECHECK_AFTER = '2026-11-17';
const due = new Date().toISOString().slice(0, 10) >= RECHECK_AFTER;

const git = (args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 }).trim();

test('BRO-7138: failed done claims are routed back to work by a live batch card', { skip: due ? false : `not due before ${RECHECK_AFTER}` }, () => {
  git(['fetch', '-q', 'origin', 'main']);
  const entries = git(['show', 'origin/main:data/audit/autonomous-recheck-ledger.jsonl'])
    .split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)
    .filter((e) => typeof e.ts === 'string' && e.ts.slice(0, 10) >= ARMED);

  const summaries = entries.filter((e) => e.event === 'recheck-summary');
  assert.ok(summaries.length >= 1, `the nightly recheck wrote no summary since ${ARMED}`);

  const routes = entries.filter((e) => e.event === 'recheck-route');
  const notLive = routes.filter((e) => e.mode !== 'live');
  assert.deepEqual(notLive.map((e) => `${e.ts} ${e.mode}`), [], 'routing rows since arming that were not live (shadow or off)');
  // One batch card per night: at most one filed (or maybe-filed) row per run.
  const landed = routes.filter((e) => e.filed || e.maybeFiled);
  const perRun = {};
  for (const e of landed) perRun[e.runId] = (perRun[e.runId] || 0) + 1;
  assert.deepEqual(Object.entries(perRun).filter(([, n]) => n > 1), [], 'more than one batch card filed in one night');
  for (const e of routes.filter((r) => r.filed)) assert.match(String(e.identifier || ''), /^BRO-\d+$/, `filed route row ${e.ts} has no card id`);

  // A card counts as routed once any live row filed (or maybe filed) it.
  // A refused night is fine if a later night routed the same cards.
  const routedAt = new Map();
  for (const e of landed) for (const id of e.cardIds || []) if (!routedAt.has(id)) routedAt.set(id, e.ts);
  const unrecovered = routes.filter((e) => !e.filed && !e.maybeFiled)
    .filter((e) => (e.cardIds || []).some((id) => !(routedAt.has(id) && routedAt.get(id) > e.ts)));
  assert.deepEqual(unrecovered.map((e) => `${e.ts} ${e.note}`), [], 'refused routing rows whose cards no later night routed');

  // Every card whose LATEST verdict is a real failure must have a disposition
  // the router recorded: routed in a batch, handed off, reopened, covered by
  // an open card (a route row's skipped.coveredBy), or its night's batch
  // overflowed. A card that failed once and passed on a later night recovered.
  const handedOff = new Set(entries.filter((e) => e.event === 'recheck-handoff' && e.handedOff).map((e) => e.cardId));
  const reopened = new Set(entries.filter((e) => e.event === 'recheck-reopen' && e.ok).map((e) => e.cardId));
  const covered = new Set();
  // Cards the router saw and chose not to route (covered, held, handed off, routed before), per night.
  for (const e of routes) for (const id of [...Object.keys((e.skipped && e.skipped.coveredBy) || {}), ...Object.keys((e.skipped && e.skipped.cards) || {})]) covered.add(id);
  const overflowRuns = new Set(routes.filter((e) => Number(e.overflow) > 0).map((e) => e.runId));
  const latest = new Map();
  for (const e of entries) if (e.event === 'recheck' && e.cardId && !e.skip) latest.set(e.cardId, e);
  // A failure under 24h old is still inside the next rewatch/nightly cycle
  // (recheck rewatch re-runs still-failing uncovered cards), so it is not a drop yet.
  const GRACE_MS = 24 * 3600 * 1000;
  const unrouted = [...latest.values()].filter((e) => recheckVerdict(e).status === 'fail'
    && !handedOff.has(e.cardId) && !reopened.has(e.cardId) && !covered.has(e.cardId)
    && !routedAt.has(e.cardId) && !overflowRuns.has(e.runId) && Date.now() - Date.parse(e.ts) > GRACE_MS);
  assert.deepEqual([...new Set(unrouted.map((e) => e.cardId))], [],
    'real recheck failures since arming that no batch card routed (routing off, threw, or skipped them)');
});
