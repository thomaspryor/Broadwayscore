#!/usr/bin/env node
'use strict';
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
/**
 * The last word on every reader message: does the live site now give them what they asked for? (BRO-10427)
 *
 * Reads the reader's own words (the form, plus mail kept in the private store), the live pages and our closing note,
 * and has two models answer separately. A lost ask is reopened, or gets its first report, and the parked-report sweep
 * that runs next files the worker card. Knows nothing about which path the message took, on purpose.
 * Rules: scripts/lib/reader-outcome-check.js.
 *
 * Usage: node scripts/check-reader-outcomes.js [--dry-run] [--days=14] [--limit=6] [--max-usd=1] [--parallel=6] [--submissions=<file>] [--shows=<file>] [--report=<file>]
 *   --submissions  replay messages from a private file instead of the form
 *   --report       write each verdict with its reasons to a private file (never the repo: it is about readers' messages)
 * Env: OPENAI_API_KEY + GEMINI_API_KEY (both needed), FORMSPREE_TOKEN, GH_TOKEN. Off: READER_OUTCOME_CHECK_DISABLED=1
 * Logs are public: ids, show ids and verdicts only.
 */
require('./lib/cli-help').exitOnHelp(module);
require('./lib/llm-usage-install'); // LLM spend meter before any client (BRO-5043)
const fs = require('fs');
const path = require('path');
const R = require('./lib/reader-outcome-check.js');
const store = require('./lib/feedback-submitter-store.js');
const { isBroadwayCategory } = require('./lib/venue-classification');
const issueText = require('./lib/feedback-issue-body.js');
const { resolveShowMatches, extractShowTitlesFromText } = require('./lib/resolve-show.js');
const { labelNames, CARDED_LABEL, PARKED_LABEL } = require('./lib/parked-feedback.js');
const { NOT_DONE_LABEL } = R;
const { gh, REPO } = require('./lib/feedback-card-filer.js');

const BASE = 'https://broadwayscorecard.com';
const STATE_PATH = path.join(__dirname, '../data/audit/reader-outcomes.json');
// Older messages were gone through by hand on 2026-12-31; acting on them again would only repeat that.
const ACT_FROM = Date.parse('2026-12-29T00:00:00Z');
const PROCESSED_PATH = path.join(__dirname, '../data/audit/processed-feedback.json');
const MAX_PAGES = 8;
const FORM_URL = 'https://formspree.io/api/0/forms/mojdjwqo/submissions';

const readJSON = (p, fallback) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; } };

/** The form's inbox since `days` ago. Throws when it cannot be read: an empty answer must not look like "no messages". */
async function fetchForm(days, { token = process.env.FORMSPREE_TOKEN, fetchImpl = fetch, now = Date.now() } = {}) {
  if (!token) throw new Error('FORMSPREE_TOKEN not set');
  const res = await fetchImpl(`${FORM_URL}?since=${new Date(now - days * 86400000).toISOString()}&limit=500`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`Formspree ${res.status}`);
  return (await res.json()).submissions || [];
}

/** Form messages plus the ones only the store has (mail to hi@ and updates@), newest copy of each id. */
function mergeMessages(form, storeEntries) {
  const byId = new Map();
  for (const [id, e] of Object.entries(storeEntries || {})) if (e && e.message) byId.set(id, { id, askedAt: id, message: e.message, show: e.show || '', name: e.name, email: e.email, category: null });
  for (const s of form) {
    const id = store.submissionKey(s);
    if (!id || !s.message || s._gotcha) continue;
    // The store's copy holds a correction sent minutes later; the form's copy of that id does not.
    const kept = (byId.get(id) || {}).message;
    byId.set(id, { id, askedAt: s._date || s.createdAt || id, message: kept && kept.length > s.message.length ? kept : s.message, show: s.show || '', name: s.name, email: s.email, category: s.category || null });
  }
  return [...byId.values()];
}

/** Every reader issue in the window, newest first. */
async function fetchIssues(sinceIso, api = gh) {
  const byNumber = new Map();
  for (const label of ['bug-diagnosis', 'feedback-digest']) {
    for (let page = 1; page <= 10; page++) {
      const batch = await api('GET', `/repos/${REPO}/issues?state=all&labels=${label}&since=${sinceIso}&per_page=100&page=${page}`);
      for (const i of batch) if (!i.pull_request) byNumber.set(i.number, i);
      if (batch.length < 100) break;
    }
  }
  return [...byNumber.values()].sort((a, b) => b.number - a.number);
}

const issueFor = (id, issues) => issues.find((i) => String(i.body || '').includes(id)) || null;

