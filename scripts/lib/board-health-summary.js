'use strict';
/**
 * board-health-summary.js — ONE plain-English read of the board (BRO-8964).
 *
 * The owner (2026-12-08): the card reporting made the board look handled while the open count barely
 * moved. Every surface that reports on cards (morning digest, board-report --markdown, the ops status
 * snapshot) now prints the numbers and sentences this module returns, so they cannot disagree.
 *
 * summarizeBoardHealth is PURE: it takes the categorized board (board-categories.js categorizeBoard),
 * the 14-day flow (fetchFlowWindow), the targets (board-numbers.js BOARD_TARGETS), the nightly ledger
 * rows (board-targets.js readLedger, for "vs yesterday / vs a week ago") and the top filers. It never
 * reads Linear itself. gatherBoardHealth is the shared fetch for the surfaces that do not already
 * hold a categorized board.
 *
 * Wording rules (pinned by tests/unit/board-health-summary.test.mjs):
 *  - Flat flow (cards opened about as fast as closed) reads "not shrinking", and no sentence uses the
 *    word fixed/fix/solved/handled, ever: a card shipped and waiting for its check date is "shipped",
 *    not "fixed", until the check passes.
 *  - Piles no automatic job acts on (a category whose `handlers` is empty) are named with counts.
 *  - Every group count comes from categorizeBoard's exclusive counts, so groups add up to the open total.
 */

const DAY_MS = 86_400_000;
const FLOW_DAYS = 14;
// Net change per day inside this band reads as "not shrinking" (or "not growing").
const FLAT_PER_DAY = 2;

// Every CATEGORIES key sits in exactly one group (a test pins it), so the groups add up to the open count.
const HEALTH_GROUPS = [
  { key: 'proving', title: 'Waiting for their check date', keys: ['dated-future', 'dated-past'] },
  { key: 'working', title: 'Being worked or queued', keys: ['being-worked', 'ready', 'cooling-off', 'scheduled', 'codex-bounced'] },
  { key: 'owner', title: 'Waiting on you', keys: ['waiting-owner'] },
  { key: 'blocked', title: 'Blocked (needs an account, money, or the Mac Studio)', keys: ['parked-real-block', 'mac-lane'] },
  { key: 'parked', title: 'Parked', keys: ['parked-automatic', 'parked-owner-wording', 'parked-no-reason', 'parked-prose-wait', 'parked-other', 'paused'] },
  { key: 'stalled', title: 'Stalled, nobody on it', keys: ['started-idle', 'dated-past-failed', 'owner-question-unclear', 'owner-gated-no-question', 'needs-safe-check', 'other'] },
];

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** '2026-12-26' -> 'Dec 26' (no time zone maths: the date is already a calendar date). */
function shortDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  return m ? `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}` : String(iso || '');
}

function median(nums) {
  const a = nums.filter(Number.isFinite).sort((x, y) => x - y);
  if (!a.length) return null;
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : Math.round((a[mid - 1] + a[mid]) / 2);
}

function ageDays(card, nowMs) {
  const t = Date.parse(card && card.createdAt);
  return Number.isFinite(t) ? Math.max(0, Math.floor((nowMs - t) / DAY_MS)) : null;
}

/** 'workflow:data-health-check' -> 'data health check'. Owner-facing, so no prefixes or dashes. */
function plainSource(source) {
  return String(source || 'unknown').replace(/^workflow:/i, '').replace(/^session.*$/i, 'work sessions').replace(/[-_:]+/g, ' ').trim() || 'unknown';
}

/**
 * The open count `days` ago from the nightly ledger: the row closest to now - days, within `slackH` hours.
 * null when there is no such row (then the surface says nothing about that comparison, never a guess).
 */
function openAgo(ledgerRows, { now = new Date(), days, slackH = 14 } = {}) {
  const target = now.getTime() - days * DAY_MS;
  let best = null;
  for (const r of ledgerRows || []) {
    if (!r || r.kind !== 'nightly' || !r.values || !Number.isFinite(r.values.open)) continue;
    const t = Date.parse(r.ts);
    if (!Number.isFinite(t) || t > now.getTime() - 6 * 3_600_000) continue; // tonight's own row is not "before"
    const gap = Math.abs(t - target);
    if (gap <= slackH * 3_600_000 && (!best || gap < best.gap)) best = { gap, open: r.values.open };
  }
  return best ? best.open : null;
}

const signed = (n) => (n > 0 ? `up ${n}` : n < 0 ? `down ${-n}` : 'unchanged');

/**
 * PURE. -> { open, headline, vsYesterday, vsWeek, flow, trend, targets, groups, noHandler, aging, filers, sentences, partial }
 * `sentences` is the ordered plain-English list every surface prints; the other fields are for tests and tables.
 */
