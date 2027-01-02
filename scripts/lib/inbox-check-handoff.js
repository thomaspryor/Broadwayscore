'use strict';
/**
 * inbox-check-handoff.js (BRO-9530): the daily inbox check lives inside the morning digest.
 *
 * Tom (Dec 17 2026): the inbox check came as its own email under the sender name "BWSC Growth"
 * and read vaguely ("several shows", "11 check-ins"). He asked for it to be part of his morning
 * digest. So inbox-review.js no longer emails him: it writes what it found to one private Linear
 * document, and send-morning-digest.js reads that document and renders a short "Inbox check"
 * section. Linear, not the repo: the lines can name readers who wrote in, and this repo is public.
 *
 * Node built-ins only (the morning digest workflow skips npm ci; pinned by
 * tests/unit/morning-digest-action.test.mjs).
 */

const DOC_TITLE = 'Inbox check: latest (written by inbox-review, read by the morning digest)';
const FENCE = /```json\n([\s\S]*?)\n```/;
const VERSION = 1;
const LINEAR_ISSUE_URL = 'https://linear.app/broadway-scorecard/issue/';
// The section is wrapped in these so inbox-review.js can cut it out of the digest it reads next
// day: otherwise the reviewer would re-report its own findings as new problems in the digest.
const START = '<!--inbox-check:start-->';
const END = '<!--inbox-check:end-->';
const OWN_SECTION = /<!--inbox-check:start-->[\s\S]*?<!--inbox-check:end-->/g;

/** The digest HTML without this section (for the reviewer's own reading). PURE. */
function stripOwnSection(html) {
  return String(html || '').replace(OWN_SECTION, '');
}

// What is being done about each problem, in Tom's words. Keys are inbox-review.js statuses.
const DOING = {
  filed: 'Filed today; waiting for a worker to pick it up.',
  'came-back': 'This came back after an earlier fix, so a new card was filed today; waiting for a worker.',
  // BRO-9642: an open card can be Paused or unclaimed, so say only what is known.
  handled: 'A card for this is already open.',
  open: 'A card for this is already open.',
  cooling: 'A fix finished in the last few days; checking that it holds before starting another.',
  held: 'Queued: the fix starts when one of the inbox fixes already running finishes (6 run at once).',
  unchecked: "Couldn't reach the card board, so the fix starts on the next run.",
  failed: "The fix card couldn't be filed; the next run tries again.",
  'gave-up': 'Fixed and came back more than twice, so it needs a different approach; flagged for a closer look.',
};

// A finding never hands Tom a job (Dec 15: nothing waits on him; Dec 18 a line said "Tom needs to
// decide which number is correct" under "nothing for you to do"). Such sentences are dropped. PURE.
const OWNER_ASK = /\b(?:Tom|you|the owner)\s+(?:needs?|should|must|has|have)\s+to\b|\b(?:Tom|you)\s+(?:should|must)\b/i;
const dropOwnerAsks = (s) => {
  const parts = String(s || '').match(/[^.!?]+[.!?]*\s*/g) || [];
  const kept = parts.filter((x) => !OWNER_ASK.test(x));
  return (kept.length ? kept : parts).join('').trim();
};
const clean = (s, max = 400) => dropOwnerAsks(s).replace(/\bBRO-\d+\b/g, '').replace(/\s*[—–]\s*/g, ', ').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * The data the digest renders, from one inbox-review run. problems: inbox-review.js's found
 * problems (plain, title, issue, quote, status, filed, handledBy); fixed: plain titles closed in
 * the last day; waiting: [{url, from, subject, age}]; drafts: [{url, to}]. PURE.
 */
function buildHandoff({ problems = [], fixed = [], waiting = [], drafts = [], checked = {}, unjudged = 0, capped = [], inboxChecked = true, now = new Date() } = {}) {
  const status = (p) => (p.handledBy && !p.filed ? 'handled' : (p.status || (p.filed ? 'filed' : 'held')));
  return {
    v: VERSION,
    at: now.toISOString(),
    checked: { reports: Number(checked.reports) || 0 },
    problems: problems.map((p) => ({
      text: clean(p.plain || p.title || p.issue),
      evidence: clean(p.quote, 160),
      status: status(p),
      card: p.filed || p.handledBy || null,
    })).filter((p) => p.text),
    fixed: fixed.map((t) => clean(t, 200)).filter(Boolean),
    waiting: waiting.map((w) => ({ url: w.url, from: clean(w.from, 80), subject: clean(w.subject, 140), age: clean(w.age, 20) })),
    drafts: drafts.map((d) => ({ url: d.url, to: clean(d.to, 80) })),
    unjudged: Number(unjudged) || 0,
    capped: (capped || []).length > 0,
    inboxChecked: inboxChecked !== false,
  };
}

