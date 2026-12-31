'use strict';
/**
 * parked-work-judge.js (BRO-10187): is a ticket right to wait, or is it unsolved with a date on it?
 *
 * Owner, 2026-12-29: the system "is also pretty bad if it defaults to just waiting multiple weeks for resolutions
 * on things like this". That day 163 tickets waited on a RECHECK-AFTER date. 127 were live fixes proving they hold
 * (the 21-day quiet rule: right to wait). About 15 named work somebody could have done that day: "this session may
 * not run paid lookups", "no code change made", "a third party is down" (BRO-10135: a Reddit archive outage dated 11
 * days out while a service already paid for could read the same posts).
 *
 * Runs once a day inside handle-dead-end-cards.js, the job that gives stuck cards a next step. Two models read the
 * newest report, plus one fact the report cannot know: whether the health check still listed the problem after it.
 * When both say the wait fixes nothing, the card goes back to Todo through recheck-handoff.js handoffCard.
 *
 *   WORK-LEFT       back to a worker with the next step.
 *   OUTSIDE         an outside service is the reason. No other source tried: back to a worker to read the service's
 *                   own notice and try one. Tried: it may wait, but only 3 days, then 7 (a new RECHECK-AFTER).
 *   PROVING, DATED  untouched.
 *
 * Before the models are asked (BRO-10359): a wait whose only reason is that days must pass (quiet-wait.js) goes back to a
 * worker with "replay every past case today and close". No model is needed to read "needs 21 quiet days".
 *
 * FAILS OPEN: a missing key, an outage, a split vote or a bad reply leaves the card waiting. MAX_MOVES per card in
 * WINDOW_DAYS covers every move, so no card bounces for ever. PARKED_WORK_JUDGE_DISABLED=1 turns it off.
 *
 *   node scripts/lib/parked-work-judge.js --measure     classify every dated card, change nothing
 */
const DAY_MS = 86400000;
const FRESH_MS = 2 * DAY_MS;
const STILL_LISTED_MS = 36 * 3600000; // same gap that separates two appearances of a health row (health-row-history.js)
const OUTSIDE_WAIT_DAYS = [3, 7];
const WINDOW_DAYS = 14;
const MAX_MOVES = 2;
const MAX_PER_RUN = 10;
const MAX_USD = 2; // a run costs about $0.10; past this both models refuse and every card stays as it is
const BY = 'the parked-work check (BRO-10187)';
const SHORT_WAIT_MARKER = 'PARKED-WORK: shorter wait';

const RUBRIC = `A worker on a software project just wrote the report below and is about to PARK the ticket until a date. Decide whether waiting is right. Judge only from the text.

Answer one label:
PROVING = a change that should stop the problem is live and the ticket only waits to see that the problem stays gone, or for the first scheduled run or real event to prove it. Still PROVING when the report also lists small leftover cases, edge cases it chose not to cover, "cousins not changed", a REMAINING: line, a cross-check note, or follow-up tickets it filed: the main fix is live. Still PROVING when an older case, dated before the fix, is mentioned.
DATED = nothing to fix now: it needs a real calendar event, an experiment to finish, data that does not exist yet, another ticket that is already open, or a yes, account or login only the owner has.
OUTSIDE = the problem is still there because an outside service, website, archive or supplier is down, blocks us or has not answered, and that is the reason given for waiting.
WORK-LEFT = the problem is still there and there is work a worker could do today: the cause was not found, nothing that would stop it landed, the feature is not built, the next batch is ready to run, or THIS worker could not do it (no paid lookups allowed, no Mac, files missing here) so it was simply dated. A date fixes none of these.

If a FACT line follows the report, it is newer than the report and true. "Still listed after the report" means the problem was not stopped: not PROVING, unless the report says the check counts a window of days that has not passed yet.
If the report says the check fails today AND no change that would make it pass is live, it is not PROVING.
"routesTried": true only if the text names at least one OTHER source, route or supplier that was actually tried for the same data and what happened.
"next": the concrete next step someone could take today, under 30 words, or "".

Reply with ONE line of JSON and nothing else: {"label":"PROVING|DATED|OUTSIDE|WORK-LEFT","routesTried":true|false,"confidence":0.0-1.0,"reason":"one plain sentence","next":"..."}`;

const LABELS = ['PROVING', 'DATED', 'OUTSIDE', 'WORK-LEFT'];
const at = (c) => Date.parse(c && c.createdAt);
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const { unescapeMd, NO_PROGRESS_LINE_RE } = require('./dead-end-card-handler.js');
const HANDOFF_STATE_NAMES = ['Paused', 'Backlog']; // where recheck-handoff.js may take a card from

