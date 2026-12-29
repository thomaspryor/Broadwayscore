'use strict';
/**
 * board-categories.js — ONE way to report the board (BRO-6442).
 *
 * The owner asked (2026-10-27) that every session and the morning email report
 * the open board the same way, so they never have to re-derive it. This module
 * puts every open card in EXACTLY ONE category (first match wins, in the order
 * of CATEGORIES) and also counts, per category, every card that has that trait
 * (the overlap count). scripts/board-report.js prints it; the morning digest
 * renders the same numbers (board-summary.js renderBoardCategoriesHtml).
 *
 * No rule here is new: each trait calls the helper that already owns it
 * (owner decisions, visual asks, RECHECK-AFTER stamps, park classifiers, the
 * cloud worker's skip and pause-history verdicts, the Codex bounce marker).
 * The only local definitions are the category order and the words that make a
 * park reason a "real block" (the card's own definition, BRO-6442).
 *
 * categorizeBoard is pure. fetchOpenBoard and fetchFlow24h take an injected
 * graphql (linear-client.js graphql) like board-summary.js fetchDailyFlow.
 */

const { findOwnerDecisions, ownerDecisionClosedReason } = require('./owner-decision-notify.js');
const { isAutomationParked, OWNER_HOLD_PARK_RE, visualAskOpen } = require('./headless-dispatchability.js');
const { parseRecheckAfter, parseRecheckAfterFromCard } = require('./recheck-stamp.js');
const { TERMINAL_STATE_TYPES_GQL } = require('./linear-state-types.js');
const { recheckVerdict } = require('./check-env-cause.js');
const { skipReason, historySkipReason, pausedHistorySkipReason } = require('./cloud-worker-pick.js');
const { codexBouncedRecently, codexBounceCapped } = require('./codex-runner.js');
const { proseDateWait } = require('./prose-date-wait.js');
const { pastDateHold } = require('./recheck-past-date.js');
const { mapIssueToCard } = require('./linear-recheck-source.js');

// Order matters: a card's exclusive category is the first one whose trait it has.
// BRO-7139: `handlers` names the jobs in board-handlers.js that act on the row (empty = nothing does;
// board-handlers.test.mjs pins every such gap in KNOWN_GAPS).
const CATEGORIES = [
  { key: 'waiting-owner', label: 'Waiting on your answer', handlers: ['owner-decision-emails'] },
  // BRO-8861: a card whose DECISION NEEDED block the owner emailer refuses to send (clarityHold: no options, no
  // "why this is your call", no recommendation) is held for the owner but nothing reaches them. It must not
  // count as "waiting on your answer" until the question is rewritten.
  { key: 'owner-question-unclear', label: 'Held for you, but the question needs rewording', handlers: ['owner-hold-sweep'] },
  { key: 'being-worked', label: 'Being worked on now', handlers: ['linear-reclaim-abandoned'] },
  { key: 'started-idle', label: 'Started, but no update for 2+ days', handlers: ['linear-reclaim-abandoned', 'close-stuck-verified-cards'] },
  { key: 'dated-future', label: 'Waiting for a date in the future', handlers: ['autonomous-acceptance-recheck'] },
  // BRO-6853: split by the recheck ledger's last verdict. Without a ledger every past-dated card is "waiting".
  // BRO-8966: the recheck hands a still-failing card back to a worker once the last hand-off is 7 days
  // old (max 2 re-hand-offs a stamp, then the dead-end handler owns it); held cards get a triage read.
  { key: 'dated-past-failed', label: 'Date passed, its check failed', handlers: ['autonomous-acceptance-recheck', 'llm-triage'] },
  { key: 'dated-past', label: 'Date passed, waiting for its check', handlers: ['autonomous-acceptance-recheck'] },
  { key: 'parked-real-block', label: 'Needs a password, money or your own accounts', handlers: ['owner-hold-sweep'] }, // BRO-8796 keep-or-close question: off by default since BRO-9096 (owner rule class C)
  { key: 'parked-automatic', label: 'Automatic alert or estimate', handlers: ['sweep-resolved-alert-cards', 'sweep-recovered-alert-cards'] },
  { key: 'parked-owner-wording', label: 'Says it needs you, but asks nothing', handlers: ['owner-hold-sweep'] },
  // BRO-8925: a MAC-ONLY card (line or label) waits for the Mac Studio, not for the owner or a worker. Below the
  // rows that still need someone (a real owner block, an alert, owner wording), above "no reason written": MAC-ONLY is the reason.
  { key: 'mac-lane', label: 'Waiting for the Mac Studio', handlers: ['mac-lane-drain', 'mac-lane-sweep'] }, // BRO-8997: the Mac's launchd drain applies; the sweep reports (BRO-8966)
  { key: 'parked-no-reason', label: 'Parked with no reason written', handlers: ['llm-triage', 'board-hygiene-sweep'] },
  { key: 'parked-prose-wait', label: 'Waits on a time written in words, so never restarts', handlers: ['llm-triage', 'board-hygiene-sweep'] },
  { key: 'parked-other', label: 'Parked for another reason', handlers: ['llm-triage'] },
  { key: 'paused', label: 'Paused', handlers: ['dead-end-card-handler'] },
  { key: 'ready', label: 'Ready, a worker will pick it up', handlers: ['board-worker', 'close-stuck-verified-cards'] },
  { key: 'cooling-off', label: 'Cooling off after recent activity', handlers: ['board-worker'] },
  // BRO-7880: a "check this again later" card (NOT-BEFORE line); a worker takes it once the time passes.
  { key: 'scheduled', label: 'Scheduled check, a worker takes it at its time', handlers: ['board-worker'] },
  { key: 'codex-bounced', label: 'Second-check reviewer rejected it, short wait', handlers: ['codex-runner'] },
  { key: 'owner-gated-no-question', label: 'Held for you, but no question written yet', handlers: ['owner-hold-sweep'] },
  { key: 'needs-safe-check', label: 'Needs a way to prove it works (a daily job drafts these)', handlers: ['enrich-card-acceptance'] },
  { key: 'other', label: 'Other', handlers: ['llm-triage'] },
];
// BRO-6870: the morning email shows the rows under four plain headings. Every
// category key sits in exactly one group (tested), so subtotals add to the total.
const GROUPS = [
  { key: 'needs-you', title: 'Needs you', blurb: 'Waiting for a yes or no from you.',
    keys: ['waiting-owner'] },
  { key: 'moving', title: 'Moving', blurb: 'Nothing to do. Workers pick these up and dated ones restart on their own.',
    keys: ['being-worked', 'ready', 'cooling-off', 'scheduled', 'dated-future'] },
  { key: 'stuck', title: 'Stuck, the system is handling it', blurb: 'A daily job reclaims, rechecks or asks again. Nothing to do unless one is Urgent.',
    keys: ['started-idle', 'dated-past', 'dated-past-failed', 'needs-safe-check', 'codex-bounced', 'owner-question-unclear', 'owner-gated-no-question', 'parked-owner-wording', 'parked-no-reason', 'parked-prose-wait'] },
  { key: 'parked', title: 'Parked on purpose', blurb: 'Held until the block clears. Nothing to do.',
    keys: ['mac-lane', 'parked-real-block', 'parked-automatic', 'parked-other', 'paused', 'other'] },
];

