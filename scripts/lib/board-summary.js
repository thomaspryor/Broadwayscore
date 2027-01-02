'use strict';
/**
 * board-summary.js — the owner-facing "How the board is doing" block at the top
 * of the morning digest (BRO-6081). The owner asked (2026-10-23) for a summary
 * they can read in five seconds: a verdict first (keeping up or falling
 * behind), a 7-day added-vs-closed chart, and four plain tiles. The full Board
 * numbers table (board-numbers.js) moved under Technical details.
 *
 * Email-safe on purpose: tables, inline styles, no SVG or script, so it renders
 * the same in Gmail and iOS Mail. Colors are the dataviz reference palette's
 * categorical slots 2 (orange, added) and 1 (blue, closed), validated together
 * (CVD dE 24.7, both >= 3:1 on white); values and labels stay in text ink.
 */

const TEAM_KEY = 'BRO';
// The digest is sent and dated on the Mac's clock, 07:30 America/New_York
// (launchd plist; send-morning-digest.js date line), so its days are NY days.
const TZ = 'America/New_York';
const DAYS = 7;
// ~425 issues/week is 2 pages; 8 pages x (2 x 6s) bounds the worst case inside
// the digest's shared 330s board-numbers budget.
const MAX_PAGES = 8;
const ADDED_COLOR = '#eb6834';
const CLOSED_COLOR = '#2a78d6';
const INK = '#1a1a19';
const MUTED = '#6b6b66';

// BRO-7595: title, description and state let bucketDailyFlow drop bookkeeping cards
// (board-ceremony.js), the same ones board-numbers' 7-day counts already leave out.
const DAILY_FLOW_QUERY = `query DailyFlow($filter: IssueFilter, $after: String) {
  issues(filter: $filter, first: 250, after: $after, includeArchived: true) {
    pageInfo { hasNextPage endCursor }
    nodes { title description createdAt completedAt canceledAt state { name } }
  }
}`;
const { ceremonyKind } = require('./board-ceremony.js');

/** YYYY-MM-DD of a timestamp in the owner's time zone. */
function localDay(ts, tz = TZ) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts));
}

/**
 * The last `days` complete local dates, oldest first, ending yesterday: the
 * digest goes out around 07:30, so "today" would be a near-empty bar.
 */
function dayKeys(now, days = DAYS, tz = TZ) {
  const today = localDay(now.getTime(), tz);
  const out = [];
  // Step back in 12h increments so a DST day can never skip or repeat a date.
  for (let h = 12; out.length < days && h < (days + 2) * 24; h += 12) {
    const d = localDay(now.getTime() - h * 3_600_000, tz);
    if (d !== today && !out.includes(d)) out.push(d);
  }
  return out.reverse();
}

/**
 * PURE. Issue timestamps -> [{ day, added, closed }] for the last `days` local
 * days (closed = completed or canceled; an issue created and closed in the
 * window counts on both days). Bookkeeping cards (test alarms, routine logs,
 * duplicates, a session's own tracking card closed within 6h) are left out on
 * both sides (BRO-7595): they open and close themselves, so counting them only
 * inflated both bars and their timing skew made the pile look like it grew.
 */
function bucketDailyFlow(nodes, { now = new Date(), days = DAYS, tz = TZ } = {}) {
  const keys = dayKeys(now, days, tz);
  const rows = new Map(keys.map((d) => [d, { day: d, added: 0, closed: 0, canceled: 0 }]));
  const nowMs = now.getTime();
  for (const n of nodes || []) {
    if (!n) continue;
    if (ceremonyKind(n, nowMs)) continue;
    if (n.createdAt) { const r = rows.get(localDay(n.createdAt, tz)); if (r) r.added++; }
    const closedAt = n.completedAt || n.canceledAt;
    if (closedAt) {
      const r = rows.get(localDay(closedAt, tz));
      if (r) { r.closed++; if (!n.completedAt) r.canceled++; }
    }
  }
  return keys.map((d) => rows.get(d));
}