/** Anyone can comment on a public repo, and submission ids are public too. */
const isOurs = (c) => !c.author_association || ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(c.author_association) || Boolean(c.user && c.user.login === 'github-actions[bot]');

/**
 * The report a message belongs to: its id in an issue, in a "same report" comment, or a message the same person sent
 * minutes before it (the intake merges a quick correction into the first one and records only the first id).
 */
async function findIssue(m, messages, issues, api = gh, seen = new Map()) {
  const own = issueFor(m.id, issues);
  if (own) return own;
  const near45 = issues.filter((x) => x.comments > 0 && Math.abs(Date.parse(x.updated_at) - Date.parse(m.askedAt)) < 45 * 86400000);
  // The caller's one Map for all messages: the lookups are the same for each of them.
  const read = (n) => { if (!seen.has(n)) seen.set(n, api('GET', `/repos/${REPO}/issues/${n}/comments?per_page=100`)); return seen.get(n); };
  for (let k = 0; k < near45.length; k += 10) {
    const batch = near45.slice(k, k + 10);
    const lists = await Promise.all(batch.map((i) => read(i.number)));
    const hit = lists.findIndex((list) => list.filter(isOurs).some((c) => String(c.body || '').includes(m.id)));
    if (hit >= 0) return batch[hit];
  }
  const near = messages.find((o) => o !== m && o.email && o.email === m.email && String(o.show || '').toLowerCase().trim() === String(m.show || '').toLowerCase().trim() && Math.abs(Date.parse(o.askedAt) - Date.parse(m.askedAt)) < 10 * 60000 && issueFor(o.id, issues));
  return near ? issueFor(near.id, issues) : null;
}

