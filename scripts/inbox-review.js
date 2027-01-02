#!/usr/bin/env node
'use strict';
/**
 * inbox-review.js (BRO-9308): read what the owner's automated reports say (drops, failed or
 * late jobs, partial data, numbers that disagree, stalled work), check each problem with a
 * model panel, skip what open work already covers, and file a fix card for the rest, so he
 * never has to spot it and ask a session (owner, Dec 15 2026). Also lists reply drafts and
 * unanswered business mail waiting on him. Rules and decisions: scripts/lib/inbox-review.js.
 *
 * Runs in .github/workflows/inbox-review.yml (Gmail, Linear and model keys are CI secrets).
 * This repo is PUBLIC and so are its Actions logs: the log only ever carries counts. Email
 * text, subjects and addresses go to the sealed report (--pubkey-b64) or to Linear cards
 * (redacted of addresses), never to stdout.
 *
 *   node scripts/inbox-review.js --dry-run --pubkey-b64=<b64 PEM> --out=report.sealed.json
 *       read, judge, write the sealed report; file nothing, send nothing
 *   node scripts/inbox-review.js
 *       live: file one card per new root cause, email the owner what got fixed
 *   node scripts/inbox-review.js --fixture=emails.json [--no-panel]
 *       replay saved emails ([{subject, body, at, kind}]) offline and print findings (local use)
 * Options: --hours=26 (window), --max-usd=3 (model spend cap), --max-cards=6, --no-panel.
 */
const fs = require('fs');
const R = require('./lib/inbox-review');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { castVote } = require('./lib/model-vote');
const stats = { panelShort: 0, verifyShort: 0, candidates: 0, capped: [] }; // reports/problems the models could not judge; lists cut at their read cap

const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = /^--([\w-]+)(?:=(.*))?$/.exec(a);
  return m ? [m[1], m[2] === undefined ? true : m[2]] : [a, true];
}));
const HOURS = Number(args.hours || 26); // a daily run with a little overlap; each email is judged about once
const MAX_USD = Number(args['max-usd'] || 4);
const MAX_CARDS = Number(args['max-cards'] || 6);
const DRY = Boolean(args['dry-run'] || args.fixture);
const log = (...a) => console.log('[inbox-review]', ...a); // counts only, never email content

// ── Gmail ───────────────────────────────────────────────────────────────────

const { accessToken, MESSAGES_URL } = require('./lib/gmail-draft');
const API = MESSAGES_URL.replace(/\/messages$/, '');

async function gget(token, url) {
  for (let attempt = 1; ; attempt += 1) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20000) });
    if (res.ok) return res.json();
    // Only Google's error enums go in the message (the public log), never the body text.
    let reason = '';
    try { const j = await res.json(); const e = j.error || {}; reason = [e.status, e.errors && e.errors[0] && e.errors[0].reason].filter((x) => /^[A-Za-z_]+$/.test(x || '')).join(' '); } catch { /* no body */ }
    const call = url.replace(API, '').split('?')[0].replace(/\/[\w-]{10,}/g, '/:id').replace(/^\//, '').replace(/\//g, '.');
    const retry = res.status === 429 || res.status >= 500 || /rateLimit/i.test(reason);
    if (!retry || attempt >= 5) throw new Error(`gmail ${res.status} ${call}${reason ? ` ${reason}` : ''}`);
    await new Promise((r) => setTimeout(r, 5000 * 2 ** (attempt - 1))); // Gmail's per-user rate limit needs seconds, not ms
  }
}