/** PURE. One model reply as a verdict, or null. */
function parseReply(reply) {
  const m = /\{[\s\S]*\}/.exec(String(reply || ''));
  if (!m) return null;
  let j;
  try { j = JSON.parse(m[0]); } catch { return null; }
  const label = String(j.label || '').trim().toUpperCase();
  if (!LABELS.includes(label)) return null;
  const line = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  return { label, routesTried: j.routesTried === true, reason: line(j.reason), next: line(j.next) };
}

/**
 * PURE. Two verdicts -> what to do. Both models must say the wait is wrong, or one of them plus the health check
 * (`listed`: the problem was still on the list well after the report). BRO-9988 split the models that way.
 * @returns {{action:'wait'|'work'|'find-route'|'short-wait', why:string, next:string}}
 */
function decide(a, b, { listed = false } = {}) {
  const stay = (why) => ({ action: 'wait', why, next: '' });
  if (!a || !b) return stay('no verdict');
  const left = [a, b].find((v) => v.label === 'WORK-LEFT');
  if (listed && left) return { action: 'work', why: left.reason, next: left.next };
  const wrong = (v) => v.label === 'WORK-LEFT' || v.label === 'OUTSIDE';
  if (!wrong(a) || !wrong(b)) return stay(a.label === b.label ? a.label : 'models disagree');
  const next = a.next || b.next;
  if (a.label === 'WORK-LEFT' && b.label === 'WORK-LEFT') return { action: 'work', why: a.reason, next };
  const out = a.label === 'OUTSIDE' ? a : b;
  return { action: a.routesTried && b.routesTried ? 'short-wait' : 'find-route', why: out.reason, next };
}

const isDeadEnd = (card) => NO_PROGRESS_LINE_RE.test(unescapeMd(card.description));

/**
 * PURE. The newest comment that sets a wait, and until when, or null when the card is not waiting on a future date.
 * A card the dead-end handler gave up on waits for ever whatever its date says, so its newest report counts (untilMs null).
 */