/**
 * PURE. The report's category rows under GROUPS, with subtotals. A category nobody put in a group
 * lands in a last "Not sorted yet" group, so a new category can never blank the email table or lose cards
 * (a test still requires every CATEGORIES key to have a real group).
 */
function groupBoard(report) {
  const byKey = new Map((report.categories || []).map((c) => [c.key, c]));
  const placed = new Set(GROUPS.flatMap((g) => g.keys));
  const uh = (c) => c.byPriority.urgent + c.byPriority.high;
  const make = (g, rows) => ({ key: g.key, title: g.title, blurb: g.blurb, rows, exclusive: rows.reduce((a, c) => a + c.exclusive, 0),
    overlap: rows.reduce((a, c) => a + c.overlap, 0), urgentHigh: rows.reduce((a, c) => a + uh(c), 0) });
  const groups = GROUPS.map((g) => make(g, g.keys.map((k) => byKey.get(k)).filter(Boolean)));
  const lost = [...byKey.values()].filter((c) => !placed.has(c.key));
  if (lost.length) groups.push(make({ key: 'unsorted', title: 'Not sorted yet', blurb: 'New kinds of card that have not been placed under a heading.' }, lost));
  return groups;
}

// Same idle window as linear-reclaim-abandoned.js RECLAIM_IDLE_MS.
const STARTED_IDLE_MS = 48 * 60 * 60 * 1000;
const COMMENT_FETCH_CAP = 100;
const NEEDS_SAFE_CHECK_REASONS = new Set(['no-safe-verify', 'verify-not-cloud-runnable']);

const PRIORITY_KEYS = { 1: 'urgent', 2: 'high', 3: 'medium', 4: 'low', 0: 'none' };
// Same priority-to-lane map as check-linear-drain-health.js tierOf.
const TIER_BY_PRIORITY = { 1: 'p0p1', 2: 'p0p1', 3: 'p2', 4: 'p3' };
const PARKED_REASON_RE = /^\s*PARKED\s*:(.*)$/gim;
// A park only the owner can lift (key, credential, money, the owner's own accounts). One list, shared with
// linear-brain's Mac-park refusal so the two never disagree: see mac-only-marker.js (BRO-8925).
const { REAL_BLOCK_RE, isMacOnlyCard } = require('./mac-only-marker.js');
const MACHINE_FILED_RE = /notify-pending-commercial/i;
const MACHINE_TITLE_RE = /^\s*BSC (?:Daily|Rebuild)\b/i;
// Skip reasons meaning the dispatcher holds the card for the owner (BRO-6443).
const OWNER_GATED_REASONS = new Set(['awaiting-owner', 'owner-judgment', 'blocker-OWNER_DECISION_GATE']);
const COOLING_REASONS = new Set(['recent-activity', 'recently-paused', 'paused-repeatedly']);

