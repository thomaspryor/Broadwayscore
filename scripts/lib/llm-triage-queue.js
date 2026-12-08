'use strict';
/**
 * llm-triage-queue.js — PURE helpers for the nightly, report-only llm-triage run (BRO-7139 Step 2).
 *
 * selectQueue: which cards tonight's run reads. Only cards the board classifier puts in a
 * category the llm-triage handler owns (board-categories.js CATEGORIES handlers), oldest
 * first, skipping cards triaged within COOLDOWN_DAYS, capped at CAP. Nothing else on the
 * board is read, so a card text the prompt treats as untrusted never reaches a model unless
 * the board already reports it as llm-triage's.
 *
 * ledgerRow: one JSON line per triaged card for data/audit/llm-triage.jsonl. Rows are
 * nominations only; nothing here or in llm-triage.js writes Linear. The repo is public, so a
 * row carries ids, enums and dates only: never the model's reason/question/verify text, which
 * paraphrases card text and owner decisions. Consumers that need the words re-run the triage
 * on the ids (llm-triage.js --ids=... --out=FILE) into a temp file.
 */
const { CATEGORIES } = require('./board-categories.js');

const CAP = 25;
const COOLDOWN_DAYS = 7;
const ERROR_COOLDOWN_DAYS = 1;
const LEDGER_PATH = 'data/audit/llm-triage.jsonl';
const DAY_MS = 86400000;
// Cron start times drift by minutes; a card triaged at 02:16 must be due again 7 nights later
// even when that night starts at 02:15.
const COOLDOWN_SLACK_MS = 6 * 3600000;

/** Category keys whose handlers include llm-triage. */
function ownedCategories(categories = CATEGORIES) {
  return categories.filter((c) => (c.handlers || []).includes('llm-triage')).map((c) => c.key);
}

/** Parse JSONL text into row objects, skipping blank and broken lines. */
function parseLedger(text) {
  const rows = [];
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* a torn line must not stop the run */ }
  }
  return rows;
}

/**
 * Cards to triage tonight.
 * @param {{cards: Array<{identifier, category, createdAt}>}} board categorizeBoard() output
 * @param {Array<{id, ts}>} ledgerRows previous rows
 * @returns {{ids: string[], eligible: number, cooling: number}}
 */
// BRO-8966 aging rule: P3/P4 cards nobody has touched in AGED_DAYS get a "still needed?" triage.
// Owner rows and date waits are left out (their own handlers ask or wait); llm-triage's own rows are
// already in the queue. "Touched" ignores machine comments (updatedAt is bumped by automation).
const AGED_DAYS = 45;
const AGED_PER_NIGHT = 3;
const AGED_PRIORITIES = new Set([3, 4]);
const AGED_SKIP_CATEGORIES = new Set(['waiting-owner', 'owner-question-unclear', 'owner-gated-no-question', 'parked-real-block', 'being-worked', 'started-idle', 'dated-future', 'dated-past', 'scheduled']);

/** PURE. Newest non-machine activity on a raw board issue (created, or a person's/session's comment), ms. */
function lastHumanTouchMs(issue) {
  const { isMachineComment } = require('./cloud-worker-pick.js');
  const { isRecheckIgnorableComment } = require('./autonomous-recheck-core.js');
  let t = Date.parse(issue && issue.createdAt) || 0;
  for (const c of (issue && issue.comments && issue.comments.nodes) || []) {
    const body = String((c && c.body) || '');
    if (isMachineComment(body) || isRecheckIgnorableComment(body)) continue;
    const at = Date.parse(c.createdAt) || 0;
    if (at > t) t = at;
  }
  return t;
}

// fetchOpenBoard reads comments(first: 100): a full page may hide a newer human comment (board-hygiene.js COMMENT_PAGE).
const COMMENT_PAGE = 100;

