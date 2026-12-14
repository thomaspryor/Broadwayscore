#!/usr/bin/env node
'use strict';
/**
 * inbox-review.js (BRO-9308): read every automated email the owner got (and every reply
 * draft waiting for him) the way he would, and turn each problem into a fix card for the
 * script that wrote it. Rules and decisions: scripts/lib/inbox-review.js.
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
const path = require('path');
const { execFileSync } = require('child_process'); // call-sheet-rows only
const R = require('./lib/inbox-review');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { isTerminalStateType } = require('./lib/linear-state-types');
const { castVote } = require('./lib/model-vote');
const stats = { panelShort: 0, capped: [] }; // emails the panel could not judge; lists cut at their read cap

const REPO = path.join(__dirname, '..');
const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = /^--([\w-]+)(?:=(.*))?$/.exec(a);
  return m ? [m[1], m[2] === undefined ? true : m[2]] : [a, true];
}));
const HOURS = Number(args.hours || 26); // a daily run with a little overlap; each email is judged about once
const MAX_USD = Number(args['max-usd'] || 3);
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
const bodyOf = (m) => { const n = normalizeGmailMessage(m); return n.html && !/\n/.test(n.text || '') ? R.htmlToLines(n.html) : n.text; };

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

/**
 * Reply drafts to readers waiting in the owner's drafts folder. Only drafts that answer a site
 * message (a Formspree or broadwayscorecard.com email in the thread) or that talk about the site
 * count: his personal drafts never go to the models.
 */
async function readerDrafts(token, ownerAddrs) {
  const r = await gget(token, `${API}/drafts?maxResults=40`);
  let sawOld = false;
  const out = [];
  for (const d of r.drafts || []) {
    const full = await gget(token, `${API}/drafts/${d.id}?format=full`);
    const m = full.message || {};
    const at = Number(m.internalDate || 0);
    if (Date.now() - at > 7 * 86400e3) { sawOld = true; continue; } // old drafts are not news
    const addrs = header(m, 'To').split(',').map((x) => x.replace(/^.*<|>.*$/g, '').trim().toLowerCase()).filter(Boolean);
    if (!addrs.length || addrs.some((a) => ownerAddrs.has(a) || /@broadwayscorecard\.com$/.test(a))) continue;
    let threaded = null;
    let siteThread = false;
    try {
      const t = await gget(token, `${API}/threads/${m.threadId}?format=metadata&metadataHeaders=From`);
      const msgs = (t.messages || []).filter((x) => !(x.labelIds || []).includes('DRAFT'));
      threaded = msgs.length > 0;
      siteThread = msgs.some((x) => /formspree|broadwayscorecard\.com/i.test(header(x, 'From')));
    } catch { threaded = null; }
    const body = bodyOf(m);
    if (!siteThread && !/scorecard/i.test(R.ownWords(body))) continue;
    out.push({ id: d.id, threadId: m.threadId, subject: header(m, 'Subject'), body, at, kind: 'reader-draft', to: addrs[0], threaded });
  }
  // Capped only if more drafts exist and none of the 40 read was old (else the rest are older still).
  if (r.nextPageToken && !sawOld) stats.capped.push('reply drafts');
  return out;
}

/** Inbox threads from real people the owner has not answered (last 7 days). */
async function inboxThreads(token) {
  const r = await gget(token, `${API}/threads?maxResults=40&q=${encodeURIComponent('in:inbox newer_than:7d category:primary -from:broadwayscorecard.com')}`);
  if (r.nextPageToken) stats.capped.push('inbox threads');
  const out = [];
  for (const t0 of r.threads || []) {
    const t = await gget(token, `${API}/threads/${t0.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`);
    const msgs = t.messages || [];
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
      hasDraft: msgs.some((m) => (m.labelIds || []).includes('DRAFT')),
      automated: R.isAutomated(header(firstIn, 'From')),
    });
  }
  return out.filter((t) => !t.hasDraft);
}

// ── Live facts ──────────────────────────────────────────────────────────────

async function liveShows() {
  try {
    const res = await fetch('https://broadwayscorecard.com/data/mobile-shows.json', { signal: AbortSignal.timeout(20000) });
    const j = await res.json();
    return Array.isArray(j.shows) ? j.shows : [];
  } catch { return []; }
}

function openDecisionCount() {
  try {
    const rows = JSON.parse(execFileSync('node', [path.join(REPO, 'scripts', 'call-sheet-rows.js'), '--json'], { cwd: REPO, encoding: 'utf8', timeout: 90000, stdio: ['ignore', 'pipe', 'pipe'] }));
    return Array.isArray(rows) ? rows.length : null;
  } catch { return null; }
}