/** Fetch the window's created/closed timestamps and bucket them. -> { days, truncated } */
async function fetchDailyFlow({ graphql, now = new Date(), days = DAYS, teamKey = TEAM_KEY, maxPages = MAX_PAGES } = {}) {
  // Start of the oldest local day, with a day of slack; bucketDailyFlow drops anything outside.
  const since = new Date(now.getTime() - (days + 2) * 86_400_000).toISOString();
  const filter = {
    team: { key: { eq: teamKey } },
    or: [{ createdAt: { gte: since } }, { completedAt: { gte: since } }, { canceledAt: { gte: since } }],
  };
  const nodes = [];
  let after = null;
  for (let page = 0; ; page++) {
    // 15s: pages carry descriptions now (ceremonyKind reads the source footer).
    const data = await graphql(DAILY_FLOW_QUERY, { filter, after }, { maxAttempts: 2, timeoutMs: 15_000, baseMs: 250 });
    const conn = data && data.issues;
    if (!conn || !Array.isArray(conn.nodes)) throw new Error('Linear returned no issues connection for the daily flow');
    nodes.push(...conn.nodes);
    if (!conn.pageInfo || !conn.pageInfo.hasNextPage) return { days: bucketDailyFlow(nodes, { now, days }), truncated: false };
    if (page + 1 >= maxPages) return { days: bucketDailyFlow(nodes, { now, days }), truncated: true };
    after = conn.pageInfo.endCursor;
  }
}

// BRO-7595: a fix that can only be proven later is Paused with a RECHECK-AFTER date
// (CLAUDE.md, Session Discipline). Those cards are already-shipped work waiting for
// the nightly recheck, so the verdict names them instead of calling them backlog.
const AWAITING_CHECK_QUERY = `query AwaitingCheck($filter: IssueFilter, $after: String) {
  issues(filter: $filter, first: 100, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { identifier title description createdAt updatedAt completedAt state { name type }
      comments(first: 50, orderBy: createdAt) { nodes { body createdAt } } }
  }
}`;
// Linear pages comments newest first, so first: 50 is the NEWEST 50 (BRO-5287; never last:,
// which returns the oldest). A re-pause posts a fresh stamp in a new comment (recheck-stamp.js).
const AWAITING_MAX_PAGES = 4;
// More overdue checks than this and the verdict stays "Falling behind": the recheck is not keeping up.
const OVERDUE_CHECK_LIMIT = 10;

/**
 * PURE. Paused cards with a RECHECK-AFTER stamp -> counts. A stamp is overdue once
 * its whole (UTC) day has passed, since the nightly recheck should have run by then.
 * BRO-7686: a past-date card the recheck cannot act on is not an overdue CHECK. One
 * parked on a real block (a held PARKED line or DECISION NEEDED, the rule
 * recheck-handoff.js decideHandoff uses) is counted as parkedPastDate; one the
 * recheck already handed to a worker (its marker after the last stamp) as
 * handedOffPastDate, for HANDOFF_GRACE_DAYS (recheck-handoff.js) after the hand-off. Only `overdue` (still owed a
 * check, or handed off and stuck since) drives the verdict. Must agree with decideHandoff; a test pins it.
 * -> { waiting, overdue, parkedPastDate, handedOffPastDate, waitingAddedInWindow }
 */
function summarizeAwaitingCheck(issues, { now = new Date(), days = DAYS, lastRecheckStatusById = null, earlyHeldIds = null } = {}) {
  const { mapIssueToCard } = require('./linear-recheck-source.js');
  const { parseRecheckAfterFromCard } = require('./recheck-stamp.js');
  const { pastDateHold } = require('./recheck-past-date.js');
  const nowMs = now.getTime();
  // Same local days as the chart's "added" (dayKeys), so the fixes are a subset of the added cards.
  const inWindow = new Set(dayKeys(now, days));
  const out = { waiting: 0, overdue: 0, parkedPastDate: 0, handedOffPastDate: 0, waitingAddedInWindow: 0 };
  for (const issue of issues || []) {
    if (!issue || String(issue.state && issue.state.name || '').toLowerCase() !== 'paused') continue;
    const card = mapIssueToCard(issue);
    const stamp = parseRecheckAfterFromCard(card);
    if (!Number.isFinite(stamp)) continue;
    if (stamp + 86_400_000 <= nowMs) {
      const hold = pastDateHold(card, nowMs);
      if (hold === 'parked') out.parkedPastDate++;
      else if (hold === 'handed-off') out.handedOffPastDate++;
      else if (lastRecheckStatusById && lastRecheckStatusById.get(issue.identifier) === 'pass' && require('./board-categories.js').quietWindowHold(issue, nowMs)) out.waiting++; // BRO-9560: passed, inside the class quiet window
      else if (lastRecheckStatusById && lastRecheckStatusById.get(issue.identifier) === 'held') out.waiting++; // BRO-10062: same hold, however old
      else if (earlyHeldIds && earlyHeldIds.has(issue.identifier) && !(lastRecheckStatusById && lastRecheckStatusById.get(issue.identifier) === 'due')) out.waiting++; // BRO-8611: failed, but its quiet window is not over (decideHandoff held it)
      else out.overdue++;
      continue;
    }
    out.waiting++;
    if (issue.createdAt && inWindow.has(localDay(issue.createdAt))) out.waitingAddedInWindow++;
  }
  return out;
}