function newestWait(card, nowMs) {
  const { parseRecheckAfter } = require('./recheck-stamp.js');
  const newest = (match) => (card.comments || []).filter(match).sort((x, y) => at(y) - at(x))[0];
  if (isDeadEnd(card)) {
    const last = newest((c) => /^\s*\*\*Session report \(paused/.test(c.body));
    return last ? { report: last, untilMs: null } : null;
  }
  const report = newest((c) => parseRecheckAfter(c.body) != null);
  // A short wait this check set itself runs out before the card is looked at again (the nightly recheck takes it then).
  if (!report || String(report.body).includes(SHORT_WAIT_MARKER)) return null;
  const untilMs = parseRecheckAfter(report.body);
  return untilMs > nowMs ? { report, untilMs } : null;
}

/** PURE. Digest rows a card answers for: its row check, or a covers-digest-row line. */
function rowNames(card) {
  const text = [card.description, ...(card.comments || []).map((c) => c.body)].map(unescapeMd).join('\n');
  const out = new Set();
  for (const m of text.matchAll(/--row-b64[ =]([A-Za-z0-9+/=_-]{8,})/g)) out.add(Buffer.from(m[1], 'base64').toString('utf8'));
  for (const m of text.matchAll(/^[ \t]*covers-digest-row:[ \t]*(.+?)[ \t]*$/gim)) out.add(m[1].replace(/^BSC Daily:\s*/, ''));
  return [...out];
}

/** PURE. The day a row this card answers for was still listed well after the report, or null. */
function stillListed(card, report, rowHistory) {
  const { rowRecord } = require('./health-row-history.js');
  for (const name of rowNames(card)) {
    const rec = rowRecord(rowHistory, name);
    if (rec && !rec.measuredGone && rec.lastSeenMs >= at(report) + STILL_LISTED_MS) return { name, day: isoDay(rec.lastSeenMs), days: Math.round((rec.lastSeenMs - at(report)) / DAY_MS) };
  }
  return null;
}

/** PURE. Moves this check already made on a card inside the window. */
function recentMoves(card, nowMs) {
  return (card.comments || []).filter((c) => nowMs - at(c) <= WINDOW_DAYS * DAY_MS
    && (String(c.body).includes(`Handed to a worker by ${BY}`) || String(c.body).includes(SHORT_WAIT_MARKER))).length;
}

/**
 * PURE. Cards worth asking about today: waiting on a future date, and either the report is new or the health check
 * still lists the problem after it. An owner question, a person's hold or a Mac card is never asked about.
 */
function candidates(cards, { rowHistory = null, nowMs = Date.now() } = {}) {
  const { isHeldForHandoff } = require('./recheck-past-date.js');
  const out = [];
  for (const card of cards || []) {
    const wait = newestWait(card, nowMs);
    if (!wait) continue;
    const description = String(card.description || '');
    const deadEnd = isDeadEnd(card);
    if (isHeldForHandoff(deadEnd ? withoutNoProgress(description) : description)) continue;
    if (/^\s*(?:MAC-ONLY|NOT-BEFORE):/im.test(unescapeMd(description)) || /\bDECISION NEEDED:/.test(wait.report.body)) continue;
    const fact = stillListed(card, wait.report, rowHistory);
    if (!fact && !deadEnd && nowMs - at(wait.report) > FRESH_MS) continue;
    if (recentMoves(card, nowMs) >= MAX_MOVES) continue;
    out.push({ card, ...wait, fact, deadEnd });
  }
  // A problem that is still on the list first, longest first.
  return out.sort((x, y) => (y.fact ? y.fact.days : 0) - (x.fact ? x.fact.days : 0));
}

/** PURE (BRO-10359). Does this report wait on a person, a missing key or a real event, whatever it says about days? */
function waitsOnSomeone(report) {
  const { namedPauseBlocks } = require('./pause-report-guard.js');
  const body = unescapeMd(report);
  if (require('./quiet-wait.js').isClockCheck(body)) return require('./prove-now-gate.js').clockCheckBlocked(body); // BRO-8774
  return /\bDECISION NEEDED:/.test(body) || require('./prove-now-gate.js').namesRealBlock(body) || namedPauseBlocks(body, '').some((b) => ['owner', 'access', 'mac', 'spend'].includes(b));
}

/** PURE (BRO-10359). Cards parked only to see whether the problem stays away, longest wait ahead first. */
function quietWaits(cards, { nowMs = Date.now(), env = process.env } = {}) {
  const quiet = require('./quiet-wait.js');
  const { isHeldForHandoff } = require('./recheck-past-date.js');
  if (quiet.allowed(env)) return [];
  return (cards || []).map((card) => ({ card, wait: isDeadEnd(card) ? null : newestWait(card, nowMs) })).filter(({ card, wait }) => {
    if (!wait || !quiet.isLongWait(wait.untilMs, nowMs)) return false;
    const description = String(card.description || '');
    if (isHeldForHandoff(description) || /^\s*(?:MAC-ONLY|NOT-BEFORE):/im.test(unescapeMd(description))) return false;
    const body = unescapeMd(wait.report.body);
    if (waitsOnSomeone(body)) return false;
    return (quiet.isClockCheck(body) || quiet.isQuietWaitText(body)) && recentMoves(card, nowMs) < MAX_MOVES;
  }).map(({ card, wait }) => ({ card, ...wait, fact: null, deadEnd: false, quiet: true })).sort((x, y) => y.untilMs - x.untilMs);
}

/** PURE. The description without the dead-end handler's "needs a person" line, which no person ever reads. */
function withoutNoProgress(description) {
  return String(description || '').split('\n').filter((l) => !NO_PROGRESS_LINE_RE.test(unescapeMd(l))).join('\n').trimStart();
}

/** PURE. A date ahead in the description also keeps every worker off a Todo card (ASYNC_WAIT_GATE), so it is lifted with the wait. */
function withoutFutureStamp(description, nowMs) {
  const { RECHECK_AFTER_RE, parseRecheckAfter } = require('./recheck-stamp.js');
  const every = new RegExp(RECHECK_AFTER_RE.source, 'gi');
  return String(description || '').replace(every, (m, day) => (parseRecheckAfter(m) > nowMs ? `(wait until ${day} lifted by ${BY})` : m));
}

function buildPrompt({ card, report, fact }) {
  const lines = [RUBRIC, '', '--- TICKET ---', card.title, `--- REPORT (written ${isoDay(at(report))}) ---`, String(report.body).slice(0, 5000)];
  if (fact) lines.push('--- FACT ---', `Still listed after the report: the daily check still showed this problem on ${fact.day}, ${fact.days} days after the report.`);
  return [...lines, '--- END ---'].join('\n');
}

const askFor = (d) => (d.action === 'prove'
  ? `Worker: ${require('./quiet-wait.js').CLOSE_TODAY} A past case it does not stop is work: find its cause and fix it now.`
  : d.action === 'work'
  ? `Worker: a date does not fix this.${d.next ? ` Next step: ${d.next}` : ''} Do it. If this lane cannot (no Mac, no paid lookups), hand it to the lane that can. Do not set another date until a change is live.`
  : 'Worker: an outside service is the reason given. Do two things now. 1) Read the service\'s own status page or notice: is it coming back, and when? 2) Look for another source of the same data, starting with the services already paid for (scripts/lib/scraper.js fetchPage), and try it. If one works, switch to it. If none does, list what you tried and what each returned, '
    + `and wait at most ${OUTSIDE_WAIT_DAYS[0]} days.`);

/** PURE. The comment that shortens a wait on an outside service, keeping the card's own check. */
function shortWaitComment({ d, card, report, nowMs }) {
  const before = (card.comments || []).filter((c) => String(c.body).includes(SHORT_WAIT_MARKER)).length;
  const days = OUTSIDE_WAIT_DAYS[Math.min(before, OUTSIDE_WAIT_DAYS.length - 1)];
  const verify = (/^.*?(VERIFY:.*)$/m.exec(String(report.body)) || [])[1];
  return { days, body: [`${SHORT_WAIT_MARKER}, set by ${BY}.`, `An outside service is the reason to wait (${d.why}) and other sources were tried, so this is looked at again in ${days} days.`,
    `RECHECK-AFTER: ${isoDay(nowMs + days * DAY_MS)}`, ...(verify ? [verify] : [])].join('\n') };
}

/** PURE. Is the card as it was when it was read: same place, same newest report, still a candidate? */
function stillTheSame(c, fresh, opts) {
  if (!fresh || !HANDOFF_STATE_NAMES.includes(fresh.state && fresh.state.name)) return false;
  const comments = Array.isArray(fresh.comments) ? fresh.comments : (fresh.comments && fresh.comments.nodes) || [];
  const [now] = (c.quiet ? quietWaits : candidates)([{ ...fresh, comments }], opts);
  return !!now && now.report.createdAt === c.report.createdAt;
}

async function defaultModels(prompt) {
  const { askOpenAI, askGemini } = require('./dual-model-client.js');
  const limit = (p) => Promise.race([p, new Promise((_, rej) => { setTimeout(() => rej(new Error('timeout')), 45000).unref(); })]);
  return Promise.all([askOpenAI, askGemini].map((ask) => limit(ask(prompt)).catch(() => null)));
}

async function judge(candidate, models = defaultModels) {
  const [a, b] = await models(buildPrompt(candidate));
  const verdicts = [parseReply(a), parseReply(b)];
  return { ...decide(...verdicts, { listed: !!candidate.fact }), answered: verdicts.filter(Boolean).length };
}

/** Off by switch, without both model keys, and in unit tests (they pass their own models). */
function enabled(env = process.env) {
  return !['1', 'true'].includes(env.PARKED_WORK_JUDGE_DISABLED) && !env.NODE_TEST_CONTEXT && !!env.OPENAI_API_KEY && !!env.GEMINI_API_KEY;
}

/**
 * Ask about today's candidates and act. Counts only in the result: the caller prints it to a public log.
 * @param {{cards:object[], rowHistory:object|null, linear:object, apply:boolean, models?:Function, handoff?:Function}} o
 */
async function sweep({ cards, rowHistory, linear, apply, models, handoff = require('./recheck-handoff.js').handoffCard, nowMs = Date.now(), env = process.env }) {
  const out = { quiet: 0, asked: 0, wait: 0, noVerdict: 0, work: 0, findRoute: 0, shortWait: 0, moved: 0, changed: 0, failed: 0, deferred: 0, ids: [] };
  const off = ['1', 'true'].includes(env.PARKED_WORK_JUDGE_DISABLED);
  const waits = off ? [] : quietWaits(cards, { nowMs, env });
  out.quiet = waits.length;
  const parkedOnClock = new Set(waits.map((c) => c.card.identifier));
  const ask = !!models || enabled(env);
  if (!ask) out.disabled = true;
  const read = ask ? candidates(cards, { rowHistory, nowMs }).filter((c) => !parkedOnClock.has(c.card.identifier)) : [];
  out.asked = read.length;
  const { pool, spend } = require('./dual-model-client.js');
  if (!models) spend.maxUsd = MAX_USD;
  const verdicts = [...await pool(read, 10, (c) => judge(c, models)),
    ...waits.map(() => ({ action: 'prove', answered: 2, why: 'The report only waits to see whether the problem stays away.' }))];
  const list = [...read, ...waits];
  for (let i = 0; i < list.length; i++) {
    const c = list[i]; const d = verdicts[i];
    if (!d || d.answered < 2) { out.noVerdict++; continue; }
    if (d.action === 'wait') { out.wait++; continue; }
    if (d.action !== 'prove') out[{ work: 'work', 'find-route': 'findRoute', 'short-wait': 'shortWait' }[d.action]]++;
    const short = d.action === 'short-wait' ? shortWaitComment({ d, card: c.card, report: c.report, nowMs }) : null;
    if (short && c.untilMs !== null && c.untilMs - nowMs <= short.days * DAY_MS) continue; // never makes a wait longer
    out.ids.push(c.card.identifier);
    if (!apply) continue;
    if (out.moved >= MAX_PER_RUN) { out.deferred++; continue; }
    let undo = null;
    try {
      // The models took a minute or more: a card someone has moved, held or reported on since then is left alone.
      const fresh = await linear.getIssue(c.card.identifier);
      if (!stillTheSame(c, fresh, { rowHistory, nowMs, env })) { out.changed++; continue; }
      const before = String(fresh.description || '');
      const after = withoutFutureStamp(c.deadEnd ? withoutNoProgress(before) : before, nowMs);
      if (after !== before) {
        await linear.updateIssue(fresh.id, { description: after });
        undo = () => linear.updateIssue(fresh.id, { description: before });
      }
      if (short) { await linear.createComment(fresh.id, short.body); out.moved++; continue; }
      const parked = c.untilMs === null ? 'This was parked with no way back to a worker.' : `This was parked until ${isoDay(c.untilMs)}, but waiting does not solve it.`;
      const why = `${parked} ${d.why}${c.fact ? ` The daily check still listed it on ${c.fact.day}, ${c.fact.days} days after the last report.` : ''}`;
      const r = await handoff({ identifier: c.card.identifier, by: BY, why, ask: askFor(d) });
      if (!r.handedOff) throw new Error('not handed over');
      out.moved++;
    } catch {
      out.failed++;
      // Put the park line back, so the next run finds the card as it was.
      if (undo) await undo().catch(() => {});
    }
  }
  return out;
}

async function measure() {
  require('./llm-usage-install');
  const linear = require('./linear-client.js');
  const D = require('./dual-model-client.js');
  D.spend.maxUsd = 3;
  const cards = [];
  let after = null;
  do {
    const d = await linear.graphql('query($after: String) { issues(first: 50, after: $after, filter: { team: { key: { eq: "BRO" } }, state: { name: { in: ["Paused", "Backlog"] } } }) { nodes { identifier title description comments(first: 50, orderBy: createdAt) { nodes { body createdAt } } } pageInfo { hasNextPage endCursor } } }', { after });
    cards.push(...d.issues.nodes.map((c) => ({ ...c, comments: c.comments.nodes })));
    after = d.issues.pageInfo.hasNextPage ? d.issues.pageInfo.endCursor : null;
  } while (after);
  const { rowHistory } = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '../../data/audit/health-digest-snapshot.json'), 'utf8'));
  const waiting = cards.map((card) => ({ card, wait: newestWait(card, Date.now()) })).filter((x) => x.wait);
  const today = new Set(candidates(cards, { rowHistory }).map((c) => c.card.identifier));
  const rows = await D.pool(waiting, 24, async ({ card, wait }) => ({ id: card.identifier, title: card.title, fact: stillListed(card, wait.report, rowHistory), ...(await judge({ card, report: wait.report, fact: stillListed(card, wait.report, rowHistory) })) }));
  const n = {};
  for (const o of rows) n[o.action] = (n[o.action] || 0) + 1;
  console.log(JSON.stringify({ waiting: rows.length, today: today.size, ...n, usd: Number(D.spend.usd.toFixed(2)) }));
  for (const o of rows) if (o.action !== 'wait' || o.fact) console.log(`${o.id} ${o.action}${today.has(o.id) ? ' [today]' : ''}${o.fact ? ` [listed ${o.fact.days}d after]` : ''}: ${o.title.slice(0, 60)} | ${o.why}`);
}

module.exports = { quietWaits, waitsOnSomeone, RUBRIC, parseReply, decide, newestWait, rowNames, stillListed, candidates, withoutNoProgress, withoutFutureStamp, shortWaitComment, buildPrompt, enabled, sweep, BY, SHORT_WAIT_MARKER, OUTSIDE_WAIT_DAYS, WINDOW_DAYS, MAX_MOVES, MAX_PER_RUN };

if (require.main === module) {
  if (process.argv.includes('--measure')) measure().then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); });
  else { console.error('usage: node scripts/lib/parked-work-judge.js --measure'); process.exit(1); }
}