async function cardStates(emails) {
  const ids = new Set();
  for (const e of emails) if (/decision|waiting on you|for you/i.test(e.subject)) for (const id of `${e.subject}\n${e.body}`.match(/\bBRO-\d+\b/g) || []) ids.add(id);
  const out = {};
  if (!ids.size || !process.env.LINEAR_API_KEY) return out;
  const { getIssue } = require('./lib/linear-client');
  for (const id of [...ids].slice(0, 30)) {
    try { const i = await getIssue(id); if (i && i.state) out[id] = { type: i.state.type, completedAt: i.completedAt || null, canceledAt: i.canceledAt || null }; } catch { /* unknown stays unknown */ }
  }
  return out;
}

// ── Review ──────────────────────────────────────────────────────────────────

async function review(emails, { facts, panel }) {
  const guidelines = (() => { try { return fs.readFileSync(path.join(REPO, 'docs', 'owner-email-guidelines.md'), 'utf8'); } catch { return ''; } })();
  const subjects = emails.map((e) => (e.kind === 'reader-draft' ? '(reply draft)' : `${new Date(e.at).toISOString().slice(0, 16)}Z ${e.subject}`));
  const factsNote = [
    typeof facts.openDecisions === 'number' ? `- Open owner decisions right now: ${facts.openDecisions}` : '',
    '- Show pages get most traffic around opening night; a drop in the weeks after an opening is normal.',
    '- Review disputes are settled by a model vote, never by the owner.',
    '- Em dashes are fine in emails to Tom (his own rule); never flag them there.',
  ].filter(Boolean).join('\n');
  // Six emails at a time: one at a time took over 20 minutes for 50 emails (first sealed run, Dec 14).
  // The pool starts them in order, so reply drafts (listed first) are still judged before the spend cap bites.
  const reviewed = new Array(emails.length);
  let next = 0;
  const worker = async () => { for (let i = next++; i < emails.length; i = next++) reviewed[i] = await judge(emails[i], i); };
  await Promise.all(Array.from({ length: Math.min(6, emails.length) }, worker));
  return reviewed;

  async function judge(email, i) {
    const generator = R.generatorFor(email);
    const det = [
      ...R.deterministicChecks(email),
      ...R.checkScoreClaims(email, facts.shows),
      ...R.checkDecisionFacts(email, facts),
    ];
    let pan = [];
    if (panel && panel.voters.length >= 2) {
      const prompt = R.buildPanelPrompt(email, { guidelines, otherSubjects: subjects.filter((_, j) => j !== i), factsNote });
      const votes = (await castVote(panel.voters, prompt, R.parsePanelAnswer)).map((v) => ({ model: v.model, findings: v.verdict }));
      const answered = votes.filter((v) => Array.isArray(v.findings)).length;
      if (answered < 2) stats.panelShort += 1;
      pan = R.mergePanel(votes, { quorum: 2 });
    }
    const seen = new Set(det.map((f) => f.rule));
    const findings = [...det, ...pan.filter((f) => !seen.has(f.rule))];
    return { email, generator, findings };
  }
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

async function fileCards(groups, prior) {
  const { createLinearIssue } = require('./lib/linear-issue-create');
  const filed = [];
  let failed = 0;
  // Never more than MAX_CARDS of these open at once: workers have other work.
  const open = prior.filter((i) => !isTerminalStateType(i.state && i.state.type)).length;
  for (const g of groups) {
    if (filed.length + open >= MAX_CARDS) break;
    const d = R.filingDecision(prior, g.key);
    if (!d.file) continue;
    const card = R.cardFor(g, { cameBack: d.cameBack });
    try {
      // No conditionKey: it reopens a recently Done card, which skips filingDecision's cooldown and give-up.
      // The key line in the description is what filingDecision matches on.
      const { issue } = await quiet(() => createLinearIssue({ title: card.title, description: card.notes, dispatch: true, source: 'inbox-review',
        noVerify: 'the daily inbox reviewer re-reads every email and files a new card if this comes back' }));
      filed.push({ id: issue.identifier, group: g });
    } catch (err) {
      if (err && err.code === 'NEAR_DUPLICATE_OPEN') continue; // already being fixed under another card
      failed += 1; // never log err.message: it can carry the card text
    }
  }
  if (failed) log(`${failed} fix cards could not be filed`);
  return { filed, failed };
}

const age = (ms) => { const h = Math.round((Date.now() - ms) / 3600e3); return h < 48 ? `${h} hours` : `${Math.round(h / 24)} days`; };

async function sendNote({ prior, filed, waiting, drafts, checked, unjudged, capped, inboxChecked }) {
  const fixed = prior.filter((i) => i.state && i.state.type === 'completed' && i.completedAt && Date.now() - Date.parse(i.completedAt) < 24 * 3600e3).map((i) => R.fixedLine(i.title));
  const note = R.ownerNote({
    checked, unjudged, capped, inboxChecked,
    found: filed.map((f) => R.foundLine(f.group)),
    fixed,
    waiting: waiting.map((t) => ({ url: `https://mail.google.com/mail/u/0/#inbox/${t.id}`, from: t.from.replace(/\s*<.*$/, '').replace(/"/g, ''), subject: t.subject, age: age(t.lastAt) })),
    drafts: drafts.map((d) => ({ url: 'https://mail.google.com/mail/u/0/#drafts', to: d.to.replace(/@.*/, '') })),
  });
  if (!process.env.OWNER_EMAIL) { log('OWNER_EMAIL missing, no note'); return false; }
  const { sendOwnerEmail } = require('./lib/owner-email-send');
  await sendOwnerEmail({ subject: note.subject, html: note.html, to: process.env.OWNER_EMAIL, keyPrefix: 'inbox-review', weekKey: new Date().toISOString().slice(0, 10) });
  return true;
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
    const reviewed = await review(emails, { facts: { shows: await liveShows() }, panel });
    console.log(JSON.stringify(reviewed.map((r) => ({ subject: r.email.subject, generator: r.generator.key, findings: r.findings })), null, 2));
    return;
  }

  const tok = await accessToken(process.env, fetch);
  if (!tok.token) { log(`no Gmail access (${tok.reason})`); process.exit(1); }
  const ownerAddrs = new Set([process.env.OWNER_EMAIL, ...(process.env.OWNER_EXTRA_EMAILS || '').split(',')].filter(Boolean).map((s) => s.trim().toLowerCase()));

  const automated = await automatedEmails(tok.token);
  const drafts = await readerDrafts(tok.token, ownerAddrs);
  // The unanswered-mail check is a bonus: if Gmail refuses it, the email review still runs and the note says so.
  let threads = [];
  let inboxChecked = true;
  try { threads = await inboxThreads(tok.token); } catch (err) {
    inboxChecked = false;
    const m = String((err && err.message) || '');
    log(`inbox threads not read: ${/^gmail \d+ [\w.:]+(?: [A-Za-z_]+)*$/.test(m) ? m : (err && err.name) || 'error'}`);
  }
  log(`read ${automated.length} automated emails, ${drafts.length} reply drafts, ${threads.length} inbox threads${stats.capped.length ? `; capped: ${stats.capped.join(', ')}` : ''}`);
  // The morning digest alone goes out every day: zero means the Gmail query or token broke, not a quiet day.
  if (!automated.length) { log('no automated email found in the window; the Gmail read is broken'); process.exit(1); }
  if (!panel || panel.voters.length < 2) { log('fewer than 2 model keys; the panel cannot judge'); process.exit(1); }

  const facts = { shows: await liveShows(), openDecisions: openDecisionCount(), cardStates: await cardStates(automated) };
  // Drafts first: they go out in the owner's name, so they are judged before any spend cap bites.
  const reviewed = await review([...drafts, ...automated], { facts, panel });
  const groups = R.groupRootCauses(reviewed);
  const waiting = await needsReply(threads, panel);
  log(`${reviewed.filter((r) => r.findings.length).length} emails with problems, ${groups.length} root causes, ${waiting.length} threads waiting on a reply, ${stats.panelShort} emails the panel could not judge, spend $${panel ? panel.totalUsd().toFixed(2) : '0.00'}`);

  if (DRY) {
    const report = {
      at: new Date().toISOString(), hours: HOURS, inboxChecked, capped: stats.capped, unjudged: stats.panelShort,
      emails: reviewed.map((r) => ({ subject: r.email.subject, at: new Date(r.email.at).toISOString(), kind: r.email.kind, generator: r.generator.key, findings: r.findings })),
      rootCauses: groups.map((g) => ({ key: g.key, label: g.generator.label, rule: g.rule, count: g.examples.length, card: R.cardFor(g).title })),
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

  const prior = await priorCards();
  const { filed } = await fileCards(groups, prior);
  log(`filed ${filed.length} fix cards: ${filed.map((f) => f.id).join(', ') || 'none'}`);
  const sent = await sendNote({ prior, filed, waiting, drafts, checked: { emails: automated.length, drafts: drafts.length }, unjudged: stats.panelShort, capped: stats.capped, inboxChecked });
  log(sent ? 'owner note sent' : 'no owner note sent');
}

if (require.main === module) {
  // Only a fixed-form message reaches the public log (an API error body could echo email text).
  main().catch((err) => { const m = String((err && err.message) || ''); log(`failed: ${/^gmail \d+ [\w.:]+(?: [A-Za-z_]+)*$/.test(m) ? m : (err && err.name) || 'error'}`); process.exit(1); });
}

module.exports = { bodyOf };