/** Fail-soft read of the Paused-with-a-check-date cards. -> summarizeAwaitingCheck + { truncated } */
async function fetchAwaitingCheck({ graphql, now = new Date(), days = DAYS, teamKey = TEAM_KEY, maxPages = AWAITING_MAX_PAGES } = {}) {
  const filter = {
    team: { key: { eq: teamKey } },
    state: { name: { eq: 'Paused' } },
    or: [{ description: { contains: 'RECHECK-AFTER' } }, { comments: { some: { body: { contains: 'RECHECK-AFTER' } } } }],
  };
  const issues = [];
  let after = null;
  for (let page = 0; page < maxPages; page++) {
    const data = await graphql(AWAITING_CHECK_QUERY, { filter, after }, { maxAttempts: 2, timeoutMs: 6_000, baseMs: 250 });
    const conn = data && data.issues;
    if (!conn || !Array.isArray(conn.nodes)) throw new Error('Linear returned no issues connection for the awaiting-check count');
    issues.push(...conn.nodes);
    if (!conn.pageInfo || !conn.pageInfo.hasNextPage) return { ...summarizeAwaitingCheck(issues, { now, days, lastRecheckStatusById: require('./board-categories.js').readRecheckLedgerStatuses(), earlyHeldIds: require('./board-categories.js').readEarlyHeldCardIds(null, now.getTime()) }), truncated: false };
    after = conn.pageInfo.endCursor;
  }
  return { ...summarizeAwaitingCheck(issues, { now, days, lastRecheckStatusById: require('./board-categories.js').readRecheckLedgerStatuses(), earlyHeldIds: require('./board-categories.js').readEarlyHeldCardIds(null, now.getTime()) }), truncated: true };
}

// BRO-9895: fewer than this many cards net a day is a pile that is not moving (board-health-summary.js
// FLAT_PER_DAY). The email said a green "Keeping up" while 251 cards left and 251 arrived.
const FLAT_PER_DAY = 2;
const sum = (rows, k) => rows.reduce((a, r) => a + r[k], 0);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * PURE. The verdict: are cards being closed at least as fast as they arrive?
 * Uses the chart's own days when present so the sentence and the chart agree,
 * else board-numbers' 7-day counts. -> { tone: 'good'|'steady'|'warn'|null, headline, sentence }
 */
function boardVerdict(m, daily, { partial = false } = {}) {
  const open = m.open ? m.open.total : null;
  let added = null;
  let closed = null;
  let canceled = null;
  if (Array.isArray(daily) && daily.length) {
    added = sum(daily, 'added');
    closed = sum(daily, 'closed');
    canceled = sum(daily, 'canceled');
  } else if (m.added.d7 !== null && m.completed.d7 !== null && m.canceled.d7 !== null) {
    added = m.added.d7;
    closed = m.completed.d7 + m.canceled.d7;
    canceled = m.canceled.d7;
  }
  if (added === null) return { tone: null, headline: 'No numbers today', sentence: 'The board could not be read this morning.' };
  const net = added - closed;
  // Canceled is named so a cleanup sweep can't pass as throughput; the pile
  // change is net flow, so "about" (reopens and archiving move it too).
  const closedText = `${closed} cards were closed${canceled ? ` (${canceled} of them canceled, not done)` : ''}`;
  const pile = net === 0 ? ', so the open pile held about steady'
    : `, so the open pile is about ${Math.abs(net)} ${net < 0 ? 'smaller' : 'bigger'}`;
  const sentence = `Over the last 7 days ${closedText} and ${added} were added${pile}${open === null ? '' : ` (${open} open now)`}.`;
  if (partial) return { tone: null, headline: 'Partial numbers today', sentence: `${sentence} Linear did not return every card, so these are minimums.` };
  if (net <= -FLAT_PER_DAY * DAYS) return { tone: 'good', headline: 'The pile is shrinking', sentence };
  if (net <= 0) return { tone: 'steady', headline: net < 0 ? 'Barely shrinking' : 'Holding steady, not shrinking', sentence };
  // BRO-7595: name the shipped-but-unproven fixes so the owner can tell them from real backlog.
  const a = m.awaitingCheck && !m.awaitingCheck.truncated ? m.awaitingCheck : null;
  if (!a) return { tone: 'warn', headline: 'Falling behind', sentence };
  // Clamp: the Paused list and the flow are separate reads, so never claim more fixes than cards added.
  const fixes = Math.min(a.waitingAddedInWindow, added);
  const fixesText = fixes
    ? ` ${fixes} of the added cards are fixes already shipped and waiting for their check date.`
    : '';
  const overdueText = a.overdue
    ? ` ${plural(a.overdue, 'card is', 'cards are')} past ${a.overdue === 1 ? 'its' : 'their'} check date and still open.`
    : '';
  // BRO-7686: named, never hidden, but not counted as the recheck falling behind.
  const pastNotOwed = [
    a.parkedPastDate ? `${plural(a.parkedPastDate, 'is', 'are')} parked on a block` : '',
    a.handedOffPastDate ? `${plural(a.handedOffPastDate, 'was', 'were')} handed to a worker and put back on hold` : '',
  ].filter(Boolean);
  const pastText = pastNotOwed.length
    ? ` Past their check date but not waiting on the check: ${pastNotOwed.join(', ')}.`
    : '';
  // Never green while the pile grows: a middle tone, only when the growth is all waiting fixes and the recheck keeps up.
  if (net - fixes <= 0 && a.overdue <= OVERDUE_CHECK_LIMIT) {
    return { tone: 'steady', headline: 'Growing only by fixes waiting for their check', sentence: `${sentence}${fixesText}${overdueText}${pastText}` };
  }
  return { tone: 'warn', headline: 'Falling behind', sentence: `${sentence}${fixesText}${overdueText}${pastText}` };
}