// Decode shared with the newsletter reader. Plain text first; HTML-only messages (Gmail drafts, most of
// our sends) keep their line breaks, since the newsletter reader's htmlToText flattens them to one line
// and that hid signatures and made every email look like a wall of prose (dry run, Dec 14).
const { normalizeGmailMessage } = require('./read-theater-newsletters');
const HANDOFF = require('./lib/inbox-check-handoff');
const APP_WATCH = require('./lib/app-watch-digest');
// The digest's own sections about problems already being handled: this reviewer's findings and the
// iPhone app alerts (BRO-9871). Both the marker cut and the text cut run, in case markers are lost.
const stripHandledHtml = (h) => APP_WATCH.stripOwnSection(HANDOFF.stripOwnSection(h));
const stripHandledText = (t) => APP_WATCH.stripOwnText(HANDOFF.stripOwnText(t));
const bodyOf = (m) => {
  const n = normalizeGmailMessage(m);
  // BRO-9530: the morning digest carries this reviewer's own "Inbox check" section; cut it out so
  // yesterday's findings are never re-read as a new problem in the digest.
  if (n.html && (n.html.includes(HANDOFF.START) || n.html.includes(APP_WATCH.START))) return stripHandledText(R.htmlToLines(stripHandledHtml(n.html)));
  const body = n.html && !/\n/.test(n.text || '') ? R.htmlToLines(n.html) : n.text;
  // Markers lost (a forward, a client rewrite): the text cut, for the digest only.
  return /^(?:(?:Re|Fwd?):\s*)*Morning digest\b/i.test(header(m, 'Subject') || '') ? stripHandledText(body) : body;
};

const header = (m, name) => {
  const h = ((m.payload && m.payload.headers) || []).find((x) => x.name.toLowerCase() === name.toLowerCase());
  return h ? h.value : '';
};

async function listIds(token, q, max, what) {
  const r = await gget(token, `${MESSAGES_URL}?maxResults=${max}&q=${encodeURIComponent(q)}`);
  if (r.nextPageToken) stats.capped.push(what); // more than one run reads: say so, never hide it
  return (r.messages || []).map((m) => m.id);
}

async function automatedEmails(token) {
  const days = Math.max(1, Math.ceil(HOURS / 24));
  const ids = await listIds(token, `from:broadwayscorecard.com newer_than:${days}d -in:drafts`, 80, 'automated emails');
  const out = [];
  for (const id of ids) {
    const m = await gget(token, `${MESSAGES_URL}/${id}?format=full`);
    const at = Number(m.internalDate || 0);
    if (Date.now() - at > HOURS * 3600e3) continue;
    if (!R.isAutomated(header(m, 'From')) || R.OWN_NOTE.test(header(m, 'Subject'))) continue;
    out.push({ id, threadId: m.threadId, subject: header(m, 'Subject'), body: bodyOf(m), at, kind: 'automated' });
  }
  return out;
}

const ownerAddresses = () => new Set([process.env.OWNER_EMAIL, ...(process.env.OWNER_EXTRA_EMAILS || '').split(',')].filter(Boolean).map((s) => s.trim().toLowerCase()));
const draftRowsOf = (drafts) => drafts.map((d) => ({ url: 'https://mail.google.com/mail/u/0/#drafts', to: d.to.replace(/@.*/, '') }));

/**
 * Reply drafts to readers waiting in the owner's drafts folder. Only drafts that answer a site
 * message (a thread with Formspree mail, or mail from or to a broadwayscorecard.com address) or that talk about the site, in
 * the subject or the body, count (R.countsAsReplyDraft).
 */
async function readerDrafts(token, ownerAddrs) {
  const r = await gget(token, `${API}/drafts?maxResults=40`);
  let sawOld = false;
  const out = [];
  for (const d of r.drafts || []) {
    const full = await gget(token, `${API}/drafts/${d.id}?format=full`);
    const m = full.message || {};
    const at = Number(m.internalDate || 0);
    if (Date.now() - at > R.DRAFT_DAYS * 86400e3) { sawOld = true; continue; } // old drafts are not news
    const addrs = header(m, 'To').split(',').map((x) => x.replace(/^.*<|>.*$/g, '').trim().toLowerCase()).filter(Boolean);
    if (!addrs.length || addrs.some((a) => ownerAddrs.has(a) || /@broadwayscorecard\.com$/.test(a))) continue;
    let threaded = null;
    let siteThread = false;
    try {
      const t = await gget(token, `${API}/threads/${m.threadId}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc`);
      const msgs = (t.messages || []).filter((x) => !(x.labelIds || []).includes('DRAFT'));
      threaded = msgs.length > 0;
      siteThread = msgs.some((x) => R.isSiteMessage({ from: header(x, 'From'), to: header(x, 'To'), cc: header(x, 'Cc') }));
    } catch { threaded = null; }
    const body = bodyOf(m);
    const subject = header(m, 'Subject');
    if (!R.countsAsReplyDraft({ siteThread, threaded, subject, body, at })) continue;
    out.push({ id: d.id, threadId: m.threadId, subject, body, at, kind: 'reader-draft', to: addrs[0], threaded });
  }
  // Capped only if more drafts exist and none of the 40 read was old (else the rest are older still).
  if (r.nextPageToken && !sawOld) stats.capped.push('reply drafts');
  return out;
}