/**
 * PURE. Aged low-priority cards from the raw open board (fetchOpenBoard), least recently touched
 * first. categoryOf: Map id -> board category. Excludes llm-triage's own rows (owned).
 * ONE read per card (ship-check): a card with an aged ledger row newer than its last human touch
 * already had its "still needed?" read and is skipped until a person touches it again, so the
 * same few cards cannot hold the aged slots forever.
 */
function selectAgedLowPriority(openIssues, { nowMs, categoryOf = new Map(), categories = CATEGORIES, agedDays = AGED_DAYS, ledgerRows = [] } = {}) {
  if (!Number.isFinite(nowMs)) throw new Error('selectAgedLowPriority needs nowMs');
  const owned = new Set(ownedCategories(categories));
  const agedReadAt = new Map();
  for (const r of ledgerRows || []) {
    if (!r || !r.aged || !r.id || r.error) continue;
    const t = Date.parse(r.ts);
    if (Number.isFinite(t) && t > (agedReadAt.get(r.id) || 0)) agedReadAt.set(r.id, t);
  }
  const rows = [];
  for (const issue of openIssues || []) {
    if (!issue || !/^BRO-\d+$/.test(issue.identifier || '')) continue;
    if (!AGED_PRIORITIES.has(Number(issue.priority))) continue;
    if (issue.state && issue.state.type === 'started') continue;
    const category = categoryOf.get(issue.identifier) || null;
    if (!category || owned.has(category) || AGED_SKIP_CATEGORIES.has(category)) continue;
    if (((issue.comments && issue.comments.nodes) || []).length >= COMMENT_PAGE) continue;
    const touched = lastHumanTouchMs(issue);
    if (nowMs - touched < agedDays * DAY_MS) continue;
    if ((agedReadAt.get(issue.identifier) || 0) > touched) continue;
    rows.push({ id: issue.identifier, touched });
  }
  rows.sort((a, b) => a.touched - b.touched || a.id.localeCompare(b.id));
  return rows.map((r) => r.id);
}

function selectQueue(board, ledgerRows, { nowMs, cap = CAP, cooldownDays = COOLDOWN_DAYS, categories = CATEGORIES, aged = [], agedPerNight = AGED_PER_NIGHT } = {}) {
  if (!Number.isFinite(nowMs)) throw new Error('selectQueue needs nowMs');
  const owned = new Set(ownedCategories(categories));
  const lastSeen = new Map();
  for (const r of ledgerRows || []) {
    if (!r || !r.id) continue;
    // A failed triage cools for ERROR_COOLDOWN_DAYS only: retried soon, but a card that always
    // errors cannot take a cap slot every night.
    const t = Date.parse(r.ts) - (r.error ? (cooldownDays - ERROR_COOLDOWN_DAYS) * DAY_MS : 0);
    if (Number.isFinite(t) && t > (lastSeen.get(r.id) || 0)) lastSeen.set(r.id, t);
  }
  const eligible = ((board && board.cards) || []).filter((c) => c && /^BRO-\d+$/.test(c.identifier) && owned.has(c.category));
  const fresh = eligible.filter((c) => !(lastSeen.has(c.identifier) && nowMs - lastSeen.get(c.identifier) < cooldownDays * DAY_MS - COOLDOWN_SLACK_MS));
  // Never-triaged cards first, then the longest since last triage, then the oldest card. Pure
  // oldest-first would let the oldest cap*cooldown cards rotate forever and starve new ones.
  const seen = (c) => lastSeen.get(c.identifier) || 0;
  fresh.sort((a, b) => seen(a) - seen(b) || (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0) || a.identifier.localeCompare(b.identifier));
  // BRO-8966: aged cards take up to agedPerNight of the cap; the rest stay with the owned rows.
  const coolOk = (id) => !(lastSeen.has(id) && nowMs - lastSeen.get(id) < cooldownDays * DAY_MS - COOLDOWN_SLACK_MS);
  const ownIds = new Set(eligible.map((c) => c.identifier));
  const agedPick = (aged || []).filter((id) => !ownIds.has(id) && coolOk(id)).slice(0, Math.max(0, Math.min(agedPerNight, cap)));
  const own = fresh.slice(0, Math.max(0, cap - agedPick.length)).map((c) => c.identifier);
  // Aged first: they are few, and the run's deadline would otherwise always cut them (ship-check).
  return { ids: [...agedPick, ...own], aged: agedPick, eligible: eligible.length, cooling: eligible.length - fresh.length };
}

