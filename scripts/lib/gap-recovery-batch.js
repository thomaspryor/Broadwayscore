'use strict';
/**
 * gap-recovery-batch.js (lib): the pure decisions behind scripts/gap-recovery-batch.js
 * (BRO-7944): chained, checkpointed rounds of the gap-recovery driver.
 *
 *  - checkpointCadence: how often a round commits+pushes accepted text. Never more than
 *    10 accepted reviews or 10 minutes uncommitted, whatever the env asks for.
 *  - orphanAccepts: accepted reviews (latest ledger row pending_push) that a killed round
 *    wrote to disk but never committed. The next round adopts and lands them instead of
 *    losing the text or redoing the fetch.
 *  - stopDecision: stop after two failed pushes or a round that attempted nothing (BRO-8628: a spent paid cap switches to free-only rounds instead).
 *  - buildRoundRow: one counts-only summary row per round.
 */
const MAX_ACCEPTS_BETWEEN_CHECKPOINTS = 10;
const MAX_MINUTES_BETWEEN_CHECKPOINTS = 10;
const MAX_FAILED_PUSHES = 2;

function posInt(v, d) { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : d; }

/** @returns {{everyAccepts:number, maxMs:number}} clamped to the 10 / 10-minute ceiling */
function checkpointCadence(env = process.env, defaults = { accepts: 5, minutes: 2 }) {
  const accepts = Math.min(posInt(env.GAP_CHECKPOINT_EVERY, defaults.accepts), MAX_ACCEPTS_BETWEEN_CHECKPOINTS);
  const minutes = Math.min(Number(env.GAP_CHECKPOINT_MAX_MIN) > 0 ? Number(env.GAP_CHECKPOINT_MAX_MIN) : defaults.minutes, MAX_MINUTES_BETWEEN_CHECKPOINTS);
  return { everyAccepts: accepts, maxMs: Math.round(minutes * 60000) };
}

/**
 * Pending-push reviews whose accepted text is on disk, uncommitted, in the clone.
 * @param {Map<string, {bytesAfter:number}>} pending reviewKey -> info (L.pendingPushInfo)
 * @param {{readText:(key:string)=>string|null, isDirty:(key:string)=>boolean, landed?:Set<string>}} io
 * @returns {{adopt: string[], gone: string[]}} adopt = text present+uncommitted and matches the accepted length;
 *          gone = pending, not landed and not adoptable (no text, clean in git, or length differs); reported, never silently dropped
 */
function orphanAccepts(pending, io) {
  const adopt = []; const gone = [];
  for (const [key, info] of pending) {
    if (io.landed && io.landed.has(key)) continue;
    const text = io.readText(key);
    // acceptedHash (when the row has one) proves the dirty file is still OUR accepted text, not an equal-length replacement.
    const hashOk = !info.acceptedHash || !io.hashText || io.hashText(text) === info.acceptedHash;
    if (text !== null && io.isDirty(key) && Number.isFinite(info.bytesAfter) && text.length === info.bytesAfter && hashOk) adopt.push(key);
    else gone.push(key); // missing, clean (committed or reset), or changed since the accept: reported, never dropped
  }
  return { adopt: adopt.sort(), gone: gone.sort() };
}

/**
 * @param {{failedPushes:number, spend:{bd:number, serp:number}, cap:{bd:number|null, serp:number|null}, roundsDone:number, rounds:number, lastRoundWork:number}} s
 * @returns {{stop:boolean, why:string|null}}
 */
function stopDecision(s) {
  if (s.failedPushes >= MAX_FAILED_PUSHES) return { stop: true, why: `${s.failedPushes} failed pushes` };
  // BRO-8628: a spent paid cap no longer stops the batch; the next round runs free-only (see roundMode).
  if (s.roundsDone >= s.rounds) return { stop: true, why: 'rounds complete' };
  if (s.roundsDone > 0 && s.lastRoundWork === 0) return { stop: true, why: 'last round attempted nothing (nothing eligible)' };
  return { stop: false, why: null };
}

/** Strategies that spend nothing paid (no Bright Data, no SERP). URL_FIND can use paid SERP, so it is out. */
const FREE_ONLY_STRATEGIES = Object.freeze(['REFETCH_FREE', 'BROWSER_SESSION', 'ARCHIVE']);

/**
 * BRO-8628: 'paid' while every capped paid lane has budget left, else 'free_only'.
 * A cap of 0 (or a spent one) is exhausted: the driver reads 0 as unlimited, so it is never passed on.
 */
function roundMode(cap, spend) {
  const gone = (c, u) => c != null && u >= c;
  return gone(cap.bd, spend.bd) || gone(cap.serp, spend.serp) ? 'free_only' : 'paid';
}

/** Driver args for a free-only round: replaces any operator --strategy with the free subset it allows. */
function freeOnlyArgs(passthrough) {
  const op = (passthrough.find((a) => a.startsWith('--strategy=')) || '').slice(11).split(',').map((x) => x.trim()).filter(Boolean);
  const keep = op.length ? FREE_ONLY_STRATEGIES.filter((x) => op.includes(x)) : [...FREE_ONLY_STRATEGIES];
  if (!keep.length) return null; // the operator asked only for paid strategies: nothing free to run
  return [...passthrough.filter((a) => !a.startsWith('--strategy=')), `--strategy=${keep.join(',')}`];
}