function summarizeBoardHealth({ report, flow = null, targets = [], ledger = [], filers = null, filersTruncated = false, now = new Date() } = {}) {
  if (!report || !Array.isArray(report.categories) || !Array.isArray(report.cards)) throw new Error('board health needs a categorized board');
  const nowMs = now.getTime();
  const open = report.open;
  const exclusive = new Map(report.categories.map((c) => [c.key, c.exclusive]));

  // Groups: counts straight from categorizeBoard; anything not placed is "Other" so the total always adds up.
  const placed = new Set(HEALTH_GROUPS.flatMap((g) => g.keys));
  const groups = HEALTH_GROUPS.map((g) => ({ key: g.key, title: g.title, count: g.keys.reduce((a, k) => a + (exclusive.get(k) || 0), 0) }));
  const unplaced = [...exclusive].filter(([k]) => !placed.has(k)).reduce((a, [, n]) => a + n, 0);
  if (unplaced) groups.push({ key: 'unsorted', title: 'Other', count: unplaced });

  // Shipped and waiting: how many check dates fall in the next 7 days (or already passed and still waiting).
  const provingCards = report.cards.filter((c) => c.category === 'dated-future' || c.category === 'dated-past');
  // Check stamps are UTC calendar dates, not instants: today remains due all day.
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const weekEnd = today + 7 * DAY_MS;
  const dueThisWeek = provingCards.filter((c) => Number.isFinite(c.dueMs) && c.dueMs >= today && c.dueMs < weekEnd).length;
  const datePassed = provingCards.filter((c) => Number.isFinite(c.dueMs) && c.dueMs < today).length;

  // Piles no automatic job acts on, by name, from the registry itself: no handler that runs in
  // 'apply' mode (BRO-8966: a report-only sweep, like the Mac-lane one, names cards but moves none).
  const { HANDLERS } = require('./board-handlers.js');
  const acts = (id) => !!(HANDLERS[id] && HANDLERS[id].mode === 'apply');
  const noHandler = report.categories
    .filter((c) => c.exclusive > 0 && Array.isArray(c.handlers) && !c.handlers.some(acts))
    .map((c) => ({ key: c.key, label: c.label, count: c.exclusive, medianAgeDays: median(report.cards.filter((x) => x.category === c.key).map((x) => ageDays(x, nowMs))) }));

  // Aging.
  const ages = report.cards.map((c) => ageDays(c, nowMs));
  const older30 = ages.filter((a) => a !== null && a > 30).length;
  const older60 = ages.filter((a) => a !== null && a > 60).length;
  const readyMedian = median(report.cards.filter((c) => c.category === 'ready').map((c) => ageDays(c, nowMs)));
  const aging = { older30, older60, readyMedianDays: readyMedian, ready: exclusive.get('ready') || 0 };

  // Change in the open count.
  const y = openAgo(ledger, { now, days: 1 });
  const w = openAgo(ledger, { now, days: 7, slackH: 30 });
  const vsYesterday = y === null ? null : open - y;
  const vsWeek = w === null ? null : open - w;

  // Flow over 14 days and what it says about the pile.
  let trend = null;
  let flowOut = null;
  if (flow && Number.isFinite(flow.created) && Number.isFinite(flow.done) && Number.isFinite(flow.canceled)) {
    const closed = flow.done + flow.canceled;
    const perDay = (flow.created - closed) / FLOW_DAYS;
    flowOut = { days: FLOW_DAYS, opened: flow.created, closed, done: flow.done, canceled: flow.canceled, netPerDay: Math.round(perDay * 10) / 10, truncated: !!flow.truncated };
    // A truncated read holds only the first pages of each count, so it cannot support a direction.
    trend = flow.truncated ? null : perDay <= -FLAT_PER_DAY ? 'shrinking' : perDay >= FLAT_PER_DAY ? 'growing' : 'flat';
  }

  // Targets: the open-count rows only (the goals the owner set on 2026-12-05).
  const targetRows = (targets || []).filter((t) => (t.metric || t.key) === 'open' && t.op === '<=').map((t) => {
    const daysLeft = Math.ceil((Date.parse(`${t.by}T00:00:00Z`) - nowMs) / DAY_MS);
    const toGo = open - t.limit;
    const needPerDay = toGo > 0 && daysLeft > 0 ? Math.round((toGo / daysLeft) * 10) / 10 : 0;
    return { limit: t.limit, by: t.by, daysLeft, toGo: Math.max(0, toGo), needPerDay, met: toGo <= 0 };
  }).sort((a, b) => a.by.localeCompare(b.by));

  const topFilers = Array.isArray(filers) && !filersTruncated ? filers.filter((f) => f && f.count > 0).slice(0, 3).map((f) => ({ source: plainSource(f.source), count: f.count })) : null;

  // ---- sentences
  const s = [];
  const changes = [vsYesterday === null ? null : `${signed(vsYesterday)} since yesterday`, vsWeek === null ? null : `${signed(vsWeek)} from a week ago`].filter(Boolean);
  const headline = `${plural(open, 'card')} ${open === 1 ? 'is' : 'are'} open now${changes.length ? `, ${changes.join(' and ')}` : ''}.`;
  s.push(headline);

  let cancelShrink = false;
  if (flowOut) {
    const mins = flowOut.truncated ? ' (at least these numbers)' : '';
    const cancelNote = flowOut.canceled ? `, ${flowOut.canceled} of them canceled rather than done` : '';
    const per = Math.abs(flowOut.netPerDay);
    const flowLine = `In the last ${FLOW_DAYS} days ${flowOut.opened} cards were opened and ${flowOut.closed} were closed${cancelNote}${mins}.`;
    if (trend === null) s.push(`${flowLine} Linear did not return every card, so this report makes no claim about whether the pile is shrinking.`);
    else if (trend === 'flat') s.push(`${flowLine} The pile is not shrinking: cards come in about as fast as they leave.`);
    else if (trend === 'growing') s.push(`${flowLine} The pile is growing by about ${per} a day.`);
    else s.push(`${flowLine} The pile is shrinking by about ${per} a day.`);
    // Cancellations shrink the pile without finishing anything (a cleanup sweep). Say so when finished work alone
    // only keeps pace with new cards, so a shrinking pile is never read as work completed.
    const doneNet = (flowOut.opened - flowOut.done) / FLOW_DAYS;
    if (flowOut.canceled && flowOut.canceled * 5 >= flowOut.closed && trend === 'shrinking' && doneNet > -FLAT_PER_DAY) {
      cancelShrink = true;
      s.push(`Counting only cards actually finished, ${flowOut.done} were done against ${flowOut.opened} opened, so the shrinking comes from canceling cards, not from finishing them.`);
    }
  } else {
    s.push('Opened-versus-closed numbers were not available this morning, so this report makes no claim about whether the pile is shrinking.');
  }

  for (const t of targetRows) {
    if (t.met) { s.push(`Goal of ${t.limit} or fewer open by ${shortDate(t.by)}: met.`); continue; }
    const pace = flowOut && trend !== null && Number.isFinite(flowOut.netPerDay)
      ? ` At the last ${FLOW_DAYS} days' pace the pile ${flowOut.netPerDay === 0 ? 'does not move' : flowOut.netPerDay < 0 ? `moves down ${Math.abs(flowOut.netPerDay)} a day` : `moves up ${flowOut.netPerDay} a day`}.` : '';
    if (t.daysLeft <= 0) s.push(`Goal of ${t.limit} or fewer open by ${shortDate(t.by)}: deadline passed with ${t.toGo} still over the limit.`);
    else s.push(`Goal of ${t.limit} or fewer open by ${shortDate(t.by)}: ${t.toGo} to go in ${plural(t.daysLeft, 'day')}, which needs the pile to fall about ${t.needPerDay} a day.${pace}`);
  }

  const g = new Map(groups.map((x) => [x.key, x.count]));
  s.push(`Where the open cards are: ${g.get('proving') || 0} waiting for their check date (${dueThisWeek} come due this week${datePassed ? `, ${datePassed} already past their date` : ''}), ${g.get('working') || 0} being worked or queued, ${g.get('owner') || 0} waiting on you, ${g.get('blocked') || 0} blocked on an account, money or the Mac Studio, ${g.get('parked') || 0} parked, ${g.get('stalled') || 0} stalled with nobody on them${g.get('unsorted') ? `, ${g.get('unsorted')} other` : ''}.`);

  if (noHandler.length) {
    s.push(`Nothing acts on these piles automatically: ${noHandler.map((p) => `${p.label} (${p.count}${p.medianAgeDays !== null ? `, typically ${p.medianAgeDays} days old` : ''})`).join('; ')}.`);
  }

  s.push(`Age: ${plural(older30, 'open card')} ${older30 === 1 ? 'is' : 'are'} older than 30 days and ${older60} older than 60.${aging.ready && aging.readyMedianDays !== null ? ` The ready queue (${aging.ready}) has cards typically ${aging.readyMedianDays} days old.` : ''}`);

  if (topFilers && topFilers.length) s.push(`Most new cards in the last ${FLOW_DAYS} days came from: ${topFilers.map((f) => `${f.source} (${f.count})`).join(', ')}.`);

  return { open, headline, vsYesterday, vsWeek, flow: flowOut, trend, cancelShrink, targets: targetRows, groups, dueThisWeek, datePassed, noHandler, aging, filers: topFilers, sentences: s, partial: !flowOut };
}