/**
 * RULE21 BRO-10468: the review runs hours before the digest, so a draft written in between was missed (one on Jan 2 2027).
 * Later wakes skip the paid review but re-read the drafts and drop the emails answered since. No model call.
 */
async function refreshWaitingRows(last) {
  const { graphql, getTeam } = require('./lib/linear-client');
  const tok = await accessToken(process.env, fetch);
  if (!tok.token) { log(`no Gmail access (${tok.reason}); waiting list not refreshed`); return; }
  const drafts = await readerDrafts(tok.token, ownerAddresses());
  const settled = new Set(drafts.map((d) => d.threadId)); // a listed draft is its own row
  for (const w of last.waiting) {
    const id = HANDOFF.threadIdOf(w.url);
    if (!id) continue;
    const t = await gget(tok.token, `${API}/threads/${id}?format=minimal`).catch(() => null); // unreadable: keep the row
    if (t && R.threadSettled(t.messages || [])) settled.add(id);
  }
  await HANDOFF.writeHandoff(HANDOFF.refreshWaiting(last, { drafts: draftRowsOf(drafts), settled }), { graphql, getTeam });
  log(`waiting list refreshed: ${drafts.length} reply drafts, ${last.waiting.filter((w) => settled.has(HANDOFF.threadIdOf(w.url))).length} emails answered since`);
}

/** Inbox threads from real people the owner has not answered (last 14 days). */
async function inboxThreads(token, draftedIds = new Set()) {
  const r = await gget(token, `${API}/threads?maxResults=100&q=${encodeURIComponent('in:inbox newer_than:14d category:primary -from:broadwayscorecard.com')}`);
  if (r.nextPageToken) stats.capped.push('inbox threads');
  const out = [];
  for (const t0 of r.threads || []) {
    const t = await gget(token, `${API}/threads/${t0.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`);
    const msgs = (t.messages || []).filter((m) => !(m.labelIds || []).includes('DRAFT'));
    if (!msgs.length) continue;
    const last = msgs[msgs.length - 1];
    const firstIn = msgs.find((m) => !(m.labelIds || []).includes('SENT')) || msgs[0];
    out.push({
      id: t0.id,
      from: header(firstIn, 'From'),
      subject: header(firstIn, 'Subject'),
      snippet: last.snippet || '',
      lastAt: Number(last.internalDate || 0),
      ownerReplied: (last.labelIds || []).includes('SENT'),
      hasDraft: draftedIds.has(t0.id), // only a draft the digest lists; an abandoned one must not hide the email
      automated: R.isAutomated(header(firstIn, 'From')),
    });
  }
  return out.filter((t) => !t.hasDraft);
}

// ── Live facts ──────────────────────────────────────────────────────────────


// ── Review ──────────────────────────────────────────────────────────────────

async function openWork() {
  if (!process.env.LINEAR_API_KEY) return null;
  try {
    const { listOpenIssues } = require('./lib/linear-client');
    return (await listOpenIssues()).map((i) => ({ id: i.identifier, title: i.title }));
  } catch { return null; } // unknown: the caller files nothing rather than duplicate work it could not see
}

/**
 * Find the problems the reports show. One model lists candidates per report (six reports at a
 * time); each candidate then needs two of the panel to call it real. Candidates are judged one
 * by one so each can be matched against the ones already found this run.
 */