function weekdayLabel(day, tz = TZ) {
  // day is a local YYYY-MM-DD; noon UTC keeps it on the same calendar date in New York.
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short' }).format(new Date(`${day}T12:00:00Z`));
}

function bar(value, max, color) {
  const pct = max > 0 ? Math.max(value > 0 ? 2 : 0, Math.round((value / max) * 100)) : 0;
  const fill = pct > 0
    ? `<td width="${pct}%" style="background-color:${color};height:8px;line-height:8px;font-size:0;border-radius:0 4px 4px 0;">&nbsp;</td>`
    : '';
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;"><tr>${fill}<td style="height:8px;line-height:8px;font-size:0;">&nbsp;</td></tr></table>`;
}

function renderChart(daily, esc, { now = new Date(), tz = TZ } = {}) {
  const max = Math.max(1, ...daily.map((r) => Math.max(r.added, r.closed)));
  const rows = daily.map((r) => {
    const label = weekdayLabel(r.day, tz);
    return `<tr>
<td style="width:44px;padding:5px 8px 5px 0;font-size:12px;color:${MUTED};vertical-align:middle;white-space:nowrap;">${esc(label)}</td>
<td style="padding:5px 0;vertical-align:middle;">${bar(r.added, max, ADDED_COLOR)}<div style="height:2px;line-height:2px;font-size:0;">&nbsp;</div>${bar(r.closed, max, CLOSED_COLOR)}</td>
<td style="width:64px;padding:5px 0 5px 8px;font-size:12px;color:${INK};text-align:right;vertical-align:middle;white-space:nowrap;">+${r.added} / &minus;${r.closed}</td>
</tr>`;
  }).join('');
  const key = (color, text) => `<span style="white-space:nowrap;"><span style="display:inline-block;width:10px;height:10px;border-radius:2px;background-color:${color};vertical-align:middle;"></span> <span style="vertical-align:middle;">${text}</span></span>`;
  return `<p style="font-size:13px;font-weight:700;color:${INK};margin:16px 0 2px;">Cards added vs closed, last 7 full days</p>
<p style="font-size:12px;color:${MUTED};margin:0 0 4px;">${key(ADDED_COLOR, 'added (+)')} &nbsp;&nbsp; ${key(CLOSED_COLOR, 'closed (&minus;)')}</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${rows}</table>
<p style="font-size:11px;color:${MUTED};margin:2px 0 0;">Closed includes canceled cards. Test alarms, routine logs, duplicates and sessions' own quick tracking cards are left out.</p>`;
}

function tile(big, label, note, esc, side) {
  return `<td width="50%" style="padding:${side === 'left' ? '4px 4px 4px 0' : '4px 0 4px 4px'};vertical-align:top;"><div style="background-color:#f4f4f1;border-radius:8px;padding:10px 12px;">
<div style="font-size:12px;color:${MUTED};">${esc(label)}</div>
<div style="font-size:20px;font-weight:700;color:${INK};line-height:1.3;">${esc(big)}</div>
<div style="font-size:11px;color:${MUTED};">${esc(note)}</div></div></td>`;
}

function money(usd) { return `$${Math.round(usd)}`; }