// ---- renderers (one wording, three skins)

/** Markdown for board-report: the sentences plus the group table. Card ids are allowed here, none are used. */
function renderMarkdown(h) {
  return [
    '**Board health**',
    '',
    ...h.sentences.map((x) => `- ${x}`),
    '',
    '| Group | Cards |',
    '|---|---:|',
    ...h.groups.map((x) => `| ${x.title} | ${x.count} |`),
  ].join('\n');
}

/** Email-safe block: inline styles, no ids or paths. */
function renderOwnerHtml(h, esc = (s) => String(s), { omitPlaces = false } = {}) {
  const INK = '#1a1a19';
  const MUTED = '#6b6b66';
  const tone = h.trend === 'shrinking' && !h.cancelShrink ? '#e8f6e8' : h.trend === 'growing' ? '#fdf3dc' : h.trend === 'flat' ? '#fdf3dc' : '#f4f4f1';
  // BRO-9895: omitPlaces is for the email body, where the board-summary.js list says the same with a row per place.
  const [first, ...rest] = h.sentences.filter((x) => !(omitPlaces && x.startsWith('Where the open cards are:')));
  const items = rest.map((x) => `<li style="margin:0 0 6px;">${esc(x)}</li>`).join('');
  return `<div style="margin:0 0 18px;">
<p style="font-size:15px;font-weight:700;color:${INK};margin:0 0 8px;">The cards, honestly</p>
<div style="background-color:${tone};border-radius:8px;padding:10px 12px;font-size:14px;font-weight:700;color:${INK};">${esc(first)}</div>
<ul style="font-size:13px;color:${INK};margin:10px 0 0;padding-left:18px;line-height:1.45;">${items}</ul>
<p style="font-size:11px;color:${MUTED};margin:6px 0 0;">Test alarms, routine logs and sessions' own tracking cards are left out of the opened and finished counts. Cancellations of those cards are still counted as closed.</p>
</div>`;
}