async function findProblems(reports, { facts, panel, work, knownTopics = [] }) {
  const factsNote = [
    "- One show's own page traffic falls in the weeks after its opening; that is normal. It says nothing about money, sales or site-wide totals.",
  ].filter(Boolean).join('\n');
  const openIds = new Set((work || []).map((w) => w.id));
  const candidates = new Array(reports.length);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < reports.length; i = next++) {
      // One model lists; if it fails or is capped, the next one tries.
      let v = null;
      for (const voter of panel.voters) {
        [v] = await castVote([voter], R.buildIssuePrompt(reports[i], { factsNote }), R.parseIssues);
        if (v && Array.isArray(v.verdict)) break;
      }
      if (!v || !Array.isArray(v.verdict)) { stats.panelShort += 1; candidates[i] = []; continue; }
      candidates[i] = v.verdict.filter((c) => !R.isGoodDayStuckClaim(c, reports[i].body)).map((c) => ({ ...c, email: reports[i] }));
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, reports.length) }, worker));
  const all = candidates.flat();
  stats.candidates = all.length;
  const found = [];
  for (const c of all) {
    const prompt = R.buildVerifyPrompt(c, { subject: c.email.subject, openWork: work || [], found: found.map((f, k) => ({ n: k + 1, issue: f.issue })), factsNote, knownTopics });
    const votes = await castVote(panel.voters, prompt, R.parseVerify);
    const answers = votes.map((v) => v.verdict);
    if (args.fixture) log(`candidate: ${c.issue} -> ${JSON.stringify(answers.map((a) => a && a.real))}`);
    if (answers.filter(Boolean).length < 2) { stats.verifyShort += 1; continue; }
    const m = R.mergeVerify(answers);
    if (!m) continue;
    if (m.handledBy && !openIds.has(m.handledBy)) m.handledBy = null; // an id the models made up hides nothing
    const key = R.findingKey({ email: c.email, topic: m.topic, item: c.item, quote: c.quote });
    // Tracker card titles are all alike ("ref ..."), so a model cannot tell which one covers an item: the key decides.
    if (R.isItemKey(key)) m.handledBy = null;
    const first = m.duplicateOf ? found[m.duplicateOf - 1] : null;
    if (first && R.sameFinding(first.key, key)) { first.seen += 1; continue; }
    found.push({ ...c, ...m, key, seen: 1 });
  }
  return found;
}

async function needsReply(threads, panel) {
  const cands = R.unansweredCandidates(threads);
  if (!panel || panel.voters.length < 2) return [];
  const out = [];
  for (const t of cands.slice(0, 20)) {
    const prompt = R.buildNeedsReplyPrompt(t);
    const votes = await castVote(panel.voters, prompt, R.parseYesNo);
    if (votes.filter((v) => v.verdict).length < 2) stats.panelShort += 1;
    const yes = votes.filter((v) => v.verdict === 'yes').length;
    if (yes >= 2) out.push(t);
  }
  return out;
}

// ── Cards and the owner's note (live only) ──────────────────────────────────

async function priorCards(sinceDays = 365) {
  if (!process.env.LINEAR_API_KEY) return [];
  const { listIssuesByProvenance } = require('./lib/linear-client');
  const since = new Date(Date.now() - sinceDays * 86400e3).toISOString();
  return listIssuesByProvenance({ since, descriptionMarkers: [`${R.KEY_PREFIX}-key:`] });
}

/** Run fn with console output muted: the card helper logs card text, and this log is public. */
async function quiet(fn) {
  const saved = ['log', 'info', 'warn', 'error'].map((k) => [k, console[k]]);
  for (const [k] of saved) console[k] = () => {};
  try { return await fn(); } finally { for (const [k, f] of saved) console[k] = f; }
}