/**
 * BRO-8628: the driver's paid-budget env for a round. Never 0 (the driver reads 0 as unlimited), including a 0
 * inherited from the operator's env; a free-only round pins both to 1 as defense in depth behind the strategy filter.
 */
function paidBudgetEnv(rem, mode, env = process.env) {
  const one = (remaining, inherited) => {
    if (mode === 'free_only') return '1';
    if (remaining != null && remaining > 0) return String(remaining);
    return Number(inherited) === 0 && inherited !== undefined && inherited !== '' ? '1' : undefined;
  };
  const out = {};
  const bd = one(rem.bd, env.BD_REQ_BUDGET); if (bd !== undefined) out.BD_REQ_BUDGET = bd;
  const sp = one(rem.serp, env.SERP_QUERY_BUDGET); if (sp !== undefined) out.SERP_QUERY_BUDGET = sp;
  return out;
}

/** Remaining per-round env budgets from the batch-level cap. */
function remainingBudget(cap, spend) {
  const rem = (c, u, d) => (c == null ? d : Math.max(0, c - u));
  return { bd: rem(cap.bd, spend.bd, null), serp: rem(cap.serp, spend.serp, null) };
}

function buildRoundRow({ mode = 'paid', batchId, round, startedAt, endedAt, exit, summary, spendTotal, stopWhy = null, adopted = 0, orphansGone = 0 }) {
  const s = summary || {};
  return {
    ts: endedAt, batchId, round, mode, startedAt, endedAt, exit,
    attempted: s.attempted || 0, accepted: s.accepted || 0, landed: s.landed || 0,
    byStrategy: Object.fromEntries(Object.entries(s.byStrategy || {}).map(([k, v]) => [k, { attempted: v.attempted, accepted: v.accepted }])),
    adopted, orphansGone,
    timeBudgetHit: !!s.timeBudgetHit, ceilingHit: !!s.ceilingHit, pushFailed: !!(s.pushFailed || s.pushRetryFailed),
    spend: s.spend || null, spendTotal: spendTotal || null, error: s.error || null, stopWhy,
  };
}

/**
 * BRO-8277: what one round spent, for the batch-wide cap. A round with no summary
 * (killed, timed out) has unknown spend: assume its whole allowance. A dry run
 * spends nothing; its summary carries no spend field and used to be booked as a
 * full allowance, so one dry-run batch "used up" the cap (25 BD / 60 SERP each).
 */
function roundSpend(summary, rem) {
  if (summary && summary.spend) return { bd: summary.spend.bd || 0, serp: summary.spend.serp || 0 };
  if (summary && summary.mode === 'dry_run') return { bd: 0, serp: 0 };
  return { bd: rem.bd == null ? 0 : rem.bd, serp: rem.serp == null ? 0 : rem.serp };
}

/**
 * Outlet ids the DRIVER will scope to: exactly its own parse (first `--outlet=a,b` only; a bare
 * `--outlet x` is not scoped by the driver). The lane lock must cover what the child really runs.
 */
function outletsFromArgs(args) {
  const hit = args.find((a) => a.startsWith('--outlet='));
  return hit ? [...new Set(hit.slice(9).split(',').map((x) => x.trim()).filter(Boolean))] : [];
}

/**
 * BRO-8529: the driver env a round's SERP allowance needs to reach URL_FIND. --serp-cap only
 * set SERP_QUERY_BUDGET, but URL_FIND has two caps of its own: GAP_URL_FIND_SERP_MAX (paid
 * SERP invocations per process, default 15, gap-strategies.js) and GAP_URL_FIND_MAX_PER_RUN
 * (full slots, default 12). So the 2026-11-30 "200-query probe" could spend ~12-15 per round
 * (43 of its first 62 rows read skipped_paid). Every invocation spends >= 1 query and
 * SERP_QUERY_BUDGET still caps the total, so raising both to the round's remaining queries
 * cannot overspend. An operator's explicit env value wins. Pure.
 * @param {number|null} remSerp remaining SERP queries for the round (null = no batch cap)
 * @param {object} [env] process env (explicit settings win)
 * @returns {object} env additions
 */
function urlFindSpendEnv(remSerp, env = process.env) {
  if (remSerp == null || !(remSerp > 0)) return {};
  const out = {};
  if (!env.GAP_URL_FIND_SERP_MAX) out.GAP_URL_FIND_SERP_MAX = String(remSerp);
  if (!env.GAP_URL_FIND_MAX_PER_RUN) out.GAP_URL_FIND_MAX_PER_RUN = String(remSerp);
  return out;
}

module.exports = { paidBudgetEnv, roundMode, freeOnlyArgs, FREE_ONLY_STRATEGIES, urlFindSpendEnv, roundSpend, outletsFromArgs, checkpointCadence, orphanAccepts, stopDecision, remainingBudget, buildRoundRow, MAX_ACCEPTS_BETWEEN_CHECKPOINTS, MAX_MINUTES_BETWEEN_CHECKPOINTS, MAX_FAILED_PUSHES };
