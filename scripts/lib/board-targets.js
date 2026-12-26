'use strict';
/**
 * board-targets.js (BRO-8799, BRO-8774 step 6): the standing check that the board is actually
 * shrinking. Twenty earlier attempts each closed a card on its own narrow check and nothing
 * re-measured the board (BRO-8774 "Why ~20 earlier attempts failed", point 4). This measures the
 * board every night against the targets in board-numbers.js and says, per target, today's value,
 * the target and its date.
 *
 * Rules (plan v2, step 6):
 *   - Before a target's date it reports the trend only (pace vs the 2026-12-05 baseline), never a miss.
 *   - Data it could not read is UNKNOWN, never a pass. --strict exits non-zero on it.
 *   - Two nightly misses in a row past a date reopen BRO-8774 with the numbers (decideEscalation).
 *   - Guard rails so the open count cannot be gamed: reopened-within-14-days share of closes, and a
 *     list of auto-closed cards that came back.
 *
 * Pure functions on top (node --test requires them, CLAUDE.md §15); Linear reads below them take
 * an injected graphql. One open-board read per run (the same read board-report.js makes).
 */

const { BOARD_TARGETS, BOARD_TARGET_BASELINE } = require('./board-numbers.js');
const { TERMINAL_STATE_TYPES } = require('./linear-state-types.js');
const { parseSummaryHeading } = require('./codex-runner-grading.js');
const { parseSourceFooter, numberFreeTitle } = require('./card-dedupe.js');

const DAY_MS = 86400_000;
const NEVER_TOUCHED_DAYS = 14;
const REOPEN_WINDOW_DAYS = 14;
const CODEX_WINDOW_DAYS = 7;
const RECHECK_CATEGORIES = Object.freeze(['dated-future', 'dated-past', 'dated-past-failed']);
const UNSTARTED_TYPES = new Set(['backlog', 'unstarted', 'triage']);
// Linear stores markdown, so `]` comes back as `\]` and `_` as `\_`: unescape before matching.
const CONDITION_KEY_RE = /\[conditionKey:([^\s]+?)\]|\(conditionKey: ([^)\s]+)\)/;
// Filers whose cards are people's work, not alerts: same-title cards there are not repeats.
const PERSON_SOURCES = /^(?:session(?::.*)?|none|claude-.*|what-else|worker-split|parked-feedback)$/;
// A close counts as automatic when a comment within this long before it says a job closed it.
const AUTO_CLOSE_LOOKBACK_MS = 30 * 60_000;
const AUTO_CLOSE_RE = /\b(?:auto-?clos|closed automatically|board-closer|sweep-(?:resolved|recovered)|acceptance recheck|recheck (?:passed|pass)|alert (?:resolved|cleared)|resolved ledger|close-stuck-verified)/i;
const ESCALATION_ISSUE = 'BRO-8774';
const ESCALATION_MARKER = 'Board targets missed two nights in a row';
// BOARD_TARGETS_LEDGER_PATH lets a unit test point the digest at a fixture instead of the bot ledger (live-data lane).
const DEFAULT_LEDGER = process.env.BOARD_TARGETS_LEDGER_PATH || require('path').join(__dirname, '..', '..', 'data', 'audit', 'board-targets.jsonl');