/** The Linear document body: a one-line note for humans plus the JSON. PURE. */
function toDocContent(data) {
  return [
    'Written by scripts/inbox-review.js after each run; the morning digest reads it (BRO-9530). Do not edit by hand.',
    '',
    '```json',
    JSON.stringify(data, null, 1),
    '```',
  ].join('\n');
}

/** Parse the document body back, or null when it holds no readable handoff. PURE. */
function fromDocContent(content) {
  const m = FENCE.exec(String(content || ''));
  if (!m) return null;
  try {
    return validHandoff(JSON.parse(m[1]));
  } catch { return null; }
}

/** The handoff if every field the renderer reads has the right shape, else null. PURE. */
function validHandoff(o) {
  if (!o || o.v !== VERSION || typeof o.at !== 'string' || !Number.isFinite(Date.parse(o.at))) return null;
  if (!o.checked || typeof o.checked !== 'object') return null;
  if (!['problems', 'fixed', 'waiting', 'drafts'].every((k) => Array.isArray(o[k]))) return null;
  if (o.problems.some((p) => !p || typeof p.text !== 'string')) return null;
  if (o.earlier != null && !validHandoff({ ...o.earlier, v: VERSION })) return null;
  return o;
}

/**
 * Keep the previous run's findings when no morning digest went out after it (it ran after the
 * digest, or the digest failed): otherwise the next run would overwrite them before Tom saw them.
 * digestSentAt: when the newest morning digest was sent (ms), or null if none was seen. PURE.
 */
const CARRY_HOURS = 36;
function carryUnshown(next, prev, digestSentAt) {
  if (!prev || !validHandoff(prev)) return next;
  const prevAt = Date.parse(prev.at);
  if (digestSentAt && digestSentAt > prevAt) return next;
  // No digest seen in the read window: only a recent run counts as unshown, never an old one.
  if (Date.parse(next.at) - prevAt > CARRY_HOURS * 3600e3) return next;
  const { earlier, ...shown } = prev; // one level only, never a chain
  return { ...next, earlier: { ...shown, waiting: [], drafts: [] } };
}