/** The four tiles: shipped, waiting on you, stuck, cost. Missing data reads "n/a", never 0. */
function tilesFor(m, { startedIdle = null, compact = false } = {}) {
  const lanes7 = m.lanes.d7;
  const lanes1 = m.lanes.d1;
  const shipped = lanes7 ? lanes7.codex + lanes7.claude : null;
  const cost = m.cost || {};
  const claudeUsd = cost.claude && cost.claude.sessions ? cost.claude.totalUsd : null;
  const codexUsd = cost.codex ? cost.codex.usd : null;
  const costBig = claudeUsd === null && codexUsd === null ? 'n/a' : money((claudeUsd || 0) + (codexUsd || 0));
  const costNote = claudeUsd === null
    ? (codexUsd === null ? 'not recorded' : 'Codex checks only; Claude spend not recorded')
    : `Claude ${money(claudeUsd)}${codexUsd === null ? '' : `, Codex checks ${money(codexUsd)}`}`;
  return [
    // landedPerLane counts card ids in landed commit subjects, per lane.
    ['Cards with code shipped', shipped === null ? 'n/a' : String(shipped),
      lanes7 ? `last 7 days; ${lanes1 ? `${lanes1.codex + lanes1.claude} in the last day; ` : ''}Claude ${lanes7.claude}, Codex ${lanes7.codex}` : 'not available'],
    ['Waiting on you', m.waiting === null ? 'n/a' : m.waiting === 0 ? 'Nothing' : plural(m.waiting, m.waitingOther ? 'thing' : 'decision'),
      // BRO-10468: "Nothing" only when mail and the project chat were looked at too.
      m.waiting === null ? 'could not be read' : m.waiting ? 'listed at the top of this email' : m.waitingUnchecked ? `found; ${m.waitingUnchecked} not checked` : 'no decisions, mail or chat questions pending'],
    // BRO-6870: with the board table present the tile IS its "Started, but no update for 2+ days" row (one number, two places).
    Number.isFinite(startedIdle)
      // BRO-9301: the compact note used to say "(the attached report lists them)", which the owner
      // could not place. Say what the number is.
      ? ['Went quiet', plural(startedIdle, 'card'), compact
        ? 'cards a worker started, then went quiet on for 2+ days'
        : 'started, no update for 2+ days (the "Started, but no update" row below)']
      : ['Went quiet', m.stuckCards === null ? 'n/a' : `${m.stuckCards}${m.stuckCardsFloor ? '+' : ''} card${m.stuckCards === 1 && !m.stuckCardsFloor ? '' : 's'}`,
        'started, no progress in 2+ days'],
    ['Spent this week', costBig, costNote],
  ];
}

// BRO-9895: the owner asked (2026-12-25) for the email to say where every open card is, because most
// statuses are fine to sit in. Every CATEGORIES key sits in exactly one row (a test pins it), so the
// rows add up to the open total. `ok` rows need nothing; the others are cards that should be moving.
const PLACES = [
  { ok: true, title: 'Waiting for a check date', note: 'Mostly fixes already live. Each one is tested around its date and closed if it passes.', keys: ['dated-future', 'dated-past'] },
  { ok: true, title: 'With a worker, or in line for one', note: 'Being worked on now, or queued. Some wait a few days for their turn.', keys: ['being-worked', 'ready', 'cooling-off', 'scheduled', 'codex-bounced'] },
  { ok: true, title: 'Automatic alerts and logs', note: 'Most close once the problem clears.', keys: ['parked-automatic'] },
  { ok: true, title: 'On hold on purpose', note: 'Parked or paused, for example behind another card or until the Mac Studio is free.', keys: ['paused', 'parked-other', 'mac-lane'] },
  { ok: true, title: 'Waiting on your answer', note: 'Asked at the top of this email, or in the project chat first for its first day.', keys: ['waiting-owner'] },
  // BRO-10028: filled per card from report.stranded (card-next-step.js), which takes those cards out of the rows they sit in.
  { ok: false, title: 'Nothing lined up to move them', note: 'A check every 4 hours gives each one a next step.', keys: [], stranded: true },
  { ok: false, title: 'Went quiet', note: 'A worker started, then nothing for 2+ days. A daily sweep closes these or sends them back.', keys: ['started-idle'] },
  { ok: false, title: 'Failed the test on its date', note: 'The fix needs another look.', keys: ['dated-past-failed'] },
  { ok: false, title: 'Needs an account, a password or money', note: 'Parked until it is available.', keys: ['parked-real-block'] },
  { ok: false, title: 'Not ready for a worker', note: 'Missing a test, a reason or a clear question. Cleanup jobs work through these slowly.', keys: ['needs-safe-check', 'parked-no-reason', 'parked-prose-wait', 'parked-owner-wording', 'owner-question-unclear', 'owner-gated-no-question', 'other'] },
];