/** One-line digest of the same numbers for the ops status snapshot (no sentences needed there). */
function toSnapshotFields(h) {
  return {
    healthHeadline: h.headline,
    healthTrend: h.trend,
    healthSentences: h.sentences,
    flow14d: h.flow ? { opened: h.flow.opened, closed: h.flow.closed, netPerDay: h.flow.netPerDay } : null,
    noHandler: h.noHandler.map((p) => ({ label: p.label, count: p.count })),
    older30: h.aging.older30,
    older60: h.aging.older60,
  };
}

/**
 * The shared fetch for surfaces that hold no categorized board yet. Every read is fail-soft except the board
 * itself (a partial board is refused upstream). `report` may be passed to reuse one the caller already has.
 */
async function gatherBoardHealth(opts = {}) {
  if (process.env.BOARD_HEALTH_DISABLED === '1') throw new Error('board health summary disabled (BOARD_HEALTH_DISABLED=1)');
  // One overall bound so an optional block can never hold up the digest, the report or the snapshot.
  let timer;
  const limit = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('board health timed out after 90s')), 90_000); });
  try { return await Promise.race([gatherBoardHealthInner(opts), limit]); } finally { clearTimeout(timer); }
}

async function gatherBoardHealthInner({ graphql, now = new Date(), report = null, flow = undefined, filers = undefined } = {}) {
  const bc = require('./board-categories.js');
  const bn = require('./board-numbers.js');
  const bt = require('./board-targets.js');
  let rep = report;
  if (!rep) {
    const issues = await bc.fetchOpenBoard({ graphql });
    rep = bc.categorizeBoard(issues, { now, secret: process.env.APPROVAL_HMAC_SECRET || null, lastRecheckStatusById: bc.readRecheckLedgerStatuses() });
  }
  const [flow14, topRes] = await Promise.all([
    flow !== undefined ? flow : bc.fetchFlowWindow({ graphql, now, windowDays: FLOW_DAYS }).catch(() => null),
    filers !== undefined ? { bySource: filers, truncated: false } : bn.fetchInflowBySource({ graphql, now, windowDays: FLOW_DAYS }).catch(() => null),
  ]);
  const top = topRes ? topRes.bySource : null;
  const topTruncated = !!(topRes && topRes.truncated);
  let ledger = [];
  try { ledger = bt.readLedger(); } catch { /* no ledger on this machine: no comparison sentences */ }
  return summarizeBoardHealth({ report: rep, flow: flow14, targets: bn.BOARD_TARGETS, ledger, filers: top, filersTruncated: topTruncated, now });
}

module.exports = {
  FLOW_DAYS, FLAT_PER_DAY, HEALTH_GROUPS, shortDate, median, plainSource, openAgo,
  summarizeBoardHealth, renderMarkdown, renderOwnerHtml, toSnapshotFields, gatherBoardHealth,
};
