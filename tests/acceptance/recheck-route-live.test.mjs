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
// BRO-8816: routing records a per-card skip reason (and a row for an empty batch) from this night on.
const REASONS_FROM = '2026-12-06';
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
  // mode 'error' rows (routing threw) are judged per card below: their route-error reason is never accepted.
  const notLive = routes.filter((e) => e.mode !== 'live' && e.mode !== 'error');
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

  // BRO-8816: judge each failing card by its LATEST verdict, then by what happened to the
  // failure. A card is accounted for when ANY of these holds:
  //   - its latest real verdict is a pass (a later night passed it), or it has no real verdict
  //   - a later (or same-night) hand-off, reopen, park or queue moved it to a worker
  //   - a live batch card filed it, on any night
  //   - a route row for that night recorded a skip reason for it (handed-off, held, routed,
  //     covered-open, exhausted, overflow). 'route-error' is NOT an accepted reason.
  const OK_REASONS = new Set(['handed-off', 'held', 'routed', 'covered-open', 'exhausted', 'overflow']);
  // Overflow only waits for the next night's batch: it is not a disposition after three days.
  const reasonOk = (r, cardId, row) => {
    const why = (r.reasons || {})[cardId];
    if (why === 'overflow') return Date.parse(r.ts) - Date.parse(row.ts) < 3 * 86400000 && Date.now() - Date.parse(row.ts) < 3 * 86400000;
    return OK_REASONS.has(why) || !!(r.skipped && r.skipped.coveredBy && r.skipped.coveredBy[cardId])
      || (!r.reasons && Number(r.overflow) > 0 && r.runId === row.runId); // legacy rows: the whole run's overflow was excused
  };
  const real = entries.filter((e) => e.event === 'recheck' && e.cardId && !e.skip && !recheckVerdict(e).envCause);
  const latest = new Map();
  for (const e of real) latest.set(e.cardId, e);
  const moved = (e) => (e.event === 'recheck-handoff' && e.handedOff)
    || (e.event === 'recheck-reopen' && ['reopened', 'parked', 'queued'].includes(e.action) && (e.ok || e.action === 'queued'));
  const unrouted = [];
  for (const [cardId, row] of latest) {
    if (recheckVerdict(row).status !== 'fail') continue; // later pass clears it
    if (routedAt.has(cardId)) continue;
    const sinceFail = entries.filter((e) => e.cardId === cardId && String(e.ts) >= String(row.ts));
    if (sinceFail.some(moved)) continue;
    // Same night or later. Older rows (before reasons existed) still named open-card cover in skipped.coveredBy.
    const reasoned = routes.some((r) => String(r.ts) >= String(row.ts) && reasonOk(r, cardId, row));
    if (reasoned) continue;
    // A run that never wrote its summary died before routing; its failures come back through the
    // rewatch on a later night. Rewatch takes five cards a night, oldest first, so give it a week, then it counts as dropped.
    const runDone = entries.some((e) => e.event === 'recheck-summary' && e.runId === row.runId);
    // Age counts from the first of the trailing consecutive dead-run failures, so repeated dead runs cannot reset it.
    let firstFail = row.ts;
    for (const e of [...real.filter((x) => x.cardId === cardId)].reverse()) { if (recheckVerdict(e).status !== 'fail' || entries.some((x) => x.event === 'recheck-summary' && x.runId === e.runId)) break; firstFail = e.ts; }
    if (!runDone && Date.now() - Date.parse(firstFail) < 7 * 86400000) continue;
    // Nights before REASONS_FROM wrote no row at all when the batch came out empty (every failure
    // handed off, covered or routed before), so a finished run's silence cannot be told from a drop.
    if (runDone && String(row.ts).slice(0, 10) < REASONS_FROM && !routes.some((r) => r.runId === row.runId)) continue;
    // An earlier real failure that was never routed also counts when a later night re-failed it
    // (the latest row stands for the card), so only the latest verdict is judged.
    unrouted.push(cardId);
  }
  assert.deepEqual(unrouted, [],
    'cards whose latest recheck is a real failure that no batch card routed, no worker took, and no route row explained (routing off, threw, or skipped them silently)');
});