/** PURE. Categorized board -> [{ ok, title, note, count }], empty rows dropped; unknown categories get their own row. */
function cardPlaces(report) {
  const left = new Map(((report && report.categories) || []).map((c) => [c.key, c.exclusive || 0]));
  let moved = 0;
  for (const c of (report && report.stranded) || []) {
    if (!(left.get(c.category) > 0)) continue;
    left.set(c.category, left.get(c.category) - 1);
    moved++;
  }
  const rows = PLACES.map(({ keys, stranded, ...p }) => ({ ...p, count: stranded ? moved : keys.reduce((a, k) => { const n = left.get(k) || 0; left.delete(k); return a + n; }, 0) }));
  const lost = [...left.values()].reduce((a, n) => a + n, 0);
  if (lost) rows.push({ ok: false, title: 'Not sorted yet', note: 'A new kind of card with no place here.', count: lost });
  return rows.filter((r) => r.count > 0);
}

/** "Where the 318 open cards are": what is fine to leave, then what should be moving. '' without a board. */
function renderCardPlacesHtml(report, esc = (s) => String(s)) {
  const rows = cardPlaces(report);
  if (!rows.length) return '';
  const part = (ok, title, bg) => {
    const mine = rows.filter((r) => r.ok === ok);
    if (!mine.length) return '';
    const cell = `background-color:${bg};padding:7px 12px;font-size:13px;font-weight:700;color:${INK};`;
    return `<tr><td style="${cell}">${title}</td><td style="${cell}text-align:right;">${sum(mine, 'count')}</td></tr>`
      + mine.map((r) => `<tr><td style="padding:7px 8px 7px 12px;border-bottom:1px solid #ecece7;"><div style="font-size:13px;color:${INK};">${esc(r.title)}</div><div style="font-size:12px;color:${MUTED};line-height:1.35;">${esc(r.note)}</div></td>`
        + `<td style="width:44px;padding:7px 12px 7px 0;font-size:15px;font-weight:700;color:${INK};text-align:right;vertical-align:top;white-space:nowrap;border-bottom:1px solid #ecece7;">${r.count}</td></tr>`).join('');
  };
  return `<p style="font-size:14px;font-weight:700;color:${INK};margin:16px 0 6px;">Where the ${sum(rows, 'count')} open cards are</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${part(true, 'Where they should be', '#e8f6e8')}${part(false, 'Not moving', '#fdf3dc')}</table>`;
}

/**
 * BRO-10028. The one number the owner judges the stuck-card fix by, with a bar per day: green up to
 * GOOD_DAY_MAX, red above it, grey for a night that was not measured. `trend` is idle-cards.js
 * idleTrend(); '' until the first reading.
 */
function renderIdleHtml(trend, esc = (s) => String(s), { now = new Date(), days = 21 } = {}) {
  const { GOOD_DAY_MAX, IDLE_DAYS, AGED_DAYS, MAX_DATE_AHEAD_DAYS } = require('./idle-cards.js');
  const measured = (trend || []).filter((t) => Number.isFinite(t.count));
  if (!(trend || []).length) return '';
  const last = measured[measured.length - 1] || { count: null };
  const DAY = 86_400_000;
  const newest = trend[trend.length - 1];
  const end = Date.parse(`${newest.date}T00:00:00Z`);
  // A failed count is never a good day, and neither is a number from days ago.
  const stale = newest !== last || now.getTime() - end > 2 * DAY;
  const good = !stale && last.count <= GOOD_DAY_MAX;
  const RED = '#c0392b';
  const GREEN = '#0ca30c';
  const byDate = new Map(measured.map((t) => [t.date, t]));
  const start = Math.max(Date.parse(`${trend[0].date}T00:00:00Z`), end - (days - 1) * DAY);
  const cells = [];
  const max = Math.max(GOOD_DAY_MAX, ...measured.map((t) => t.count));
  for (let d = start; d <= end; d += DAY) {
    const t = byDate.get(new Date(d).toISOString().slice(0, 10));
    const h = t ? Math.max(3, Math.round((t.count / max) * 44)) : 3;
    cells.push(`<td style="width:14px;padding:0 2px 0 0;vertical-align:bottom;font-size:10px;line-height:12px;text-align:center;color:${MUTED};">${t ? t.count : '?'}<div style="height:${h}px;line-height:${h}px;font-size:0;background-color:${t ? (t.count <= GOOD_DAY_MAX ? GREEN : RED) : '#c9c9c3'};">&nbsp;</div></td>`);
  }
  const short = (ms) => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const verdict = last.count == null ? 'The count failed, so this is unknown.' : stale ? `Not measured since ${short(Date.parse(`${last.date}T00:00:00Z`))}.` : good ? `Good day (${GOOD_DAY_MAX} or fewer).` : `Bad day. It should be ${GOOD_DAY_MAX} or fewer.`;
  const extra = [
    last.count ? `Longest quiet: ${last.oldestDays} days.` : '',
    last.aged ? `${last.aged} of them were touched this week but have been open ${AGED_DAYS}+ days.` : '',
    last.dated ? `${last.dated} more have a check date${last.far ? `, ${last.far} of them over ${MAX_DATE_AHEAD_DAYS} days away` : ''}.` : '',
  ].filter(Boolean).join(' ');
  return `<p style="font-size:14px;font-weight:700;color:${INK};margin:16px 0 6px;">Stuck: quiet for ${IDLE_DAYS} days or open for ${AGED_DAYS}, nothing scheduled</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;"><tr>
<td style="width:64px;vertical-align:top;font-size:32px;line-height:36px;font-weight:700;color:${good ? GREEN : RED};">${last.count == null ? '?' : last.count}</td>
<td style="vertical-align:top;"><div style="font-size:13px;font-weight:700;color:${good ? INK : RED};">${esc(verdict)}</div><div style="font-size:12px;color:${MUTED};line-height:1.35;">${esc(extra)}</div></td></tr></table>
<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:8px 0 0;"><tr>${cells.join('')}</tr></table>
<p style="font-size:11px;color:${MUTED};margin:2px 0 0;">${start === end ? `First measured ${short(end)}.` : `One bar a day, ${short(start)} to ${short(end)}. Red is above ${GOOD_DAY_MAX}.`}</p>`;
}