/** Gmail thread id in a waiting row's link, or null. PURE. */
const threadIdOf = (url) => (/#inbox\/([\w-]+)$/.exec(String(url || '')) || [])[1] || null;

/** Today's saved run with its drafts read again and answered emails dropped; `at` and the findings stay. PURE. */
function refreshWaiting(last, { drafts, settled }) {
  return { ...last, waiting: last.waiting.filter((w) => !settled.has(threadIdOf(w.url))), drafts: drafts.map((d) => ({ url: d.url, to: clean(d.to, 80) })) };
}

/**
 * A line that counts things without naming them ("Several shows have no reviews", "11 check-ins
 * are overdue") tells Tom nothing he can check, so the digest adds what the report itself says.
 * Names in quotes or capitalised names after the first word count as specific. PURE.
 */
function isVague(text) {
  const t = String(text || '');
  if (!/\b(several|some|many|a few|various|multiple|a number of|\d+|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|dozens of)\s+(?:[a-z-]+\s+){0,2}(shows?|items?|cards?|jobs?|reviews?|emails?|check-?ins?|things|tasks?|pages?|openings?)\b/i.test(t)) return false;
  if (/["“][^"”]{2,}["”]/.test(t)) return false;
  const names = (t.replace(/(^|[.!?]\s+)\W*\w+/g, ' ').match(/\b[A-Z][\w’'/-]+/g) || [])
    .filter((w) => !/^(I|The|A|An|It|This|These|West|End|Off|Broadway|London|New|York|Dec|December|Jan|January)$/.test(w));
  return names.length === 0;
}

async function findDoc(graphql) {
  const d = await graphql(
    'query($title: String!) { documents(first: 5, filter: { title: { eq: $title } }) { nodes { id content updatedAt } } }',
    { title: DOC_TITLE },
  );
  const nodes = (d && d.documents && d.documents.nodes) || [];
  // Two docs with this title (a hand copy, a race on first create): use the newest rather than
  // failing every day, which would send the email fallback and rerun the panel each cron.
  return nodes.slice().sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0] || null;
}

/** Save one run's findings (creates the document on first use). */
async function writeHandoff(data, { graphql, getTeam }) {
  const content = toDocContent(data);
  const doc = await findDoc(graphql);
  if (doc) {
    const r = await graphql('mutation($id: String!, $input: DocumentUpdateInput!) { documentUpdate(id: $id, input: $input) { success } }', { id: doc.id, input: { content } });
    if (!r || !r.documentUpdate || !r.documentUpdate.success) throw new Error('documentUpdate failed');
    return;
  }
  const team = await getTeam();
  const r = await graphql('mutation($input: DocumentCreateInput!) { documentCreate(input: $input) { success } }', { input: { title: DOC_TITLE, teamId: team.id, content } });
  if (!r || !r.documentCreate || !r.documentCreate.success) throw new Error('documentCreate failed');
}

/** The latest findings, or null when there are none yet. Throws when Linear can't be read. */
async function readHandoff({ graphql }) {
  const doc = await findDoc(graphql);
  return doc ? fromDocContent(doc.content) : null;
}

/**
 * The digest's "Inbox check" section. data: readHandoff()'s result; undefined = not fetched
 * (renders nothing), null = nothing on record or the read failed (one plain line). PURE.
 */
function renderInboxCheckBlock(data, { esc, now = new Date(), readFailed = false, cardStates } = {}) {
  if (data === undefined) return '';
  return `${START}\n${renderInner(data, { esc, now, readFailed, cardStates })}\n${END}`;
}

const etDay = (d) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const etWhen = (d) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(d);
const STALE_HOURS = 36;

/** True when the last run is recent enough that a scheduled run can skip (one panel a day). PURE. */
/**
 * True when the saved run is from today (ET) and not in the future. A calendar day, not a
 * window of hours: a manual run in the afternoon must not silence the next morning's crons.
 */
function ranToday(data, { now = new Date() } = {}) {
  const t = data && Date.parse(data.at);
  return Boolean(t) && t <= now.getTime() && etDay(new Date(t)) === etDay(now);
}

/**
 * BRO-9530 (Dec 18: no cron fired, the digest said "has not run yet"): wakes now come every few
 * hours from cron-redispatch, so the day's one paid run waits until 2 AM ET (late enough to read the evening's mail, early enough
 * that a 2.5h re-dispatch gap still lands it well before the 07:45 digest).
 */
const EARLIEST_ET_HOUR = 2;
/** Midnight ET today, in ms (for "was the fallback email already sent today?"). PURE. */
function etMidnight(now = new Date()) {
  // Midnight of today's ET date, trying both offsets (EST, EDT) so DST change days are right.
  const day = etDay(now);
  const [m, d, y] = day.split('/').map(Number);
  for (const off of [5, 4]) {
    const t = Date.UTC(y, m - 1, d, off);
    if (etDay(new Date(t)) === day && etDay(new Date(t - 1)) !== day) return t;
  }
  return Date.UTC(y, m - 1, d, 5);
}
function tooEarly(now = new Date()) {
  const h = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(now));
  return h < EARLIEST_ET_HOUR;
}

/** The status line, dated: "today" only when the run was today (ET). PURE. */
function doingText(status, { ranToday, day }) {
  const t = DOING[status] || DOING.held;
  return ranToday ? t : t.replace(/\btoday\b/, `on ${day}`);
}

function statusText(p, { ranToday, day, cardStates } = {}) {
  const state = cardStates?.[p.card];
  if (state === 'started') return 'A worker is fixing it now.';
  if (state === 'completed') return 'Its card has been closed as done.';
  if (state === 'canceled') return 'Its card was closed without a fix.';
  if (state === 'backlog') return 'Its card is paused for now.';
  return doingText(p.status, { ranToday, day });
}

// BRO-9530 (Dec 19 digest): two findings in near-identical words (the same recoupment mismatch
// worded twice) are one problem. Word-set overlap, so reworded duplicates collapse. PURE.
const STOP = new Set('a an and are as at be but by for from has have in into is it its of on or so that the their them there these they this those to was were which while with also both each one two'.split(' '));
// Content words only: no stop words, no sentence-ending dots ("wrong." == "wrong"; "$2.8m" stays whole).
const words = (t) => new Set((String(t || '').toLowerCase().match(/[a-z0-9$]+(?:\.[a-z0-9]+)*/g) || []).filter((w) => !STOP.has(w)));
// Same problem only when both say enough to compare (6+ content words, neither twice the other's
// length) and most of the shorter one's words recur: "Hamilton recoupment is wrong" vs "Wicked
// recoupment is wrong" stays two problems.
function sameProblem(a, b) {
  const A = words(a); const B = words(b);
  const lo = Math.min(A.size, B.size); const hi = Math.max(A.size, B.size);
  if (lo < 6 || hi > 2 * lo) return false;
  let both = 0;
  for (const w of A) if (B.has(w)) both++;
  return both / lo >= 0.6;
}
// BRO-10355 (Dec 30 digest): "PLAYREOPENED" was listed twice, worded two ways. Two findings that cite the same
// line of the report and both quote the same all-capitals label from it are one problem. The same line alone, or the
// show's title in quotes, is not enough: a wrong score and a wrong venue can share a row.
const quoteKey = (p) => String((p && p.evidence) || '').toLowerCase().replace(/\s+/g, ' ').trim();
function sameFinding(a, b) {
  if (sameProblem(a.text, b.text)) return true;
  const q = quoteKey(a);
  if (!q || q !== quoteKey(b)) return false;
  const quoted = (p) => (String(p.text).match(/(?<!\w)['"\u2018\u201c]([^'"\u2018\u2019\u201c\u201d]{6,})['"\u2019\u201d](?!\w)/g) || []).map((s) => s.slice(1, -1)).filter((s) => !/[a-z]/.test(s) && q.includes(s.toLowerCase()));
  const inA = new Set(quoted(a));
  return quoted(b).some((s) => inA.has(s));
}
// Keeps one of each problem, preferring the copy that has a fix card linked.
function dedupeProblems(list) {
  const out = [];
  for (const p of list) {
    const i = out.findIndex((q) => sameFinding(q, p));
    if (i < 0) out.push(p);
    else if (!out[i].card && p.card) out[i] = p;
  }
  return out;
}
// Findings saved before a rule existed (Dec 18 run said "Tom needs to decide") still render clean.
const showText = (p) => dropOwnerAsks(String(p.text || '')).replace(/\s+/g, ' ').trim();

function renderInner(data, { esc, now, readFailed, cardStates }) {
  const H = '<p style="font-size:16px;font-weight:700;margin:18px 0 6px;">Inbox check</p>';
  const P = (t, style = '') => `<p style="font-size:14px;margin:0 0 8px;${style}">${t}</p>`;
  // The section always ends with a "Inbox check ran ..." line: stripOwnText cuts up to it when
  // the comment markers do not survive the trip through Resend and Gmail.
  if (!data) {
    return [H, P(esc(readFailed
      ? "I couldn't load today's inbox check. Fixes it finds still start on their own."
      : 'The inbox check has not run yet. Its findings will show here.'), 'color:#666;'),
    P(esc('Inbox check ran: no record yet.'), 'color:#666;font-size:13px;')].join('\n');
  }
  const at = new Date(data.at);
  const ageH = (now.getTime() - at.getTime()) / 3600e3;
  const ranToday = etDay(at) === etDay(now);
  const day = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'long' }).format(at);
  const footer = P(esc(`Inbox check ran ${etWhen(at)} ET and read ${data.checked.reports} automated reports from the day before.`), 'color:#666;font-size:13px;');
  if (ageH > STALE_HOURS) {
    // Old findings are not shown as current: say when it last ran and stop.
    return [H, P(esc(`The inbox check hasn't run since ${etWhen(at)} ET, so there is nothing new to show. Fixes it started then are still on the board.`), 'color:#666;'), footer].join('\n');
  }
  const out = [H];
  const li = (html) => `<li style="margin:0 0 10px;">${html}</li>`;
  const ul = (items) => `<ul style="font-size:14px;margin:0 0 10px;padding-left:18px;">${items.join('')}</ul>`;
  const needs = [
    ...data.waiting.map((w) => li(`Waiting on your reply: <a href="${esc(w.url)}">${esc(w.from)}: ${esc(w.subject)}</a> (${esc(w.age)} as of the check)`)),
    ...data.drafts.map((d) => li(`Reply draft to read and send: <a href="${esc(d.url)}">to ${esc(d.to)}</a>`)),
  ];
  if (needs.length) out.push(P('<b>Needs you</b>'), ul(needs));
  // Problems an open card already covers are one count line, not a list (Tom, Dec 16: no repeats
  // of things already being handled); new ones are named with what is being done.
  const inHand = data.problems.filter((p) => p.status === 'handled' || p.status === 'open');
  const shown = dedupeProblems(data.problems.filter((p) => !inHand.includes(p)).map((p) => ({ ...p, text: showText(p) })).filter((p) => p.text));
  if (shown.length) {
    out.push(P("<b>New problems your automated reports showed</b> (nothing for you to do)"));
    out.push(ul(shown.map((p) => {
      // Backstop only: the prompts ask for names; when a line still names nothing, show the report's words.
      // Backstop: when a line still names nothing, say so plainly instead of pasting report figures.
      const said = isVague(p.text) ? ' (The report it came from does not name them.)' : '';
      const doing = esc(statusText(p, { ranToday, day, cardStates }));
      const link = p.card ? ` <a href="${esc(LINEAR_ISSUE_URL + p.card)}" style="color:#1d4ed8;">Details</a>` : '';
      return li(`${esc(p.text)}${esc(said)}<br><span style="color:#444;">${doing}</span>${link}`);
    })));
  } else if (!needs.length) {
    out.push(P(esc('Your automated reports showed nothing new that needs fixing.')));
  }
  if (inHand.length) out.push(P(esc(`${inHand.length} ${shown.length ? 'other ' : ''}problem${inHand.length === 1 ? '' : 's'} in those reports already had a card open.`), 'color:#444;'));
  if (data.fixed.length) out.push(P('<b>Fixed since the check before</b>'), ul(data.fixed.map((t) => li(esc(t)))));
  const gaps = [];
  if (data.unjudged) gaps.push(`${data.unjudged} report${data.unjudged === 1 ? '' : 's'} couldn't be read, so ${data.unjudged === 1 ? 'it was' : 'they were'} not checked.`);
  if (!data.inboxChecked) gaps.push("Gmail didn't let me check your inbox for unanswered mail.");
  if (data.capped) gaps.push('There were more reports than one run reads, so the oldest were not checked.');
  if (gaps.length) out.push(P(esc(gaps.join(' ')), 'color:#666;'));
  if (data.earlier && now.getTime() - Date.parse(data.earlier.at) <= 2 * STALE_HOURS * 3600e3) {
    // A run the previous digest never showed (it ran after that digest went out).
    const e = data.earlier;
    const eDay = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'long' }).format(new Date(e.at));
    const rows = dedupeProblems(e.problems.filter((p) => p.status !== 'handled' && p.status !== 'open').map((p) => ({ ...p, text: showText(p) })).filter((p) => p.text))
      .filter((p) => ![...shown, ...inHand].some((q) => sameFinding({ ...q, text: showText(q) }, p)));
    if (rows.length || e.fixed.length) {
      out.push(P(`<b>From the check on ${esc(etWhen(new Date(e.at)))} ET</b>, which no digest had shown yet`));
      out.push(ul([...rows.map((p) => li(`${esc(p.text)}<br><span style="color:#444;">${esc(statusText(p, { ranToday: false, day: eDay, cardStates }))}</span>${p.card ? ` <a href="${esc(LINEAR_ISSUE_URL + p.card)}" style="color:#1d4ed8;">Details</a>` : ''}`)),
        ...e.fixed.map((t) => li(`Fixed: ${esc(t)}`))]));
    }
  }
  out.push(footer);
  return out.join('\n');
}

/**
 * Plain-text twin of stripOwnSection, for a digest whose comment markers were lost: cut from the
 * "Inbox check" heading line through its "Inbox check ran" footer line. PURE.
 */
function stripOwnText(text) {
  // Only a closed section (heading through its own footer) within 60 lines; anything else is
  // real report text and stays.
  return String(text || '').replace(/(^|\n)Inbox check\n((?:[^\n]*\n){0,60}?)Inbox check ran[: ][^\n]*/g, '$1');
}

module.exports = { threadIdOf, refreshWaiting, sameProblem, dedupeProblems, dropOwnerAsks, validHandoff, carryUnshown, DOC_TITLE, START, END, stripOwnSection, stripOwnText, ranToday, tooEarly, etMidnight, doingText, statusText, DOING, buildHandoff, toDocContent, fromDocContent, isVague, writeHandoff, readHandoff, renderInboxCheckBlock };