const clip = (s, n) => (s == null ? null : String(s).slice(0, n));

const APPLY_OUTCOMES = new Set(['released', ...require('./llm-triage-apply.js').SKIP_REASONS]);
const VERDICTS = new Set(['close-candidate', 'blocked', 'release', 'ask-owner', 'recheck', 'keep']);
const FACT_STATES = new Set(['pass', 'fail', 'none', 'unsafe', 'not-run', 'firing', 'recovered', 'unknown']);
const idOrNull = (x) => (/^BRO-\d+$/.test(String(x || '')) ? String(x) : null);
const dateOrNull = (x) => (/^\d{4}-\d{2}-\d{2}$/.test(String(x || '')) ? String(x) : null);
const enumOrNull = (x, set) => (set.has(x) ? x : null);
// Errors are ours or the API's; keep the kind, drop anything after it (a bad-JSON message can
// quote the model's reply).
const errorKind = (e) => clip(String(e).split(/[:\n]/)[0].replace(/[^\w .\-]/g, ''), 60);

/** One public ledger row from an llm-triage result row ({id, facts?, verdict?, error?}). */
function ledgerRow(result, { ts, source, runId = null, model = null, category = null, aged = false }) {
  const v = result.verdict || null;
  const f = result.facts || {};
  return {
    v: 1, ts, source, runId, model, id: idOrNull(result.id), category: category || f.CATEGORY || null,
    verdict: v ? enumOrNull(v.verdict, VERDICTS) : null,
    has_question: v ? !!v.question : null,
    has_verify: v ? !!v.verify : null,
    default_allowed: v ? (v.default_allowed == null ? null : !!v.default_allowed) : null,
    recheck_after: v ? dateOrNull(v.recheck_after) : null,
    duplicate_of: v ? idOrNull(v.duplicate_of) : null,
    blocked_on: v ? idOrNull(v.blocked_on) : null,
    facts: { verify: enumOrNull(f.VERIFY_RESULT, FACT_STATES), condition: enumOrNull(f.CONDITION_STATE, FACT_STATES), landed: f.LANDINGS ? !/^none\b/i.test(String(f.LANDINGS)) : null },
    error: result.error ? errorKind(result.error) : null,
    // BRO-8966: picked by the aging rule, not by its row.
    ...(aged ? { aged: true } : {}),
    // BRO-8796: what --apply did with a release verdict ('released' or a skip enum); absent on report-only runs.
    ...(result.apply ? { apply: APPLY_OUTCOMES.has(result.apply) ? result.apply : 'unknown' } : {}),
  };
}

/**
 * PURE. { BRO-N: question } for every parsed ask-owner verdict (BRO-7139 Step 4). The
 * consumer (owner-hold-sweep --model-questions) sanitizes and decides; this only selects.
 */
function questionsFromResults(results) {
  const out = {};
  for (const r of results || []) {
    const v = r && r.verdict;
    if (v && v.verdict === 'ask-owner' && typeof v.question === 'string' && r.id) out[r.id] = v.question;
  }
  return out;
}

module.exports = {
  AGED_DAYS, AGED_PER_NIGHT, lastHumanTouchMs, selectAgedLowPriority,
  questionsFromResults, CAP, COOLDOWN_DAYS, ERROR_COOLDOWN_DAYS, LEDGER_PATH, ownedCategories, parseLedger, selectQueue, ledgerRow };