/** The owner-facing block. `daily` is fetchDailyFlow's days or null. */
function renderBoardSummaryHtml(m, daily, esc = (s) => String(s), { now = new Date(), partial = false, startedIdle = null, compact = false, report = null, idleTrend = null } = {}) {
  const v = boardVerdict(m, daily, { partial });
  const tone = v.tone === 'good'
    ? { bg: '#e8f6e8', dot: '#0ca30c', icon: '&#10003;' }
    : v.tone === 'warn' ? { bg: '#fdf3dc', dot: '#b97e00', icon: '!' }
      : v.tone === 'steady' ? { bg: '#e8f0fa', dot: CLOSED_COLOR, icon: '&#8635;' } : { bg: '#f4f4f1', dot: MUTED, icon: '?' };
  const t = tilesFor(m, { startedIdle, compact });
  const tiles = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:10px 0 0;">
<tr>${tile(t[0][1], t[0][0], t[0][2], esc, 'left')}${tile(t[1][1], t[1][0], t[1][2], esc, 'right')}</tr>
<tr>${tile(t[2][1], t[2][0], t[2][2], esc, 'left')}${tile(t[3][1], t[3][0], t[3][2], esc, 'right')}</tr></table>`;
  return `<div style="margin:0 0 18px;">
<p style="font-size:15px;font-weight:700;color:${INK};margin:0 0 8px;">How the board is doing</p>
<div style="background-color:${tone.bg};border-radius:8px;padding:10px 12px;">
<div style="font-size:15px;font-weight:700;color:${INK};"><span style="display:inline-block;width:18px;height:18px;line-height:18px;border-radius:9px;background-color:${tone.dot};color:#fff;font-size:12px;text-align:center;margin-right:6px;">${tone.icon}</span>${esc(v.headline)}</div>
<div style="font-size:13px;color:${INK};margin-top:4px;">${esc(v.sentence)}</div></div>
${!compact && Array.isArray(daily) && daily.length ? renderChart(daily, esc, { now }) : ''}
${tiles}
${compact ? renderIdleHtml(idleTrend, esc, { now }) + renderCardPlacesHtml(report, esc) : ''}
</div>`;
}

/**
 * BRO-6442: the same category table board-report.js prints, email-safe (inline
 * styles, no SVG). Labels wrap and numbers never do, so it reads at 390px.
 * `prev` is yesterday's snapshot (board-categories.js snapshotOf); without it
 * no change column is shown. `report` null renders a visible "unavailable"
 * line rather than dropping the block silently.
 */
function renderBoardCategoriesHtml(report, prev, esc = (s) => String(s)) {
  const title = `<p style="font-size:15px;font-weight:700;color:${INK};margin:0 0 6px;">Every open card, once</p>`;
  if (!report || !Array.isArray(report.categories)) {
    return `<div style="margin:0 0 18px;">${title}<p style="font-size:13px;color:${MUTED};margin:0;">Board table unavailable this morning (the board could not be read from Linear).</p></div>`;
  }
  const before = new Map((prev && Array.isArray(prev.categories) ? prev.categories : []).filter((c) => c && Number.isFinite(c.exclusive)).map((c) => [c.key, c.exclusive]));
  const hasPrev = before.size > 0;
  const delta = (key, now) => {
    if (!before.has(key)) return '';
    const d = now - before.get(key);
    if (!d) return '';
    return ` <span style="font-size:11px;color:${MUTED};">(${d > 0 ? '+' : ''}${d})</span>`;
  };
  const th = (s, align) => `<th style="font-size:11px;font-weight:600;color:${MUTED};text-align:${align};padding:4px 4px;border-bottom:1px solid #e4e4df;">${s}</th>`;
  const num = 'font-size:13px;color:#1a1a19;text-align:right;padding:4px 4px;white-space:nowrap;border-bottom:1px solid #f0f0ec;';
  const bump = (n, was) => (Number.isFinite(was) && n !== was ? ` <span style="font-size:11px;color:${MUTED};">(${n > was ? '+' : ''}${n - was})</span>` : '');
  const groups = require('./board-categories.js').groupBoard(report);
  const rows = groups.map((g) => {
    const gBefore = g.rows.every((c) => before.has(c.key)) && hasPrev ? g.rows.reduce((a, c) => a + before.get(c.key), 0) : null;
    const head = `<tr><td style="font-size:14px;font-weight:700;color:${INK};padding:12px 4px 2px;background-color:#f4f4f1;">${esc(g.title)}</td>`
      + `<td style="${num}font-weight:700;padding-top:12px;background-color:#f4f4f1;">${g.exclusive}${bump(g.exclusive, gBefore)}</td>`
      + `<td style="${num}padding-top:12px;background-color:#f4f4f1;color:${MUTED};">${g.overlap}</td>`
      + `<td style="${num}padding-top:12px;background-color:#f4f4f1;${g.urgentHigh ? '' : `color:${MUTED};`}">${g.urgentHigh}</td></tr>`;
    const blurb = `<tr><td colspan="4" style="font-size:12px;color:${MUTED};padding:0 4px 4px;background-color:#f4f4f1;">${esc(g.blurb)}</td></tr>`;
    const body = g.rows.map((c) => {
      const uh = c.byPriority.urgent + c.byPriority.high;
      return `<tr><td style="font-size:13px;color:${INK};padding:4px 4px 4px 14px;border-bottom:1px solid #f0f0ec;">${esc(c.label)}</td>`
        + `<td style="${num}font-weight:700;">${c.exclusive}${delta(c.key, c.exclusive)}</td>`
        + `<td style="${num}color:${MUTED};">${c.overlap}</td>`
        + `<td style="${num}${uh ? '' : `color:${MUTED};`}">${uh}</td></tr>`;
    }).join('\n');
    return `${head}\n${blurb}\n${body}`;
  }).join('\n');
  const tb = report.totals.byPriority;
  const openDelta = hasPrev && Number.isFinite(prev.open) && report.open !== prev.open
    ? ` <span style="font-size:11px;color:${MUTED};">(${report.open > prev.open ? '+' : ''}${report.open - prev.open})</span>` : '';
  const stuck = report.importantStuck || [];
  return `<div style="margin:0 0 18px;">
${title}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
<tr>${th('', 'left')}${th('Only here', 'right')}${th('All with this', 'right')}${th('Urgent+High', 'right')}</tr>
${rows}
<tr><td style="font-size:13px;font-weight:700;color:${INK};padding:8px 4px 6px;">Total open</td><td style="${num}font-weight:700;border-bottom:0;padding-top:8px;">${report.totals.exclusive}${openDelta}</td><td style="${num}border-bottom:0;"></td><td style="${num}font-weight:700;border-bottom:0;padding-top:8px;">${tb.urgent + tb.high}</td></tr>
</table>
<p style="font-size:12px;color:${MUTED};margin:6px 0 0;">Each card counts once, in the first row that fits${hasPrev ? '; numbers in brackets are the change since the last morning email' : ''}. "All with this" counts every card that fits the row. The questions at the top of this email also include ones from your Mac tabs, so that number can differ.${stuck.length ? ` ${stuck.length} Urgent or High ${stuck.length === 1 ? 'card has' : 'cards have'} nobody on ${stuck.length === 1 ? 'it' : 'them'}.` : ''}</p>
</div>`;
}

module.exports = {
  DAILY_FLOW_QUERY, localDay, dayKeys, bucketDailyFlow, fetchDailyFlow, summarizeAwaitingCheck, fetchAwaitingCheck, AWAITING_CHECK_QUERY, OVERDUE_CHECK_LIMIT, boardVerdict, tilesFor, PLACES, cardPlaces, renderCardPlacesHtml, renderIdleHtml, renderBoardSummaryHtml, renderBoardCategoriesHtml,
};