/** Ledger rows (oldest first). A missing file is an empty ledger; bad lines are skipped. */
function readLedger(file = DEFAULT_LEDGER) {
  try {
    return require('fs').readFileSync(file, 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

function appendLedger(row, file = DEFAULT_LEDGER) {
  const fs = require('fs');
  fs.mkdirSync(require('path').dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
}
const ESCALATE_AFTER_MISSES = 2;

const isoDate = (d) => new Date(d).toISOString().slice(0, 10);
const terminal = (type) => TERMINAL_STATE_TYPES.includes(String(type || ''));

// ── pure measurement ──────────────────────────────────────────────────────

/** Condition key of an alert card, or null. The router writes `[conditionKey:X]` (owner-alert-router.js). */
function conditionKeyOf(description) {
  const m = CONDITION_KEY_RE.exec(String(description || '').replace(/\\([\\`*_{}[\]()#+\-.!~|<>])/g, '$1'));
  return m ? (m[1] || m[2]) : null;
}

/** The same alert, re-filed: the title with dates and counts taken out. */
function repeatTitleKey(title) {
  return numberFreeTitle(String(title || '').replace(/\b\d{4}-\d{2}-\d{2}\b/g, '#')).toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Open cards nobody has touched: no comment at all (a claim, a triage note and a recheck all
 * comment), still in a not-started state, created more than 14 days ago.
 */
function neverTouched(issues, { now = new Date(), days = NEVER_TOUCHED_DAYS } = {}) {
  const cutoff = now.getTime() - days * DAY_MS;
  return (issues || []).filter((i) => {
    const created = Date.parse(i.createdAt);
    const comments = i.comments && Array.isArray(i.comments.nodes) ? i.comments.nodes : null;
    return Number.isFinite(created) && created < cutoff
      && comments !== null && comments.length === 0
      && UNSTARTED_TYPES.has(i.state && i.state.type);
  }).map((i) => i.identifier);
}

/**
 * Alert conditions with more than one open card: [{ key, ids }]. Two groupings, both counted:
 *   - the router's condition key (`key:<conditionKey>`), and
 *   - for automatically filed cards (filer footer not a person's session), the title with dates and
 *     counts removed (`title:<source>|<title>`). Keys that carry a date or incident make each night a
 *     new key (tour-candidate:<show>:<date>), so exact keys alone report 0 while the board holds
 *     repeats; the title grouping is what catches those.
 * A card counts in at most one group: its condition key when it has one, else its title.
 */
function alertKeyDupes(issues) {
  const byKey = new Map();
  const add = (k, id) => { if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(id); };
  const titled = [];
  for (const i of issues || []) {
    const k = conditionKeyOf(i.description);
    if (k) { add(`key:${k}`, i.identifier); titled.push(i); continue; }
    const f = parseSourceFooter(i.description);
    if (f && !PERSON_SOURCES.test(f.source)) titled.push(i);
  }
  // Title grouping over every automatic card (keyed ones included, so a dated key that re-files
  // the same alert joins its siblings), skipping groups an exact key already reported.
  const byTitle = new Map();
  for (const i of titled) {
    const f = parseSourceFooter(i.description);
    const t = `title:${f ? f.source : 'alert-router'}|${repeatTitleKey(i.title)}`;
    if (!byTitle.has(t)) byTitle.set(t, []);
    byTitle.get(t).push(i.identifier);
  }
  const keyed = [...byKey].filter(([, ids]) => ids.length > 1);
  const covered = new Set(keyed.flatMap(([, ids]) => ids));
  const titles = [...byTitle].filter(([, ids]) => ids.length > 1 && !ids.every((id) => covered.has(id)));
  return [...keyed, ...titles].map(([key, ids]) => ({ key, ids }))
    .sort((a, b) => b.ids.length - a.ids.length || a.key.localeCompare(b.key));
}

/**
 * Cards waiting on a dated recheck. Counted by trait, not by exclusive category: a card that also
 * waits on the owner sits in 'waiting-owner' first but still waits on its dated recheck.
 */
function recheckWaiting(report) {
  if (!report || !Array.isArray(report.cards)) return null;
  return report.cards.filter((c) => (c.traits || []).some((t) => RECHECK_CATEGORIES.includes(t))).length;
}

/**
 * Codex picks per day, 7-day average, from the runner's "## Codex runner" summaries on BRO-4745
 * (the "N card(s) worked" heading). null summaries = unknown. Zero summaries in 7 days is a real 0
 * only if the read itself worked, which the caller decides (readCodexSummaries returns null on error).
 */
function codexPicksPerDay(summaries, { now = new Date(), days = CODEX_WINDOW_DAYS } = {}) {
  if (!Array.isArray(summaries)) return null;
  const since = now.getTime() - days * DAY_MS;
  let worked = 0;
  let runs = 0;
  for (const c of summaries) {
    const at = Date.parse(c && c.createdAt);
    if (!Number.isFinite(at) || at < since || at > now.getTime()) continue;
    const h = parseSummaryHeading(c.body);
    if (!h) continue;
    worked += h.worked;
    runs += 1;
  }
  // No runner summary at all in the window: the runner is down or its heading changed. That is not
  // a measured 0 picks, so it stays unknown (the caller says why).
  return { perDay: runs ? Math.round((worked / days) * 10) / 10 : null, worked, runs };
}

/**
 * Reopen guard rail from issue histories (issues updated in the last 2 x 14 days, any state). The
 * cohort is closes made 14 to 28 days ago, so every close has had its full 14 days to come back (a
 * close from yesterday has not, and counting it would bias the rate low). A reopen is a move out of
 * terminal within 14 days of that close. Returns { closes, reopened, pct } (pct null with no closes).
 */
function reopenStats(issues, { now = new Date(), days = REOPEN_WINDOW_DAYS } = {}) {
  const until = now.getTime() - days * DAY_MS;
  const since = until - days * DAY_MS;
  const inCohort = (at) => at >= since && at < until;
  let closes = 0;
  const reopened = [];
  for (const i of issues || []) {
    const events = ((i.history && i.history.nodes) || [])
      .filter((h) => h && h.toState && h.fromState)
      .map((h) => ({ at: Date.parse(h.createdAt), from: h.fromState.type, to: h.toState.type }))
      .filter((h) => Number.isFinite(h.at))
      .sort((a, b) => a.at - b.at);
    let closedAt = null;
    let closedInWindow = false;
    let reopenHit = null;
    for (const e of events) {
      if (!terminal(e.from) && terminal(e.to)) {
        closedAt = e.at;
        if (inCohort(e.at)) closedInWindow = true;
      } else if (terminal(e.from) && !terminal(e.to) && closedAt !== null) {
        if (inCohort(closedAt) && e.at - closedAt <= days * DAY_MS && !reopenHit) {
          reopenHit = { closedAt: new Date(closedAt).toISOString(), reopenedAt: new Date(e.at).toISOString() };
        }
        closedAt = null;
      }
    }
    if (closedInWindow) closes += 1;
    if (reopenHit) reopened.push({ identifier: i.identifier, title: i.title || i.identifier, ...reopenHit });
  }
  return { closes, reopened, pct: closes ? Math.round((reopened.length / closes) * 1000) / 10 : null };
}

/** Was this close automatic? A job's comment shortly before the close says so. */
function wasAutoClosed(comments, closedAtIso) {
  const closed = Date.parse(closedAtIso);
  if (!Number.isFinite(closed)) return false;
  return (comments || []).some((c) => {
    const at = Date.parse(c.createdAt);
    return Number.isFinite(at) && at <= closed + 60_000 && closed - at <= AUTO_CLOSE_LOOKBACK_MS && AUTO_CLOSE_RE.test(String(c.body || ''));
  });
}

// ── pure verdicts ─────────────────────────────────────────────────────────

/** Where a straight line from the baseline to the target says the value should be today. */
function paceFor(target, baseline, now) {
  const base = baseline && baseline[target.metric || target.key];
  if (!Number.isFinite(base) || target.op !== '<=') return null;
  const start = Date.parse(`${baseline.date}T00:00:00Z`);
  const end = Date.parse(`${target.by}T00:00:00Z`);
  if (!(end > start)) return null;
  const f = Math.min(1, Math.max(0, (now.getTime() - start) / (end - start)));
  return Math.round(base + (target.limit - base) * f);
}

function meets(op, value, limit) {
  return op === '<=' ? value <= limit : value >= limit;
}

/**
 * One row per target: { key, label, value, limit, op, by, status, pace, note }.
 * status: 'pass' | 'miss' (past its date and failing) | 'on-track' | 'behind' (before its date) | 'unknown'.
 */
function evaluateTargets(values, { now = new Date(), targets = BOARD_TARGETS, baseline = BOARD_TARGET_BASELINE } = {}) {
  const today = isoDate(now);
  return targets.map((t) => {
    const metric = t.metric || t.key;
    const v = values ? values[metric] : undefined;
    const row = { key: t.key, label: t.label, value: Number.isFinite(v) ? v : null, limit: t.limit, op: t.op, by: t.by, unit: t.unit || '', pace: null, status: 'unknown' };
    if (row.value === null) return row;
    const due = today >= t.by;
    if (due) { row.status = meets(t.op, row.value, t.limit) ? 'pass' : 'miss'; return row; }
    row.pace = paceFor(t, baseline, now);
    if (meets(t.op, row.value, t.limit)) row.status = 'on-track';
    else if (row.pace !== null) row.status = meets(t.op, row.value, row.pace) ? 'on-track' : 'behind';
    else row.status = 'behind';
    return row;
  });
}

/**
 * Exit code for a result. 0 fine; under --strict: 1 when a target past its date missed, 3 when any
 * value is unknown (unknown is never a pass). Without --strict always 0 (advisory).
 */
function exitCodeFor(rows, { strict = false } = {}) {
  if (!strict) return 0;
  if (rows.some((r) => r.status === 'miss')) return 1;
  if (rows.some((r) => r.status === 'unknown')) return 3;
  return 0;
}

/**
 * Two missed nights in a row past a target's date -> escalate. `history` is the ledger rows (oldest
 * first) including tonight's. Only `kind: 'nightly'` rows count, one per date (the last that day).
 * Returns { escalate, targets: [keys missed on both of the last two nights], streak }.
 */
function decideEscalation(history, { after = ESCALATE_AFTER_MISSES } = {}) {
  const byDate = new Map();
  for (const r of history || []) if (r && r.kind === 'nightly' && r.date) byDate.set(r.date, r);
  const nights = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-after);
  if (nights.length < after) return { escalate: false, targets: [] };
  // Consecutive calendar nights only: a gap means a night with no reading, which is not a miss.
  for (let k = 1; k < nights.length; k++) {
    if (Date.parse(nights[k].date) - Date.parse(nights[k - 1].date) !== DAY_MS) return { escalate: false, targets: [] };
  }
  const missed = (r) => new Set((r.rows || []).filter((x) => x.status === 'miss').map((x) => x.key));
  const sets = nights.map(missed);
  const both = [...sets[0]].filter((k) => sets.every((s) => s.has(k)));
  return { escalate: both.length > 0, targets: both };
}

// ── rendering ─────────────────────────────────────────────────────────────

const STATUS_WORD = { pass: 'PASS', miss: 'MISSED', 'on-track': 'on track', behind: 'behind pace', unknown: 'UNKNOWN' };

function fmt(v, unit) { return v === null || v === undefined ? '?' : `${v}${unit || ''}`; }

function renderLines(result) {
  const out = [`Board targets ${result.date} (baseline ${result.baseline.date}: ${result.baseline.open} open)`];
  for (const r of result.rows) {
    const pace = r.pace !== null && r.status !== 'pass' && r.status !== 'miss' ? `, pace today ${fmt(r.pace, r.unit)}` : '';
    out.push(`  ${STATUS_WORD[r.status].padEnd(11)} ${r.label}: ${fmt(r.value, r.unit)} (target ${r.op} ${r.limit}${r.unit} by ${r.by}${pace})`);
  }
  if (result.unknown.length) out.push(`  UNKNOWN because: ${result.unknown.join('; ')}`);
  const d = result.detail || {};
  if (d.alertKeyDupes && d.alertKeyDupes.length) out.push(`  Alert keys with several open cards: ${d.alertKeyDupes.slice(0, 8).map((x) => `${x.key} (${x.ids.join(', ')})`).join('; ')}`);
  if (d.neverTouched && d.neverTouched.length) out.push(`  Never touched: ${d.neverTouched.slice(0, 15).join(', ')}${d.neverTouched.length > 15 ? ` and ${d.neverTouched.length - 15} more` : ''}`);
  if (d.autoClosedRecurredUnverified) out.push(`  Auto-closed check unverified for ${d.autoClosedRecurredUnverified} reopened card(s) (comments unreadable)`);
  if (d.autoClosedRecurred) out.push(d.autoClosedRecurred.length
    ? `  Auto-closed, then came back: ${d.autoClosedRecurred.map((x) => `${x.identifier} (closed ${x.closedAt.slice(0, 10)}, back ${x.reopenedAt.slice(0, 10)})`).join('; ')}`
    : d.autoClosedRecurredUnverified ? '  Auto-closed, then came back: none among the cards checked' : '  Auto-closed, then came back: none');
  return out;
}

/** One-line verdict for the morning email's board section. */
function summaryLine(result) {
  const n = (s) => result.rows.filter((r) => r.status === s).length;
  const parts = [];
  if (n('miss')) parts.push(`${n('miss')} missed`);
  if (n('behind')) parts.push(`${n('behind')} behind pace`);
  if (n('unknown')) parts.push(`${n('unknown')} unknown`);
  const ok = n('pass') + n('on-track');
  parts.push(`${ok} on track or met`);
  const open = result.rows.find((r) => r.key === 'open');
  return `Board targets: ${parts.join(', ')}. Open cards ${fmt(open && open.value)} (was ${result.baseline.open} on ${result.baseline.date}, target ${open ? open.limit : '?'} by ${open ? open.by : '?'}).`;
}

function renderHtml(result, esc = (s) => String(s)) {
  const rows = result.rows.map((r) => `<tr><td>${esc(r.label)}</td><td style="text-align:right">${esc(fmt(r.value, r.unit))}</td><td>${esc(`${r.op} ${r.limit}${r.unit} by ${r.by}`)}</td><td>${esc(STATUS_WORD[r.status])}</td></tr>`).join('');
  // A ledger view carries readAt (null when there is no reading); a live result was measured now.
  const ts = result.readAt !== undefined ? result.readAt : result.generatedAt;
  const when = ts ? `Measured ${ts.slice(0, 16).replace('T', ' ')} UTC.` : 'No nightly reading.';
  const why = result.unknown && result.unknown.length ? ` Unknown because: ${result.unknown.join('; ')}.` : '';
  return `<p><b>${esc(summaryLine(result))}</b></p><p>${esc(when + why)}</p><table cellpadding="3"><tr><th align="left">Target</th><th>Value</th><th align="left">Goal</th><th align="left">Status</th></tr>${rows}</table>`;
}

/**
 * The morning email's view: tonight's ledger row re-evaluated against the current targets (no Linear
 * read). A missing or stale row (> maxAgeH) is UNKNOWN, never a quiet pass.
 */
function resultFromLedger(rows, { now = new Date(), maxAgeH = 36 } = {}) {
  // Latest by timestamp, not file order: merge=union can interleave rows from concurrent pushes.
  const nightly = (rows || []).filter((r) => r && r.kind === 'nightly' && Number.isFinite(Date.parse(r.ts)))
    .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const last = nightly[nightly.length - 1] || null;
  const unknown = [];
  let values = {};
  let at = now;
  if (!last) unknown.push('no nightly reading yet');
  else if (now.getTime() - Date.parse(last.ts) > maxAgeH * 3600_000) unknown.push(`last reading is from ${last.ts.slice(0, 16).replace('T', ' ')} UTC`);
  else { values = last.values || {}; at = new Date(last.ts); unknown.push(...(last.unknown || [])); }
  return { date: isoDate(at), generatedAt: at.toISOString(), readAt: last ? last.ts : null, baseline: BOARD_TARGET_BASELINE, values, rows: evaluateTargets(values, { now: at }), unknown, detail: {} };
}

// ── Linear reads (graphql injected) ───────────────────────────────────────

const HISTORY_QUERY = `query BoardTargetHistory($since: DateTimeOrDuration!, $after: String) {
  issues(filter: { team: { key: { eq: "BRO" } }, updatedAt: { gte: $since } }, first: 50, after: $after, includeArchived: true) {
    pageInfo { hasNextPage endCursor }
    nodes { identifier title history(first: 50) { pageInfo { hasNextPage endCursor } nodes { createdAt fromState { type } toState { type } } } }
  }
}`;
const COMMENTS_QUERY = `query BoardTargetComments($id: String!, $after: String) { issue(id: $id) { comments(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { createdAt body } } } }`;
const MORE_HISTORY_QUERY = `query BoardTargetMoreHistory($id: String!, $after: String) { issue(id: $id) { history(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { createdAt fromState { type } toState { type } } } } }`;
const MAX_NESTED_PAGES = 10;
const MAX_AUTO_CLOSE_CHECKS = 60;

/** Every node of one issue's connection (history or comments). Throws rather than return part of it. */
async function readAllNested(graphql, query, field, id, first) {
  const out = [...((first && first.nodes) || [])];
  let info = first && first.pageInfo;
  for (let page = 0; info && info.hasNextPage; page++) {
    if (page >= MAX_NESTED_PAGES) throw new Error(`${id} ${field} longer than ${MAX_NESTED_PAGES} pages`);
    const d = await graphql(query, { id, after: info.endCursor }, { maxAttempts: 3, timeoutMs: 20_000 });
    const conn = d && d.issue && d.issue[field];
    if (!conn || !Array.isArray(conn.nodes)) throw new Error(`Linear returned no ${field} for ${id}`);
    out.push(...conn.nodes);
    info = conn.pageInfo;
  }
  return out;
}
// Measured 2026-12-05: 1132 BRO issues updated in 14 days (23 pages of 50); the 28-day read is about
// twice that. 120 pages leaves about 2.5x room.
const MAX_HISTORY_PAGES = 120;

/**
 * Issues touched in the last 2 x 14 days (any state) with their full state history (a busy card's
 * extra history pages are read too). Throws on a partial read.
 */
async function fetchRecentHistories({ graphql, now = new Date(), days = REOPEN_WINDOW_DAYS } = {}) {
  const since = new Date(now.getTime() - 2 * days * DAY_MS).toISOString();
  const out = [];
  let after = null;
  for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
    const d = await graphql(HISTORY_QUERY, { since, after }, { maxAttempts: 3, timeoutMs: 20_000 });
    const conn = d && d.issues;
    if (!conn || !Array.isArray(conn.nodes)) throw new Error('Linear returned no issues for the reopen history');
    for (const n of conn.nodes) {
      if (n.history && n.history.pageInfo && n.history.pageInfo.hasNextPage) {
        n.history = { nodes: await readAllNested(graphql, MORE_HISTORY_QUERY, 'history', n.identifier, n.history) };
      }
      out.push(n);
    }
    if (!conn.pageInfo || !conn.pageInfo.hasNextPage) return out;
    after = conn.pageInfo.endCursor;
  }
  throw new Error(`more than ${MAX_HISTORY_PAGES * 50} recently updated cards; refusing a partial reopen count`);
}

/** The runner summaries of the last `days` days, or null when the read failed (unknown, never 0). */
async function readCodexSummaries({ graphql, now = new Date(), days = CODEX_WINDOW_DAYS } = {}) {
  const since = new Date(now.getTime() - days * DAY_MS).toISOString();
  // BRO-9058: all runner log cards (they rotate at Linear's 2000-comment cap); throws on a partial read.
  return require('./codex-runner-card.js').readRunnerComments(graphql, { sinceIso: since, opts: { maxAttempts: 3, timeoutMs: 20_000 } });
}

/**
 * Measure everything. Each source fails on its own: a failed source makes only its targets unknown.
 * Returns { date, generatedAt, baseline, values, rows, unknown: [reasons], detail }.
 */
async function measureBoardTargets({ graphql, now = new Date(), fetchOpenBoard, categorize, readSummaries = readCodexSummaries, fetchHistories = fetchRecentHistories } = {}) {
  const bc = require('./board-categories.js');
  const fetchBoard = fetchOpenBoard || ((o) => bc.fetchOpenBoard(o));
  const cat = categorize || ((issues) => bc.categorizeBoard(issues, { now, secret: process.env.APPROVAL_HMAC_SECRET || null, lastRecheckStatusById: bc.readRecheckLedgerStatuses() }));
  const values = {};
  const unknown = [];
  const detail = {};

  let issues = null;
  try {
    issues = await fetchBoard({ graphql });
    const report = cat(issues);
    values.open = report.open;
    values['recheck-waiting'] = recheckWaiting(report);
    if (values['recheck-waiting'] === null) unknown.push('board report had no per-card traits for the recheck count');
    detail.neverTouched = neverTouched(issues, { now });
    values['never-touched'] = detail.neverTouched.length;
    detail.alertKeyDupes = alertKeyDupes(issues);
    values['alert-key-dupes'] = detail.alertKeyDupes.length;
    // BRO-10028: the daily "nobody on it, nothing scheduled" count, and beside it the ids the next-step rule lists.
    const nowMs = now.getTime();
    const waitingOwnerIds = new Set((report.cards || []).filter((c) => c.category === 'waiting-owner').map((c) => c.identifier));
    detail.idle = require('./idle-cards.js').idleCounts(issues, { nowMs, waitingOwnerIds });
    const N = require('./card-next-step.js');
    detail.stranded = N.strandedCards(issues, report, { nowMs, recurrence: N.readRecurrence() }).map((c) => c.identifier);
  } catch (err) {
    unknown.push(`open board read failed (${String(err.message).slice(0, 100)})`);
  }

  try {
    const codex = codexPicksPerDay(await readSummaries({ graphql, now }), { now });
    values['codex-picks'] = codex.perDay;
    detail.codex = codex;
    if (codex.perDay === null) unknown.push(`no Codex runner summary on the runner log cards in ${CODEX_WINDOW_DAYS} days (runner down or its heading changed)`);
  } catch (err) {
    unknown.push(`Codex runner summaries unreadable (${String(err.message).slice(0, 100)})`);
  }

  try {
    const stats = reopenStats(await fetchHistories({ graphql, now }), { now });
    values['reopen-rate'] = stats.pct;
    if (stats.pct === null) unknown.push('no closes 14 to 28 days ago to measure the reopen rate on');
    detail.closes14d = stats.closes;
    detail.reopened = stats.reopened;
    detail.autoClosedRecurred = [];
    // Anything not checked is counted as unverified, so "none" is only printed when every reopen was read.
    detail.autoClosedRecurredUnverified = Math.max(0, stats.reopened.length - MAX_AUTO_CLOSE_CHECKS);
    for (const r of stats.reopened.slice(0, MAX_AUTO_CLOSE_CHECKS)) {
      try {
        const d = await graphql(COMMENTS_QUERY, { id: r.identifier, after: null }, { maxAttempts: 2, timeoutMs: 10_000 });
        const first = d && d.issue && d.issue.comments;
        if (!first || !Array.isArray(first.nodes)) throw new Error('no comments connection');
        const comments = await readAllNested(graphql, COMMENTS_QUERY, 'comments', r.identifier, first);
        if (wasAutoClosed(comments, r.closedAt)) detail.autoClosedRecurred.push(r);
      } catch { detail.autoClosedRecurredUnverified += 1; }
    }
  } catch (err) {
    unknown.push(`reopen history unreadable (${String(err.message).slice(0, 100)})`);
  }

  const rows = evaluateTargets(values, { now });
  return { date: isoDate(now), generatedAt: now.toISOString(), baseline: BOARD_TARGET_BASELINE, values, rows, unknown, detail };
}

module.exports = {
  DEFAULT_LEDGER, ESCALATION_MARKER, readLedger, appendLedger,
  NEVER_TOUCHED_DAYS, REOPEN_WINDOW_DAYS, CODEX_WINDOW_DAYS, RECHECK_CATEGORIES, ESCALATION_ISSUE, ESCALATE_AFTER_MISSES,
  conditionKeyOf, repeatTitleKey, neverTouched, alertKeyDupes, recheckWaiting, codexPicksPerDay, reopenStats, wasAutoClosed,
  paceFor, evaluateTargets, resultFromLedger, exitCodeFor, decideEscalation, renderLines, summaryLine, renderHtml,
  fetchRecentHistories, readCodexSummaries, measureBoardTargets,
};