function priorityKey(p) { return PRIORITY_KEYS[Number(p)] || 'none'; }

/** Comments oldest first (the helpers that scan for "the newest" read from the end). */
function sortedComments(issue) {
  const nodes = (issue && issue.comments && Array.isArray(issue.comments.nodes)) ? issue.comments.nodes : [];
  return nodes.filter(Boolean).slice().sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0));
}

function parkReasons(description) {
  return [...String(description || '').matchAll(PARKED_REASON_RE)].map((m) => m[1].trim());
}

/** Start of the UTC day: RECHECK-AFTER stamps are UTC dates (recheck-stamp.js). */
function utcDayStart(nowMs) {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** An open owner question (or awaiting-owner label, or open visual ask) nobody has answered. */
function waitsOnOwner(issue, bodies, { secret, nowMs }) {
  if (visualAskOpen(issue.description, bodies)) return true;
  const d = findOwnerDecisions([issue])[0];
  if (!d) return false;
  // BRO-8925: the same open/closed rule as the Call Sheet, the emails and the digest.
  return !ownerDecisionClosedReason(issue, d, { secret, now: nowMs });
}

/**
 * BRO-8861: why the owner emailer would refuse this card's DECISION NEEDED block, or null. Null when there is
 * no written question (label-only cards) or an open visual ask (that has its own answer path).
 */
function unclearOwnerQuestion(issue, bodies) {
  if (visualAskOpen(issue.description, bodies)) return null;
  const d = findOwnerDecisions([issue])[0];
  if (!d || !d.question) return null;
  return require('./owner-decision-email.js').clarityHold({ question: d.question, description: issue.description });
}

/** BRO-8499: a started (In Review/In Progress) card whose newest RECHECK-AFTER stamp is still in the future. */
function startedWaitsOnRecheck(comments, nowMs) {
  return pausedHistorySkipReason(comments, nowMs) === 'recheck-pending';
}

/**
 * BRO-9560. PURE-ish: true when the card's recurrence-detector check is still inside the class's quiet days after
 * the newest fix (the same rule autoclose applies, checkClassFixTooRecent), so a past RECHECK-AFTER date is not overdue.
 */
function quietWindowHold(issue, nowMs) {
  // Newest text first, like the recheck's own pick; backticks never belong in the slug.
  const text = [...sortedComments(issue).map((c) => String(c.body || '')).reverse(), String(issue && issue.description || '')].join('\n');
  const m = /(?:^|[\s`])(node\s+\S*recurrence-detector\.js\b[^\n`]*--check-class[= ][^\s`]+)/.exec(text);
  if (!m || /VERIFY:\s*retracted/i.test(text)) return false;
  try {
    const card = mapIssueToCard(issue);
    return !!require('./autonomous-recheck-core.js').checkClassFixTooRecent(card, m[1], nowMs);
  } catch { return false; }
}

/** BRO-10062. PURE. True when the card was re-paused after `atMs`: a later comment dates a recheck later than the one that run judged. */
function stampedSince(comments, atMs, notes) {
  if (!atMs) return false;
  const judged = parseRecheckAfterFromCard({ comments: comments.filter((c) => Date.parse(c.createdAt) <= atMs).map((c) => c.body), notes });
  // A later comment merely quoting the failed date is not a re-pause.
  const floor = judged == null ? utcDayStart(atMs) - 1 : judged;
  return comments.some((c) => Date.parse(c.createdAt) > atMs && parseRecheckAfter(c.body) > floor);
}

/**
 * PURE. Every trait one card has, and why it is in "Other" when it lands there.
 * -> { traits: Set<key>, reason }
 */
function cardTraits(issue, { nowMs, secret = null, lastRecheckStatus = null, lastRecheckAt = null } = {}) {
  const traits = new Set(['other']);
  const comments = sortedComments(issue);
  const bodies = comments.map((c) => String(c.body || ''));
  const description = String(issue.description || '');
  const stateName = String(issue.state && issue.state.name || '');
  const stateType = String(issue.state && issue.state.type || '');

  if (waitsOnOwner(issue, bodies, { secret, nowMs })) {
    // BRO-8861: waiting on the owner means a question the owner can actually receive. A written-but-unclear
    // block (the emailer's own clarityHold) is its own row, whatever parked/paused trait the card also has.
    if (unclearOwnerQuestion(issue, bodies)) traits.add('owner-question-unclear');
    else traits.add('waiting-owner');
  }
  if (stateType === 'started') {
    // Newest touch = card edit or newest comment. A full comment page may hide a newer one: count it active.
    const touched = Math.max(Date.parse(issue.updatedAt) || 0, ...comments.map((c) => Date.parse(c.createdAt) || 0));
    const idle = touched > 0 && comments.length < COMMENT_FETCH_CAP && nowMs - touched >= STARTED_IDLE_MS;
    // BRO-8499: an idle In Review fix whose newest RECHECK-AFTER comment stamp is still ahead waits on its
    // date (same rule as the picker's pausedHistorySkipReason 'recheck-pending'). The nightly recheck does not
    // read started cards, so this is a count fix only: once the date passes it reverts to started-idle and
    // the reclaim/closer handlers act on it as before.
    if (idle && startedWaitsOnRecheck(comments, nowMs)) traits.add('dated-future');
    else traits.add(idle ? 'started-idle' : 'being-worked');
  }

  // The recheck only reads paused (Paused/Backlog) cards, so an old stamp on a
  // card back in Todo or In Progress is history, not a date it waits on.
  let quietHeld = false;
  const stamp = (stateName === 'Paused' || stateName === 'Backlog')
    ? parseRecheckAfterFromCard({ comments: bodies, notes: description }) : null;
  if (stamp != null) {
    if (stamp >= utcDayStart(nowMs)) traits.add('dated-future');
    else if (lastRecheckStatus === 'held' && !pastDateHold(mapIssueToCard(issue), nowMs)) { traits.add('dated-future'); quietHeld = true; }
    // A failed check always shows, held or not: nothing else surfaces it. BRO-10062: unless a newer
    // stamp comment re-paused the card after that run; the verdict is about the work before it.
    else if (lastRecheckStatus === 'fail' && !stampedSince(comments, lastRecheckAt, description)) traits.add('dated-past-failed');
    // BRO-7689: the nightly recheck still runs a held card's test, but never hands it to a worker,
    // and a card already handed off is the worker's. Neither is "waiting for its check": it falls
    // through to its parked-* row (owner-hold-sweep can then act on it) or Paused. Same rule as the
    // digest headline (board-summary.js, BRO-7686).
    else if (!pastDateHold(mapIssueToCard(issue), nowMs)) {
      // BRO-9560: the stamp can fall before the class's quiet window after the fix (21 or 28 days). The nightly
      // recheck passes the card but keeps it open on purpose until then, so it is waiting, not overdue.
      if (lastRecheckStatus === 'pass' && quietWindowHold(issue, nowMs)) { traits.add('dated-future'); quietHeld = true; }
      else traits.add('dated-past');
    }
  }

  const reasons = parkReasons(description);
  const parked = reasons.length > 0 || stateName === 'Backlog';
  if (reasons.some((r) => REAL_BLOCK_RE.test(r))) traits.add('parked-real-block');
  if (parked && (isAutomationParked(description) || MACHINE_FILED_RE.test(description) || MACHINE_TITLE_RE.test(issue.title || ''))) traits.add('parked-automatic');
  if (reasons.some((r) => OWNER_HOLD_PARK_RE.test(r))) traits.add('parked-owner-wording');
  if (stateName === 'Backlog' && !reasons.length) traits.add('parked-no-reason');
  if (reasons.some((r) => proseDateWait(r)) && stamp == null) traits.add('parked-prose-wait');
  if (reasons.length) traits.add('parked-other');
  if (stateName === 'Paused') traits.add('paused');

  const tier = TIER_BY_PRIORITY[Number(issue.priority)];
  const skip = tier ? skipReason(issue, nowMs, { tier }) : 'no-priority';
  const history = historySkipReason(issue, comments, nowMs);
  // Two Codex rejections hand the card to the Claude worker for good (BRO-6857): still ready, for that lane.
  const capped = codexBounceCapped(comments, nowMs);
  const bounced = !capped && codexBouncedRecently(comments, nowMs);
  if (!skip && !history && !bounced) traits.add('ready');
  if (COOLING_REASONS.has(skip) || COOLING_REASONS.has(history)) traits.add('cooling-off');
  if (bounced) traits.add('codex-bounced');
  // Last so every other row wins first. A card that carries a real open question is waiting-owner, not
  // "no question written": the trait means gated AND unasked (BRO-8858: it used to stick on 15 asked cards).
  // A card waiting on a future RECHECK-AFTER / NOT-BEFORE date is waiting on the date, not on an unasked owner.
  if ((OWNER_GATED_REASONS.has(skip) || OWNER_GATED_REASONS.has(history)) && !traits.has('waiting-owner') && !traits.has('owner-question-unclear') && !traits.has('dated-future')) traits.add('owner-gated-no-question');

  const why = skip || history;
  if (skip === 'not-before') traits.add('scheduled');
  if (NEEDS_SAFE_CHECK_REASONS.has(why)) traits.add('needs-safe-check');
  // BRO-8925: last, so a Mac card that still needs a question written or a safe check keeps that stuck row
  // (the Mac drain cannot take it either way).
  if (stateType !== 'started' && !traits.has('owner-gated-no-question') && !traits.has('needs-safe-check') && isMacOnlyCard(issue)) traits.add('mac-lane');

  const reason = skip || history || (bounced ? 'codex-bounced' : null) || `state-${stateType || 'unknown'}`;
  // BRO-8964: the date a waiting card's check is due (ms, UTC day start), so the board health summary can say how many come due this week.
  // A card held by the quiet window has no date it is overdue against (BRO-9560): the digest counts dueMs < today.
  return { traits, reason, dueMs: stamp != null && Number.isFinite(stamp) && !quietHeld ? stamp : null };
}

function emptyPriorities() { return { urgent: 0, high: 0, medium: 0, low: 0, none: 0 }; }

/**
 * PURE. The board report. `issues` are the open cards with comments
 * ({identifier,title,description,priority,url,createdAt,updatedAt,state{name,type},labels{nodes},comments{nodes}}).
 * `secret` is APPROVAL_HMAC_SECRET: without it the "already answered" test can
 * only see the ANSWERED line the answer path writes, so answeredCheck says so.
 * Throws when the exclusive counts do not add up to the open count.
 */
function categorizeBoard(issues, { now = new Date(), secret = null, lastRecheckStatusById = null } = {}) {
  const nowMs = now.getTime();
  const rows = new Map(CATEGORIES.map((c) => [c.key, { ...c, exclusive: 0, overlap: 0, byPriority: emptyPriorities() }]));
  const cards = [];
  const list = (issues || []).filter((i) => i && i.identifier);
  for (const issue of list) {
    let traits;
    let reason;
    let dueMs = null;
    try {
      ({ traits, reason, dueMs } = cardTraits(issue, { nowMs, secret, lastRecheckStatus: lastRecheckStatusById && lastRecheckStatusById.get(issue.identifier) || null,
        lastRecheckAt: lastRecheckStatusById && lastRecheckStatusById.atById && lastRecheckStatusById.atById.get(issue.identifier) || null }));
    } catch (err) {
      // One malformed card must not blank the whole report.
      traits = new Set(['other']);
      reason = `categorize-error: ${String(err && err.message || err).slice(0, 80)}`;
    }
    const category = CATEGORIES.find((c) => traits.has(c.key)).key;
    // "Other" is the fallback, so it fits only the cards that land there.
    for (const key of traits) if (key !== 'other' || category === 'other') rows.get(key).overlap++;
    const row = rows.get(category);
    row.exclusive++;
    row.byPriority[priorityKey(issue.priority)]++;
    cards.push({
      identifier: issue.identifier,
      title: issue.title || issue.identifier,
      url: issue.url || null,
      priority: Number(issue.priority) || 0,
      state: issue.state && issue.state.name || null,
      // BRO-7137: the digest's stuck-pile count reads card age from this same report.
      createdAt: issue.createdAt || null,
      dueMs,
      category,
      reason: category === 'other' ? reason : null,
      traits: CATEGORIES.map((c) => c.key).filter((k) => k !== 'other' && traits.has(k)),
    });
  }
  const categories = [...rows.values()];
  const sum = categories.reduce((a, c) => a + c.exclusive, 0);
  if (sum !== list.length) {
    throw new Error(`board-categories invariant broken: exclusive counts sum to ${sum} but ${list.length} cards are open`);
  }
  const totals = { exclusive: sum, byPriority: emptyPriorities() };
  for (const c of categories) for (const k of Object.keys(totals.byPriority)) totals.byPriority[k] += c.byPriority[k];
  return {
    generatedAt: now.toISOString(),
    open: list.length,
    answeredCheck: secret ? 'full' : 'answered-line-only',
    categories,
    totals,
    importantStuck: importantAndStuck(cards),
    cards,
  };
}

// Other-row reasons that mean the dispatcher holds the card for the owner.
function ownerGatedNoQuestion(report) {
  return (report.cards || []).filter((c) => c.category === 'owner-gated-no-question'
    || (c.category === 'other' && OWNER_GATED_REASONS.has(c.reason))).length;
}

const NOT_STUCK = new Set(['waiting-owner', 'dated-future', 'dated-past', 'dated-past-failed']);

/**
 * Urgent or High cards nobody is on: not being worked, not dated, not waiting on
 * the owner. Only In Progress counts as worked here: In Review is a started state
 * too, and idle In Review cards are where stuck work hides (in-review-backlog.js).
 */
function importantAndStuck(cards) {
  return cards
    .filter((c) => (c.priority === 1 || c.priority === 2) && !c.traits.some((t) => NOT_STUCK.has(t)))
    .filter((c) => !(c.traits.includes('being-worked') && c.state !== 'In Review'))
    .sort((a, b) => a.priority - b.priority || a.identifier.localeCompare(b.identifier, undefined, { numeric: true }));
}

/** Last 24h from board-numbers' flow walk (fetchBoardInflowCounts, windowDays 1). */
function flowFromInflow(f) {
  if (!f) return null;
  const ex = f.excluded || {};
  return {
    created: f.created,
    createdSelf: (ex.created && ex.created.sessionTracking) || 0,
    done: f.completed,
    doneSelf: (ex.completed && ex.completed.sessionTracking) || 0,
    canceled: f.canceled,
    truncated: !!f.truncated,
  };
}

/** The counts a later run compares against: no titles or ids (the file can sit in a checkout). */
function snapshotOf(report, flow = null) {
  return {
    generatedAt: report.generatedAt,
    open: report.open,
    categories: report.categories.map((c) => ({ key: c.key, exclusive: c.exclusive, overlap: c.overlap })),
    importantStuck: report.importantStuck.length,
    flow,
  };
}

/** PURE. Per-category change from a saved snapshot (or full --json report) to now. */
function compareReports(prev, cur) {
  const before = new Map(((prev && prev.categories) || []).map((c) => [c.key, c]));
  return {
    from: prev && prev.generatedAt || null,
    to: cur.generatedAt,
    open: { before: prev && Number.isFinite(prev.open) ? prev.open : null, after: cur.open },
    rows: cur.categories.map((c) => {
      const b = before.get(c.key);
      return { key: c.key, label: c.label, before: b ? b.exclusive : null, after: c.exclusive, delta: b ? c.exclusive - b.exclusive : null };
    }),
  };
}

/**
 * PURE. Last real verdict per card from the recheck ledger rows (BRO-6853). Only cards keyed
 * "BRO-N" count (older rows are Notion ids); a skipped row (status null) says nothing about the
 * check, so it never overwrites an earlier verdict. Rows are read oldest first.
 * -> Map<identifier, 'pass'|'fail'|'unverifiable'|...>
 */
function lastRecheckStatuses(entries, nowMs = Date.now()) {
  const out = new Map();
  // When each verdict was written, so cardTraits can drop one older than the card's newest pause (BRO-10062).
  out.atById = new Map();
  out.passAtById = new Map();
  // Sorted by ts so an appended retry of an older run cannot overwrite a newer verdict.
  const rows = (entries || []).filter(Boolean).slice().sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')));
  for (const e of rows) {
    if (!e || e.event !== 'recheck' || !/^BRO-\d+$/.test(String(e.cardId || '')) || !e.status) continue;
    // BRO-7138: a check that could not run on the recheck machine did not fail.
    out.set(e.cardId, recheckVerdict(e).status);
    out.atById.set(e.cardId, Date.parse(e.ts || '') || 0);
    out.passAtById.set(e.cardId, e.earliestPass && e.earliestPass.at || null);
  }
  // BRO-10062: the nightly held this "fail" because its check could not pass yet (quiet window). The hold
  // belongs to that verdict, however long until the card's next turn (the nightly rotates cards).
  const handoff = new Map();
  const runOf = new Map();
  for (const e of rows) {
    if (!e || !e.cardId) continue;
    if (e.event === 'recheck' && e.status) runOf.set(e.cardId, e.runId);
    if (e.event === 'recheck-handoff-held' || e.event === 'recheck-handoff') handoff.set(e.cardId, e);
  }
  for (const [id, e] of handoff) {
    if (e.event !== 'recheck-handoff-held' || out.get(id) !== 'fail' || e.runId !== runOf.get(id) || !(Date.parse(e.ts || '') >= out.atById.get(id))) continue;
    // Window still shut: waiting for a date. Window open now: waiting for its next check.
    out.set(id, Date.parse(out.passAtById.get(id) || '') <= nowMs ? 'due' : 'held');
  }
  return out;
}

/**
 * BRO-8611. PURE. Card ids whose newest nightly verdict was "hand-off held: quiet window not over"
 * (a recheck-handoff-held row newer than the card's last recheck-handoff, within the last 30h, so
 * one later run does not keep a card held). The digest counts them as waiting, not overdue,
 * matching decideHandoff (recheck-handoff.js earlyWindowHold).
 */
function earlyHeldCardIds(entries, nowMs = Date.now()) {
  const last = new Map();
  for (const e of entries || []) {
    if (!e || (e.event !== 'recheck-handoff-held' && e.event !== 'recheck-handoff') || !e.cardId) continue;
    const prev = last.get(e.cardId);
    if (!prev || String(e.ts || '') >= String(prev.ts || '')) last.set(e.cardId, e);
  }
  const out = new Set();
  for (const [id, e] of last) if (e.event === 'recheck-handoff-held' && nowMs - Date.parse(e.ts || '') < 30 * 3_600_000) out.add(id);
  return out;
}

/** Fail-soft: earlyHeldCardIds over the recheck ledger file; empty when it is missing. */
function readEarlyHeldCardIds(ledgerPath, nowMs = Date.now()) {
  const fs = require('fs');
  const path = require('path');
  const file = ledgerPath || path.join(__dirname, '..', '..', 'data', 'audit', 'autonomous-recheck-ledger.jsonl');
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return new Set(); }
  const entries = [];
  for (const line of text.split('\n')) { if (!line.trim()) continue; try { entries.push(JSON.parse(line)); } catch { /* torn line */ } }
  return earlyHeldCardIds(entries, nowMs);
}

/** Ledger entries for the board report; [] when the file is missing (every past-dated card then reads "waiting"). */
function readRecheckLedgerStatuses(ledgerPath) {
  const fs = require('fs');
  const path = require('path');
  const file = ledgerPath || path.join(__dirname, '..', '..', 'data', 'audit', 'autonomous-recheck-ledger.jsonl');
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return new Map(); }
  const entries = [];
  for (const line of text.split('\n')) { if (!line.trim()) continue; try { entries.push(JSON.parse(line)); } catch { /* skip a torn line */ } }
  return lastRecheckStatuses(entries);
}

/**
 * BRO-7697: the one honest number. Share of Done cards whose own check held on the FIRST independent
 * recheck in the last 30 days (a card that failed, was reopened and later fixed still counts as a miss).
 * Reads the CI-written recheck ledger; null when it is missing or nothing was testable.
 */
function readDoneHeldLine(ledgerPath, { now = Date.now() } = {}) {
  const fs = require('fs');
  const path = require('path');
  const file = ledgerPath || path.join(__dirname, '..', '..', 'data', 'audit', 'autonomous-recheck-ledger.jsonl');
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const entries = [];
  for (const line of text.split('\n')) { if (!line.trim()) continue; try { entries.push(JSON.parse(line)); } catch { /* torn line */ } }
  const { heldShare } = require('./autonomous-recheck-core.js');
  const h = heldShare(entries, { now, days: 30, which: 'first' });
  if (h.share == null) return null;
  const tested = h.pass + h.fail;
  return `Done cards that held up when re-checked independently (last 30 days, first check): ${Math.round(h.share * 100)}% (${h.pass} of ${tested}). ${plural(h.fail, 'card')} did not hold; ${h.couldNotRun + h.unverifiable} more could not be checked automatically.`;
}

/** PURE. Cards categorizeBoard could not read (counted under Other with a categorize-error reason). */
function countUncategorizable(report) {
  return (report.cards || []).filter((c) => /^categorize-error/.test(c.reason || '')).length;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function flowLine(flow) {
  if (!flow) return 'Last 24 hours: not available.';
  const self = (n) => (n ? ` (plus ${n} that sessions filed to track their own work)` : '');
  return `Last 24 hours: ${plural(flow.created, 'card')} added${self(flow.createdSelf)}, ${flow.done} done${self(flow.doneSelf)}, ${flow.canceled} canceled${flow.truncated ? ' (minimums: Linear did not return every card)' : ''}.`;
}

/**
 * PURE. The plain-English table sessions paste to the owner. No card ids,
 * reason codes or file names: the owner reads titles and categories.
 */
function formatMarkdown(report, { flow = null, maxStuck = 15, heldLine = null } = {}) {
  const urgentHigh = (c) => c.byPriority.urgent + c.byPriority.high;
  const lines = [
    `**The board: ${plural(report.open, 'open card')}**`,
    '',
    '| Category | Only here | All with this | Urgent+High |',
    '|---|---:|---:|---:|',
    ...report.categories.map((c) => `| ${c.label} | ${c.exclusive} | ${c.overlap} | ${urgentHigh(c)} |`),
    `| **Total** | **${report.totals.exclusive}** | | **${report.totals.byPriority.urgent + report.totals.byPriority.high}** |`,
    '',
    '"Only here" counts each card once, in the first row that fits it, so it adds up to the total. "All with this" counts every card that fits the row.',
    '',
    flowLine(flow),
    '',
    ...(heldLine ? [heldLine, ''] : []),
  ];
  const stuck = report.importantStuck;
  if (!stuck.length) {
    lines.push('Important and stuck: none. Every Urgent or High card is being worked, dated or waiting on you.');
  } else {
    const label = new Map(CATEGORIES.map((c) => [c.key, c.label]));
    lines.push(`Important and stuck (${plural(stuck.length, 'Urgent or High card')} nobody is on):`);
    for (const c of stuck.slice(0, maxStuck)) lines.push(`- ${c.priority === 1 ? 'Urgent' : 'High'}: ${c.title} (${c.state === 'In Review' ? 'In Review, nobody on it' : label.get(c.category)})`);
    if (stuck.length > maxStuck) lines.push(`- and ${stuck.length - maxStuck} more`);
  }
  const gated = ownerGatedNoQuestion(report);
  if (gated) lines.push('', `${plural(gated, 'card')} ${gated === 1 ? 'is' : 'are'} held for you but ${gated === 1 ? 'has' : 'have'} no clear DECISION NEEDED question, so ${gated === 1 ? 'it is' : 'they are'} not in "Waiting on your answer". ${gated === 1 ? 'It needs' : 'They need'} a real question or a release to a worker.`);
  const broken = countUncategorizable(report);
  if (broken) lines.push('', `${plural(broken, 'card')} could not be read and ${broken === 1 ? 'is' : 'are'} counted under Other.`);
  if (report.answeredCheck !== 'full') {
    lines.push('', '_Answered questions were recognised from the card text only (no answer-link secret in this run)._');
  }
  return lines.join('\n');
}

function formatCompareMarkdown(cmp) {
  const d = (n) => (n == null ? 'new' : n > 0 ? `+${n}` : String(n));
  return [
    `**Board change since ${cmp.from ? cmp.from.slice(0, 16).replace('T', ' ') + ' UTC' : 'the saved report'}**`,
    '',
    '| Category | Before | Now | Change |',
    '|---|---:|---:|---:|',
    ...cmp.rows.map((r) => `| ${r.label} | ${r.before == null ? '' : r.before} | ${r.after} | ${d(r.delta)} |`),
    `| **Open** | ${cmp.open.before == null ? '' : cmp.open.before} | ${cmp.open.after} | ${cmp.open.before == null ? '' : d(cmp.open.after - cmp.open.before)} |`,
  ].join('\n');
}

// ── I/O (graphql injected) ────────────────────────────────────────────────

const OPEN_BOARD_QUERY = `query OpenBoard($teamKey: String!, $after: String) {
  issues(filter: { team: { key: { eq: $teamKey } }, state: { type: { nin: ${TERMINAL_STATE_TYPES_GQL} } } }, first: 100, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { id identifier title description priority url createdAt updatedAt state { name type } labels { nodes { name } }
      comments(first: 100, orderBy: createdAt) { nodes { body createdAt } pageInfo { hasNextPage endCursor } } }
  }
}`;
const MAX_PAGES = 15;

/** Every open card with its comments. Refuses a partial list rather than report a short board. */
async function fetchOpenBoard({ graphql, teamKey = 'BRO', maxPages = MAX_PAGES } = {}) {
  const out = [];
  let after = null;
  for (let page = 0; page < maxPages; page++) {
    const data = await graphql(OPEN_BOARD_QUERY, { teamKey, after });
    const conn = data && data.issues;
    if (!conn || !Array.isArray(conn.nodes)) throw new Error('Linear returned no issues connection for the open board');
    for (const issue of conn.nodes) {
      if (issue.comments && issue.comments.pageInfo && issue.comments.pageInfo.hasNextPage) {
        issue.comments = await fetchIssueComments({ graphql, id: issue.identifier, initial: issue.comments });
      }
    }
    out.push(...conn.nodes);
    if (!conn.pageInfo || !conn.pageInfo.hasNextPage) return out;
    after = conn.pageInfo.endCursor;
  }
  throw new Error(`more than ${maxPages * 100} open cards; refusing to report a partial board`);
}

// Refuse incomplete comment histories: missing a newer answer can release an owner hold.
async function fetchIssueComments({ graphql, id, initial = null }) {
  const nodes = initial ? [...initial.nodes] : [];
  let pageInfo = initial ? initial.pageInfo : { hasNextPage: true, endCursor: null };
  for (let page = 0; page < 100 && pageInfo && pageInfo.hasNextPage; page++) {
    const data = await graphql(`query($id: String!, $after: String) { issue(id: $id) {
      comments(first: 100, after: $after, orderBy: createdAt) { nodes { body createdAt } pageInfo { hasNextPage endCursor } }
    } }`, { id, after: pageInfo.endCursor });
    const conn = data && data.issue && data.issue.comments;
    if (!conn || !Array.isArray(conn.nodes) || !conn.pageInfo) throw new Error(`Incomplete comments for ${id}`);
    if (conn.pageInfo.hasNextPage && (!conn.pageInfo.endCursor || conn.pageInfo.endCursor === pageInfo.endCursor)) throw new Error(`Invalid comment cursor for ${id}`);
    nodes.push(...conn.nodes);
    pageInfo = conn.pageInfo;
  }
  if (pageInfo && pageInfo.hasNextPage) throw new Error(`Too many comments for ${id}`);
  return { nodes };
}

async function fetchFlowWindow({ graphql, now = new Date(), windowDays = 1 } = {}) {
  const { fetchBoardInflowCounts } = require('./board-numbers.js');
  return flowFromInflow(await fetchBoardInflowCounts({ graphql, now, windowDays }));
}

async function fetchFlow24h({ graphql, now = new Date() } = {}) {
  return fetchFlowWindow({ graphql, now, windowDays: 1 });
}

/** board-report.js flags (kept here so the CLI is a printer and its parsing is tested with the lib). */
function parseReportArgs(argv) {
  const opts = { mode: 'markdown', compare: null, save: null };
  const modes = new Set();
  for (const a of argv) {
    if (a === '--markdown') { opts.mode = 'markdown'; modes.add(a); }
    else if (a === '--json') { opts.mode = 'json'; modes.add(a); }
    else if (a.startsWith('--compare=')) { opts.mode = 'compare'; opts.compare = a.slice('--compare='.length); modes.add('--compare'); }
    else if (a.startsWith('--save=')) opts.save = a.slice('--save='.length);
    else return { error: `unknown argument: ${a}` };
  }
  if (modes.size > 1) return { error: `pick one of ${[...modes].join(', ')}` };
  if (opts.mode === 'compare' && !opts.compare) return { error: '--compare needs a file' };
  if (opts.save === '') return { error: '--save needs a file' };
  return opts;
}

module.exports = {
  sortedComments,
  CATEGORIES, GROUPS, groupBoard, REAL_BLOCK_RE, lastRecheckStatuses, readRecheckLedgerStatuses, earlyHeldCardIds, readEarlyHeldCardIds, readDoneHeldLine,
  cardTraits, quietWindowHold, unclearOwnerQuestion, categorizeBoard, importantAndStuck, ownerGatedNoQuestion, flowFromInflow, snapshotOf, compareReports,
  countUncategorizable, flowLine, formatMarkdown, formatCompareMarkdown, parseReportArgs,
  fetchOpenBoard, fetchIssueComments, fetchFlow24h, fetchFlowWindow,
};