async function fileCards(problems, prior, { workKnown = true, panel = null } = {}) {
  const { createLinearIssue } = require('./lib/linear-issue-create');
  // Only this reviewer's problem cards count (the Dec 14 wording cards do not).
  const mine = prior.filter(R.isIssueCard);
  // Never more than MAX_CARDS of these open at once: workers have other work.
  let open = mine.filter(R.holdsSlot).length;
  let failed = 0;
  for (const p of problems) {
    if (p.handledBy) { p.status = 'handled'; continue; }
    if (!workKnown) { p.status = 'unchecked'; continue; }
    // Earlier cards on the same topic count only when they are about this very problem (BRO-10468).
    const ask = panel && (async (prompt) => (await castVote(panel.voters, prompt, R.parseYesNo)).map((v) => v.verdict));
    const { same, proven } = await R.sameProblemCards(p, mine, ask);
    const d = R.filingDecision(same, p.key);
    if (!d.file) { p.status = d.why; continue; }
    if (open >= MAX_CARDS) { p.held = true; p.status = 'held'; continue; }
    const card = R.issueCardFor(p, { cameBack: d.cameBack, proven });
    try {
      // No conditionKey: it reopens a recently Done card, which skips filingDecision's cooldown and give-up.
      const { issue } = await quiet(() => createLinearIssue({ title: card.title, description: card.notes, dispatch: true, source: 'inbox-review',
        noVerify: 'the daily inbox reviewer re-reads every report and files a new card if this comes back' }));
      p.filed = issue.identifier;
      p.cameBack = d.cameBack;
      p.status = R.filedStatus(p.email, d.cameBack, proven);
      open += 1;
      // Two problems with the same key in one run: the second sees this card as open.
      mine.push({ identifier: issue.identifier, description: card.notes, state: { type: 'unstarted' } });
    } catch (err) {
      if (err && err.code === 'NEAR_DUPLICATE_OPEN') { p.handledBy = 'open card'; p.status = 'handled'; continue; }
      p.status = 'failed';
      failed += 1; // never log err.message: it can carry the card text
    }
  }
  if (failed) log(`${failed} fix cards could not be filed`);
  return problems.filter((p) => p.filed);
}

const age = (ms) => { const h = Math.round((Date.now() - ms) / 3600e3); return h < 48 ? `${h} hours` : `${Math.round(h / 24)} days`; };

/**
 * BRO-9530 (Tom, Dec 17: "Can it just be part of my other morning digest?"): the findings go to
 * the private Linear document the morning digest reads, not to a separate email. Only when that
 * write fails does a standalone note go out, so a day's findings are never lost.
 */