/** Pages to look at: ones we linked to first, then each named title's productions, best match to the reader's words first. */
function pickShows(msg, notes, shows) {
  const linked = new Set([msg.message, ...notes].flatMap((t) => [...String(t).matchAll(/broadwayscorecard\.com\/show\/([a-z0-9-]+)/gi)].map((m) => m[1].toLowerCase())));
  const field = msg.show.replace(/\s*\((?:regional|broadway|off-broadway|west end|(?:uk|us)?\s*tour)\)/gi, '').replace(/\s+regional$/i, '').trim();
  let groups = field ? [resolveShowMatches(field, shows)] : [];
  if (!groups.some((g) => g.length)) {
    // "Matilda, Shuffle Along" or "Two Strangers/Outsiders": one title each, then whatever the message itself names.
    groups = field.split(/\s*(?:[,/;&]|\band\b)\s*/i).filter((p) => p.length > 3).map((p) => resolveShowMatches(p, shows));
    if (!groups.some((g) => g.length)) groups = [...msg.message.matchAll(/["\u201c]([^"\u201c\u201d]{4,80})["\u201d]/g)].map((q) => resolveShowMatches(q[1], shows));
    if (!groups.some((g) => g.length)) groups = extractShowTitlesFromText(`${msg.show}\n${msg.message}`, shows).slice(0, MAX_PAGES).map((t) => shows.filter((s) => s.title === t));
  }
  const words = `${msg.show} ${msg.message}`.toLowerCase();
  const rank = (s) => {
    let n = 0;
    for (const w of new Set(`${s.venue || ''} ${s.city || ''}`.toLowerCase().split(/[^a-z']+/))) if (w.length > 3 && !['theatre', 'theater'].includes(w) && words.includes(w)) n += 2;
    const year = String(s.openingDate || '').slice(0, 4);
    if (year && words.includes(year)) n += 2;
    if (/regional/.test(words) && s.category === 'regional') n += 1;
    if (/broadway/.test(words) && !/off.?broadway/.test(words) && isBroadwayCategory(s)) n += 1;
    if (/london|west end/.test(words) && /west-end/.test(s.category || '')) n += 1;
    if (/tour/.test(words) && /tour/.test(`${s.category} ${s.id}`)) n += 1;
    return n;
  };
  const sorted = groups.map((g) => [...g].sort((a, b) => rank(b) - rank(a) || String(b.openingDate || '').localeCompare(String(a.openingDate || ''))));
  const turns = [];
  for (let i = 0; i < Math.max(0, ...sorted.map((g) => g.length)); i++) for (const g of sorted) if (g[i]) turns.push(g[i]);
  const all = [...new Map([...shows.filter((s) => linked.has(String(s.slug || s.id).toLowerCase()) || linked.has(s.id)), ...turns].map((s) => [s.id, s])).values()];
  return { look: all.slice(0, MAX_PAGES), others: all.slice(MAX_PAGES, 30) };
}

const describeShow = (s) => `${s.title}: ${s.venue || 'venue unknown'}, ${s.category || 'unknown market'}, opened ${s.openingDate || 'unknown'}, ${s.status}`;

/** Facts the page leaves out for some shows (a first preview once a show has opened), so they are not called missing. */
const storedFacts = (s) => `Stored dates: first preview ${s.previewsStartDate || 'unknown'}, opening ${s.openingDate || 'unknown'}, closing ${s.closingDate || 'unknown'}.${(s.closingExtensions || []).map((x) => ` Extension announced ${x.announcedAt}: closing moved from ${x.from} to ${x.to}.`).join('')}`;

async function readPage(url, fetchImpl = fetch) {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(30000), headers: { 'User-Agent': 'broadwayscorecard-reader-outcome-check' } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return R.pageText(await res.text());
}

/** The page plus what it folds away. A missing data file is normal for a show without reviews. */
async function readShow(s, fetchImpl = fetch) {
  const text = await readPage(`${BASE}/show/${s.slug || s.id}`, fetchImpl);
  if (text === null) return null;
  let extras = '';
  try {
    const res = await fetchImpl(`${BASE}/data/shows/${s.id}.json`, { signal: AbortSignal.timeout(30000) });
    if (res.ok) extras = R.pageExtras(await res.json());
  } catch { /* the page alone still answers most asks */ }
  return `${text}${extras}`;
}

async function judge(msg, { issue, comments, shows, ask, messages = [], tiebreak = null, now = Date.now(), page = readShow }) {
  // Anyone can comment on a public repo; only our own words count as our notes.
  const notes = comments.filter((c) => c.body && isOurs(c)).map((c) => c.body);
  const { look, others } = pickShows(msg, notes, shows);
  const pages = await Promise.all(look.map(async (s) => { const url = `${BASE}/show/${s.slug || s.id}`; const text = await page(s); return { url, text, facts: text && storedFacts(s) }; }));
  const proof = { later: R.laterFrom(msg, messages), notes: issue ? notes.slice(-4) : [] };
  const prompt = R.buildPrompt({ message: msg.message, show: msg.show, askedAt: msg.askedAt, today: new Date(now).toISOString().slice(0, 10), pages, productions: others.map(describeShow), ...proof });
  const answers = await Promise.all(ask.map(async (a) => { try { return R.parseAsks(await a(prompt), pages, proof); } catch (e) { console.log(`  model error: ${String(e.message).slice(0, 80)}`); return null; } }));
  const words = answers.map(R.overall);
  let verdict = R.combine(words[0], words[1]);
  if (tiebreak && R.needsTiebreak(words[0], words[1])) {
    let third = null;
    try { third = R.parseAsks(await tiebreak(R.buildTiebreakPrompt(prompt, answers)), pages, proof); } catch (e) { console.log(`  tie-break error: ${String(e.message).slice(0, 80)}`); }
    // No answer is no verdict: the next run asks again rather than settling on a guess.
    verdict = R.overall(third); words.push(verdict); answers.push(third);
  }
  return { verdict, words, answers, looked: look.map((s) => s.slug || s.id) };
}

const FOOT = '\n\n---\n_Generated by [Claude Code](https://claude.ai/code)_';
// Fixed wording: the models' own words describe a private message, and these issues are public.
const pagesLine = (j) => (j.looked.length ? `Pages checked: ${j.looked.map((id) => `${BASE}/show/${id}`).join(', ')}` : 'No matching page was found.');

async function act(plan, msg, j, issue, { api = gh, wake = require('./lib/board-worker-wake.js').requestWake } = {}) {
  if (plan.action === 'push') {
    const w = await wake({ reason: `stalled reader report #${issue.number}` });
    if (!w.requested) throw new Error(`worker not started (${w.why})`);
    return issue.number;
  }
  if (plan.action === 'reopen') {
    const labels = [...new Set([...labelNames(issue).filter((l) => ![CARDED_LABEL, 'reply-drafted', 'not-a-bug'].includes(l)), PARKED_LABEL, 'feedback-digest', NOT_DONE_LABEL])];
    await api('PATCH', `/repos/${REPO}/issues/${issue.number}`, { state: 'open', state_reason: 'reopened', labels });
    await api('POST', `/repos/${REPO}/issues/${issue.number}/comments`, { body: `Reopened: two independent checks compared the reader's own words with the live site, and it still does not have everything they asked for.\n\n${pagesLine(j)}\n\nRead the reader's message in the private store before starting. Close this only once the live page shows it.${FOOT}` })
      .catch((e) => console.log(`  #${issue.number}: reopened, comment failed (${e.message})`));
    return issue.number;
  }
  if (plan.action === 'open') {
    const reader = { name: msg.name, message: msg.message, show: msg.show };
    const submission = { _date: msg.id, show: msg.show, name: msg.name, email: msg.email, message: msg.message };
    const s = store.loadStore();
    if (!store.lookupSubmitter(s, msg.id)) { store.recordSubmitter(s, submission); store.saveStore(s); if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'submitter_store_changed=true\n'); }
    const summary = 'a reader message that no work was started for';
    const item = { summary, priority: 'High', category: 'Feature Request', contentRequest: false };
    const made = await api('POST', `/repos/${REPO}/issues`, {
      title: issueText.buildIssueTitle(issueText.needsReviewTitlePrefix(item), summary, reader),
      body: `${issueText.buildNeedsReviewBody({ item, submission, isContentRequest: false, reader })}\n\nNo work was ever started for this message; the end check found it. The message itself is in the private store.\n\n${pagesLine(j)}`,
      labels: ['feedback-digest', PARKED_LABEL, NOT_DONE_LABEL],
    });
    return made.number;
  }
  return issue ? issue.number : null;
}

async function main(argv = process.argv.slice(2)) {
  if (process.env.READER_OUTCOME_CHECK_DISABLED === '1') return console.log('reader outcome check: switched off');
  const opt = (k, d) => { const a = argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : d; };
  const dry = argv.includes('--dry-run');
  const days = Number(opt('days', 14)); const limit = Number(opt('limit', 6)); const maxUsd = Number(opt('max-usd', 1));
  if (![days, limit, maxUsd].every((n) => n > 0)) throw new Error('--days, --limit and --max-usd must be positive numbers');
  const replay = opt('submissions', null);
  if (replay && !dry) throw new Error('--submissions is for replays; add --dry-run');
  if (!process.env.OPENAI_API_KEY || !process.env.GEMINI_API_KEY) throw new Error('needs both OPENAI_API_KEY and GEMINI_API_KEY');
  // The small default Gemini read ratings off the wrong page in 4 of 8 replays of lost asks.
  const { GEMINI_PRO, DEEP_RESEARCH_OPENAI_PRO: TIEBREAK_MODEL } = require('./lib/models.js');
  process.env.AUDIT_GEMINI_MODEL = process.env.AUDIT_GEMINI_MODEL || GEMINI_PRO;
  const D = require('./lib/dual-model-client.js');
  D.spend.maxUsd = maxUsd;
  const now = Date.now();
  const shows = readJSON(opt('shows', path.join(__dirname, '../data/shows.json')), {}).shows;
  if (!Array.isArray(shows) || shows.length < 1000) throw new Error('shows.json missing or too small');
  const state = readJSON(STATE_PATH, { version: 1, entries: {} });
  const processed = new Set(readJSON(PROCESSED_PATH, { processedIds: [] }).processedIds);
  let formError = null;
  const form = replay ? (readJSON(replay, {}).submissions || []) : await fetchForm(days).catch((e) => { formError = e.message; return []; });
  if (formError) console.log(`::warning::the form's inbox could not be read (${formError}); checking stored messages only`);
  else state.formReadAt = new Date(now).toISOString();
  const all = mergeMessages(form, replay ? {} : store.loadStore().entries);
  const messages = all
    .filter((m) => now - Date.parse(m.askedAt) < days * 86400000 && (replay || Date.parse(m.askedAt) >= ACT_FROM))
    // A message the intake has not read yet is its job, until it is an hour late.
    .filter((m) => replay || processed.has(m.id) || now - Date.parse(m.askedAt) > R.HOUR);
  const issues = await fetchIssues(new Date(now - (days + 1) * 86400000).toISOString());
  const report = []; const counts = {}; const escalated = [];
  const due = []; const commentCache = new Map();
  for (const m of messages) {
    const seen = state.entries[m.id] || {};
    if (!replay && seen.settled && !seen.issue && !issueFor(m.id, issues)) continue;
    const issue = await findIssue(m, messages, issues, gh, commentCache);
    const round = R.roundOf(issue);
    if (!replay && !R.isDue(seen, round, now)) continue;
    due.push({ m, issue, seen, round });
  }
  due.sort(R.byTurn);
  let judged = 0; let answered = 0;
  const save = () => fs.writeFileSync(STATE_PATH, `${JSON.stringify(state, null, 1)}\n`);
  let started = R.startedLastDay(state, now);
  console.log(`reader messages in ${days} days: ${messages.length}; to check: ${due.length}${due.length > limit ? ` (${limit} this run)` : ''}`);
  await D.pool(due.slice(0, limit), Number(opt('parallel', 6)), async ({ m, issue, seen, round }) => {
    // Work this check started counts from then, or a reopened old report would look stalled ten minutes later.
    const age = (now - Math.max(Date.parse(m.askedAt), Date.parse(seen.startedAt || 0) || 0)) / R.HOUR;
    const closedHours = issue && issue.closed_at ? (now - Date.parse(issue.closed_at)) / R.HOUR : null;
    let j = { verdict: null, words: [], answers: [], looked: [] };
    try {
      if (!issue || (issue.state !== 'open' && issue.state_reason !== 'duplicate')) {
        judged++;
        const comments = issue ? await gh('GET', `/repos/${REPO}/issues/${issue.number}/comments?per_page=100`) : [];
        j = await judge(m, { issue, comments, shows, messages: all, ask: [D.askOpenAI, D.askGemini], tiebreak: (p) => D.askOpenAI(p, { model: TIEBREAK_MODEL }), now });
      }
      if (j.verdict) answered++;
      let plan = R.decide({ verdict: j.verdict, issue, ageHours: age, closedHours, reopens: seen.reopens || 0, pushes: seen.pushes || 0 });
      if (['reopen', 'open'].includes(plan.action) && started >= R.MAX_STARTS_PER_DAY) plan = { action: 'wait', why: 'enough started for one day' };
      if (['reopen', 'open'].includes(plan.action)) started++;
      counts[plan.action] = (counts[plan.action] || 0) + 1;
      console.log(`  ${m.id} ${issue ? `#${issue.number} ${issue.state}` : 'no report'}: ${plan.action} (${plan.why}) [${j.words.join('/')}] ${j.looked.join(', ')}`);
      report.push({ id: m.id, issue: issue && issue.number, ...plan, words: j.words, answers: j.answers, looked: j.looked });
      if (dry) return;
      const e = { ...seen, issue: issue ? issue.number : null, round, verdict: j.verdict, action: plan.action, checkedAt: new Date(now).toISOString(), settled: plan.action === 'settled' };
      if (['reopen', 'open', 'push'].includes(plan.action)) e.issue = await act(plan, m, j, issue);
      if (plan.action === 'push') e.pushes = (seen.pushes || 0) + 1;
      if (plan.action === 'reopen') { e.reopens = (seen.reopens || 0) + 1; e.pushes = 0; }
      if (['reopen', 'open'].includes(plan.action)) e.startedAt = e.checkedAt;
      if (plan.action === 'escalate') escalated.push({ id: m.id, issue: issue && issue.number, why: plan.why });
      state.entries[m.id] = e;
      save(); // each one at once: a run killed half way must remember what it reopened
    } catch (err) {
      counts.failed = (counts.failed || 0) + 1;
      console.log(`::warning::${m.id}: not checked (${String(err.message).slice(0, 160)}); the next run tries again`);
    }
  });
  console.log(`result: ${JSON.stringify(counts)}; about $${D.spend.usd.toFixed(3)}`);
  if (opt('report', null)) fs.writeFileSync(opt('report'), JSON.stringify(report, null, 1));
  if (dry) return;
  for (const [id, e] of Object.entries(state.entries)) if (now - Date.parse(e.checkedAt) > 90 * 86400000) delete state.entries[id];
  // finishedAt means "the check works", which the email hold relies on: not when the form or both models are down, but
  // one page that keeps failing must not switch the hold off for every other report.
  if (judged && !answered) console.log('::warning::no usable model answer for any message this run');
  if (!formError && (!judged || answered)) state.finishedAt = new Date().toISOString();
  save();
  const { routeAlert } = require('./lib/owner-alert-router.js');
  if (formError && now - Date.parse(state.formReadAt || 0) > 24 * R.HOUR) {
    await routeAlert({ conditionKey: 'reader-outcome-check-blind', title: 'Reader feedback form has not been readable for a day', description: `The end check cannot see new form messages: ${formError}`, severity: 'warning' });
  }
  if (escalated.length) {
    await routeAlert({
      conditionKey: `reader-ask-still-not-done:${escalated.map((e) => e.issue || e.id).sort().join(',')}`,
      title: `${escalated.length} reader request(s) still not done`,
      description: escalated.map((e) => `${e.issue ? `https://github.com/${REPO}/issues/${e.issue}` : e.id}: ${e.why}`).join('\n'),
      severity: 'warning',
    });
  }
}

if (require.main === module) main().catch((e) => { console.error(`::error::reader outcome check did not run: ${e.message}`); process.exitCode = 1; });
module.exports = { mergeMessages, issueFor, findIssue, pickShows, judge, act, fetchForm, _readShow: readShow };