async function sendNote({ prior, problems, waiting, drafts, checked, unjudged, capped, inboxChecked, digestSentAt = null }) {
  const fixed = prior.filter(R.isIssueCard)
    .filter((i) => i.state && i.state.type === 'completed' && i.completedAt && Date.now() - Date.parse(i.completedAt) < 24 * 3600e3)
    .map((i) => String(i.title || '').replace(/^From the inbox:\s*/, '').replace(/\bBRO-\d+\b/g, '').trim());
  const waitingRows = waiting.map((t) => ({ url: `https://mail.google.com/mail/u/0/#inbox/${t.id}`, from: t.from.replace(/\s*<.*$/, '').replace(/"/g, ''), subject: t.subject, age: age(t.lastAt) }));
  const draftRows = draftRowsOf(drafts);
  try {
    const { graphql, getTeam } = require('./lib/linear-client');
    let next = HANDOFF.buildHandoff({ problems, fixed, waiting: waitingRows, drafts: draftRows, checked, unjudged, capped, inboxChecked });
    const prev = await HANDOFF.readHandoff({ graphql }).catch(() => null);
    next = HANDOFF.carryUnshown(next, prev, digestSentAt);
    await HANDOFF.writeHandoff(next, { graphql, getTeam });
    log('findings saved for the morning digest');
    return 'digest';
  } catch (err) {
    log(`could not save findings for the digest (${(err && err.name) || 'error'}); sending the note by email instead`);
  }
  const note = R.reportNote({ checked, unjudged, capped, inboxChecked, problems, fixed, waiting: waitingRows, drafts: draftRows });
  if (!process.env.OWNER_EMAIL) { log('OWNER_EMAIL missing, no note'); return false; }
  const { sendOwnerEmail } = require('./lib/owner-email-send');
  await sendOwnerEmail({ fromName: 'BWSC Inbox Check', subject: note.subject, html: note.html, to: process.env.OWNER_EMAIL, keyPrefix: 'inbox-review', weekKey: new Date(HANDOFF.etMidnight()).toISOString().slice(0, 10) }); // ET day, same as the skip check
  return 'email';
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main() {
  if (hasHelpFlag(process.argv.slice(2))) { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^[\s\S]*?\/\*\*/, '').replace(/^ \* ?/gm, '')); return; }
  const pub = args['pubkey-b64'] ? Buffer.from(String(args['pubkey-b64']), 'base64').toString('utf8') : null;
  if (DRY && !args.fixture && !pub) { log('dry run needs --pubkey-b64 (the report holds email text and must be sealed)'); process.exit(1); }
  const panel = args['no-panel'] ? null : require('./lib/model-vote').buildVoters({ maxUsd: MAX_USD, claudeMaxTokens: 1200 });
  if (panel) log(`panel: ${panel.voters.length} models`);

  if (args.fixture) {
    // Fixture output is plaintext email content; never in a public Actions log.
    if (process.env.GITHUB_ACTIONS) { log('--fixture is for local use only'); process.exit(1); }
    const emails = JSON.parse(fs.readFileSync(args.fixture, 'utf8'));
    const reports = emails.filter(R.isReport);
    if (!panel) { console.log(JSON.stringify(reports.map((e) => e.subject), null, 2)); return; } // --no-panel: which emails count as reports
    const found = await findProblems(reports, { facts: {}, panel, work: [] });
    log(`${reports.length} reports, ${stats.candidates} possible problems, ${found.length} real; not judged: ${stats.panelShort} listing, ${stats.verifyShort} verifying`);
    console.log(JSON.stringify(found.map((p) => ({ subject: p.email.subject, issue: p.issue, title: p.title, plain: p.plain, key: p.key, handledBy: p.handledBy, seen: p.seen })), null, 2));
    return;
  }

  // BRO-9530: the schedule fires several times a morning so the check lands before the digest;
  // only the first run of the day (ET) pays for the model panel. If the save to Linear failed and
  // the note went by email, later crons run again (bounded by the per-run spend cap) and the
  // email's same-day idempotency key keeps Tom to one note.
  if (args['skip-if-ran-today'] && !DRY) {
    if (HANDOFF.tooEarly()) { log('before 2 AM ET; a later wake runs today\'s check'); return; }
    try {
      const last = await HANDOFF.readHandoff({ graphql: require('./lib/linear-client').graphql });
      if (HANDOFF.ranToday(last)) {
        log('already ran today; no second review');
        await refreshWaitingRows(last).catch((err) => log(`waiting list not refreshed (${(err && err.name) || 'error'})`));
        return;
      }
    } catch { log('could not read the last run time from Linear'); }
    // The Linear save failed earlier today and the note went by email: that run counts too,
    // or every wake until midnight would pay for the panel again.
    if (process.env.OWNER_EMAIL && process.env.RESEND_API_KEY) {
      const { findEarlierSend } = require('./lib/owner-email-send');
      const hit = await findEarlierSend({ subjectNeedle: 'Inbox check:', to: process.env.OWNER_EMAIL, sinceMs: HANDOFF.etMidnight() });
      if (hit) { log('already ran today (its note went by email); nothing to do'); return; }
    }
  }
  const tok = await accessToken(process.env, fetch);
  if (!tok.token) { log(`no Gmail access (${tok.reason})`); process.exit(1); }
  const ownerAddrs = ownerAddresses();

  const automated = await automatedEmails(tok.token);
  const drafts = await readerDrafts(tok.token, ownerAddrs);
  // The unanswered-mail check is a bonus: if Gmail refuses it, the email review still runs and the note says so.
  let threads = [];
  let inboxChecked = true;
  try { threads = await inboxThreads(tok.token, new Set(drafts.map((d) => d.threadId))); } catch (err) {
    inboxChecked = false;
    const m = String((err && err.message) || '');
    log(`inbox threads not read: ${/^gmail \d+ [\w.:]+(?: [A-Za-z_]+)*$/.test(m) ? m : (err && err.name) || 'error'}`);
  }
  log(`read ${automated.length} automated emails, ${drafts.length} reply drafts, ${threads.length} inbox threads${stats.capped.length ? `; capped: ${stats.capped.join(', ')}` : ''}`);
  // The morning digest alone goes out every day: zero means the Gmail query or token broke, not a quiet day.
  if (!automated.length) { log('no automated email found in the window; the Gmail read is broken'); process.exit(1); }
  if (!panel || panel.voters.length < 2) { log('fewer than 2 model keys; the panel cannot judge'); process.exit(1); }

  const facts = {}; // live facts for the prompts (the open-decision count misled the models, Dec 16)
  const reports = automated.filter(R.isReport);
  const work = await openWork();
  if (work === null) log('could not read open work from Linear; problems will be reported but no cards filed');
  const prior = await priorCards().catch(() => null);
  const knownTopics = R.knownTopics(prior || []);
  const problems = await findProblems(reports, { facts, panel, work, knownTopics });
  const waiting = await needsReply(threads, panel);
  log(`${reports.length} reports, ${stats.candidates} possible problems, ${problems.length} real (${problems.filter((p) => p.handledBy).length} already in hand), ${waiting.length} threads waiting on a reply, ${stats.panelShort + stats.verifyShort} not judged, spend $${panel.totalUsd().toFixed(2)}`);

  if (DRY) {
    const report = {
      at: new Date().toISOString(), hours: HOURS, inboxChecked, capped: stats.capped, unjudged: stats.panelShort + stats.verifyShort,
      reports: reports.map((e) => e.subject),
      problems: problems.map((p) => ({ subject: p.email.subject, at: new Date(p.email.at).toISOString(), issue: p.issue, quote: p.quote, area: p.area, title: p.title, plain: p.plain, key: p.key, handledBy: p.handledBy, seen: p.seen, card: R.issueCardFor(p).title })),
      waiting: waiting.map((t) => ({ from: t.from, subject: t.subject, age: age(t.lastAt) })),
      drafts: drafts.map((d) => ({ to: d.to, subject: d.subject, threaded: d.threaded })),
    };
    const { seal } = require('./lib/sealed-output');
    const blob = JSON.stringify(seal(JSON.stringify(report), pub));
    if (args.out) fs.writeFileSync(args.out, blob);
    // Same markers as run-script.yml, so scripts/cloud-run-script.js's extractOutput reads it from the job log.
    const { BEGIN, END } = require('./cloud-run-script');
    const lines = [BEGIN];
    for (let i = 0; i < blob.length; i += 60000) lines.push(blob.slice(i, i + 60000));
    lines.push(END);
    await new Promise((resolve) => process.stdout.write(lines.join('\n') + '\n', resolve));
    log('sealed report written');
    return;
  }

  const filed = await fileCards(problems, prior || [], { workKnown: work !== null && prior !== null, panel });
  log(`filed ${filed.length} fix cards: ${filed.map((p) => p.filed).join(', ') || 'none'}`);
  // When the newest morning digest went out: a previous run after it was never shown (carryUnshown).
  const digestSentAt = automated.filter((e) => /^Morning digest\b/i.test(e.subject)).reduce((m, e) => Math.max(m, e.at), 0) || null;
  const sent = await sendNote({ digestSentAt, prior: prior || [], problems, waiting, drafts, checked: { reports: reports.length, emails: automated.length, drafts: drafts.length }, unjudged: stats.panelShort + stats.verifyShort, capped: stats.capped, inboxChecked });
  log(sent === 'digest' ? 'findings will show in the next morning digest' : sent ? 'owner note emailed (digest handoff failed)' : 'no owner note sent');
}

if (require.main === module) {
  // Only a fixed-form message reaches the public log (an API error body could echo email text).
  main().catch((err) => { const m = String((err && err.message) || ''); log(`failed: ${/^gmail \d+ [\w.:]+(?: [A-Za-z_]+)*$/.test(m) ? m : (err && err.name) || 'error'}`); process.exit(1); });
}

module.exports = { bodyOf };
