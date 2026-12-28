#!/usr/bin/env node
/**
 * record-owner-answer.js (BRO-6266): save an answer the owner gave in a Claude
 * chat onto the card, through the same record path as the decision email's
 * answer page (recordAnswer in src/lib/owner-decision-link.js: the "Owner
 * decision" comment, the ANSWERED line, the label and the state). Without it
 * the emailer cannot see a chat answer and asks the owner again.
 *
 *   node scripts/record-owner-answer.js BRO-N --choice A|B|approve|reject|own|void --text "..." [--via "a chat with Claude"] [--check]
 *
 * Cloud sessions do not hold APPROVAL_HMAC_SECRET, so by default this checks
 * the card (prints the open question and its choices) and dispatches
 * record-owner-answer.yml, which runs this script with --execute in CI.
 * --check stops after the card check. Cards carrying a VISUAL-APPROVAL line are
 * refused unless --choice void (the change shipped another way, e.g. a VISUAL-OK
 * commit): approving a visual change ships it. BRO-8801: --choice approve is accepted too when the held change is
 * already on main (rebased commits count), and is then recorded as a Void. BRO-8462: a Void is refused while the
 * held branch still has a diff against origin/main (nothing shipped yet). The owner's tap on the email approves it; so does their plain yes in the chat, in which case the session lands the held change itself and then voids the ask. Exit 0 recorded (or already answered), 1 refused or
 * failed, 2 bad usage.
 */
'use strict';

const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help.js');
const link = require('../src/lib/owner-decision-link.js');

const USAGE = 'Usage: node scripts/record-owner-answer.js BRO-N --choice A|B|approve|reject|own|void --text "..." [--via "a chat with Claude"] [--check]';
const WORKFLOW = 'record-owner-answer.yml';
const MAX_VIA = 80;
// BRO-10105: git's words when a blobless checkout cannot download a file a proof needs.
const BLOB_FETCH_FAILED_RE = /promisor|could not fetch|unable to access|could not read from remote/i;

const ISSUE_QUERY = `query($id: String!) { issue(id: $id) {
  identifier title description url createdAt labels { nodes { name } } comments(first: 100, orderBy: createdAt) { nodes { body createdAt } } } }`;

// In CI the answer text comes from the dispatch payload, not argv or env, so it
// never appears in the public run log.
function eventInputs(file = process.env.GITHUB_EVENT_PATH) {
  if (!file) throw new Error('--inputs-from-event needs GITHUB_EVENT_PATH');
  return (JSON.parse(require('fs').readFileSync(file, 'utf8')).inputs) || {};
}

function parseArgs(argv, { readEvent = eventInputs } = {}) {
  const opts = { id: null, choice: null, text: '', via: 'a chat with Claude', execute: false, check: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--choice') opts.choice = argv[++i];
    else if (a === '--text') opts.text = argv[++i] || '';
    else if (a === '--via') opts.via = argv[++i] || '';
    else if (a === '--execute') opts.execute = true;
    else if (a === '--check') opts.check = true;
    else if (a === '--inputs-from-event') { const ev = readEvent(); opts.text = String(ev.text || ''); opts.via = String(ev.via || ''); }
    else if (!a.startsWith('-') && !opts.id) opts.id = a.toUpperCase();
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!opts.id || !link.ID_RE.test(opts.id)) throw new Error('First argument must be a card id like BRO-123');
  if (!opts.choice || !/^[A-Za-z]{1,10}$/.test(opts.choice)) throw new Error('--choice is required (a letter like A, approve, reject or own)');
  opts.choice = opts.choice.toLowerCase();
  opts.via = link.sanitizeAnswer(opts.via).replace(/\s+/g, ' ').slice(0, MAX_VIA) || 'a chat with Claude';
  if (opts.choice === 'own' && !link.sanitizeAnswer(opts.text)) throw new Error('--choice own needs --text with the owner\'s words');
  return opts;
}

const { AWAITING_OWNER_LABEL, WAITING_SINCE_COMMENT_RE } = require('./lib/owner-approval-channel.js');
const { findDecisionQuestion } = require('./lib/decision-card-parse.js');
function hasAwaitingOwnerLabel(issue) {
  return ((issue && issue.labels && issue.labels.nodes) || []).some((l) => l && l.name === AWAITING_OWNER_LABEL);
}
// The tag is a screenshot ask only when the visual gate's own "Waiting on your approval" post is on the card. A tag put
// there by hand or by another owner hold is a different question, and a Void must not close it.
function isScreenshotTagAsk(issue) {
  if (!hasAwaitingOwnerLabel(issue)) return false;
  return ((issue.comments && issue.comments.nodes) || []).some((c) => WAITING_SINCE_COMMENT_RE.test(link.unescapeMarkdown(String((c && c.body) || '')).trim()));
}
const LABEL_CLEAR_RE = /^OWNER ANSWER: [^\n]*closes the screenshot ask the visual gate tagged awaiting-owner/;

/** BRO-9330: close a tag-only ask. The comment first (it is what every owner surface reads), then the tag. */
async function clearLabelOnlyAsk(opts, client = require('./lib/linear-client')) {
  const words = link.sanitizeAnswer(opts.text || '').replace(/\s+/g, ' ').slice(0, 200);
  const what = 'answered';
  const body = `OWNER ANSWER: ${what}${words ? ` ("${words}")` : ''}, in ${opts.via}. This closes the screenshot ask the visual gate tagged awaiting-owner (BRO-9330).`;
  const q = `query($id: String!) { issue(id: $id) { id labels(first: 50) { nodes { id name } } comments(first: 50, orderBy: createdAt) { nodes { body } } } }`;
  const read = async () => { const d = await client.graphql(q, { id: opts.id }); if (!d || !d.issue) throw new Error(`${opts.id} not found`); return d.issue; };
  const issue = await read();
  if (!issue.labels.nodes.some((l) => l.name === AWAITING_OWNER_LABEL)) return { status: 'answered' };
  // Idempotent: a retry after a failed tag removal does not post a second answer.
  const recent = ((issue.comments && issue.comments.nodes) || []).map((c) => link.unescapeMarkdown(String(c.body || '')).trim());
  if (!recent.some((b) => LABEL_CLEAR_RE.test(b))) await client.createComment(issue.id, body);
  // Re-read the labels right before the write (the addLabelToIssue pattern), so a label added meanwhile survives.
  const now = await read();
  const keep = now.labels.nodes.filter((l) => l.name !== AWAITING_OWNER_LABEL).map((l) => l.id);
  if (keep.length !== now.labels.nodes.length) await client.updateIssue(now.id, { labelIds: keep });
  return { status: 'cleared' };
}

/**
 * The card's open decision and the choice key to record, or {error}.
 * Pure: takes the fetched issue.
 */
function resolveDecision(issue, requested, facts = {}) {
  if (!issue) return { error: 'card not found' };
  const visual = link.parseVisualApproval(issue.description);
  // BRO-8801: an owner yes (approve) on a visual card whose held change already shipped (rebased commits, so no
  // ancestry) is recorded as a Void: never an Approved marker, so the lander cannot ship the hold a second time.
  // Once the git facts are known, approve is judged exactly like a Void (same refusal texts); unknown facts (CI) keep the old refusal.
  const choice = requested === 'approve' && visual && typeof facts.holdSettled === 'boolean' ? 'void' : requested;
  // BRO-6411: void closes a visual ask whose change shipped another way. It never approves.
  // BRO-9330: a Void on an ask that is only the awaiting-owner tag (the visual gate's screenshot post: no DECISION NEEDED
  // line, no VISUAL-APPROVAL hold) was refused here, so the tag stayed and the owner was emailed after answering in a
  // project thread (BRO-9315, Dec 14 2026; CLAUDE.md section 5 tells sessions to Void held asks). It closes the tag now.
  if (choice === 'void' && !visual && isScreenshotTagAsk(issue) && !findDecisionQuestion(issue.description)) return { labelOnly: true, choiceKey: 'void' };
  if (choice === 'void' && !visual) return { error: 'void is only for a card with a visual ask (VISUAL-APPROVAL line) or an awaiting-owner screenshot ask' };
  // BRO-8462: a Void while the held change still has code main lacks is false ("shipped another way" when nothing
  // shipped). BRO-8451: the owner's chat "Yes" was saved as Void, the hold was then deleted and the owner asked again.
  // facts.holdSettled comes from git in main(): false = the hold still differs from main. Unknown (CI) is not refused.
  if (choice === 'void' && visual && facts.holdSettled === false) {
    const hold = visual.hold || 'visual-hold/<card>';
    if (facts.holdGone) return { error: `the owner's words read as a yes, but the held change on ${hold} is gone and nothing for ${issue.identifier} is on main since the ask, so Void ("shipped another way") would be false. Their yes in THIS chat is the approval: rebuild the change on a branch and land it yourself (land/${issue.identifier.toLowerCase()}-<slug>, follow the Land run to prod), then re-run with --choice void. Do not ask the owner again.` };
    return { error: facts.affirmative
      ? `the owner's words read as a yes, but the held change on ${hold} is not on main yet, so Void ("shipped another way") would be false. Their yes in THIS chat is the approval: ship it yourself (git fetch origin ${hold} && git push origin FETCH_HEAD:refs/heads/land/${issue.identifier.toLowerCase()}-visual, follow the Land run to prod), then re-run with --choice void. Never record a yes as Void before it lands.`
      : `the held change on ${hold} is not on main, so Void ("shipped another way") would be false. Land it first, or if it truly shipped as a different commit, delete the obsolete hold (git push origin :refs/heads/${hold}) and re-run.` };
  }
  if (visual && choice !== 'void') {
    return { error: 'this card holds a visual change on visual-hold/<card>. If the owner said yes/Approved in THIS chat, that is the approval: ship the held change yourself (git fetch origin visual-hold/<card> && git push origin FETCH_HEAD:refs/heads/land/<card>, follow the Land run), then re-run with --choice void. Never tell the owner to tap anything. No owner in the chat: wait for their tap on the email.' };
  }
  const decision = link.listOpenDecisions([issue])[0];
  if (!decision) return { error: 'the card has no open DECISION NEEDED question (already answered, or never asked)' };
  // The record and the choices always belong to the card's first question, so
  // a letter meant for a later question would be saved against the wrong one.
  const questions = link.markerLines(issue.description).filter((m) => !link.isPlaceholderQuestion(m.question));
  if (questions.length > 1) return { error: `the card has ${questions.length} DECISION NEEDED questions; answer it from the email so the answer is recorded against the right one`, decision };
  const keys = decision.choices.map((c) => c.key);
  if (choice !== 'own' && choice !== 'void' && !keys.includes(choice)) {
    return { error: `"${choice}" is not one of this card's choices: ${[...keys, 'own'].join(', ')}`, decision };
  }
  return { decision, choiceKey: choice };
}

/**
 * BRO-9061: is the hold still the change the card's signed patch covers? true / false when the whole range can be read
 * (patch id of main...hold vs the signed one); null when it cannot (no merge base), which the tip-only check in
 * landedSameChange then covers. A card with no signed patch cannot be bound: false.
 */
function holdBoundToSignedPatch(holdRef, signedPatch, deps = {}) {
  if (!signedPatch) return false;
  if (deps.holdBound) return deps.holdBound(holdRef, signedPatch);
  const va = require('./lib/visual-approval.js');
  try { const id = va.patchId('origin/main', holdRef, deps.cwd); return Boolean(id) && id === signedPatch; } catch (e) {
    if (/no merge base/i.test(String(e && (e.stderr || e.message)))) return null;
    throw e;
  }
}

/** BRO-8462: git facts for a Void: is the held change already on main (or gone)? Does the owner's quote read as a yes? */
async function voidFacts(issue, text, deps = {}) {
  const va = require('./lib/visual-approval.js');
  const stale = require('./lib/void-stale-hold.js');
  const { git = (a, o) => va.git(a, { timeout: 60 * 1000, ...o }), changeOnMain = va.changeOnMain, landedSameChange = va.landedSameChange, githubApi = stale.githubApi } = deps;
  const visual = link.parseVisualApproval(issue.description);
  const hold = visual.hold;
  if (!/^visual-hold\/[a-z0-9][a-z0-9-]{0,60}$/.test(String(hold || ''))) return { error: `the card names no valid hold branch (${hold})` };
  let affirmative = false;
  if (deps.forceAffirmative) affirmative = true;
  else try { affirmative = (await import('./lib/owner-reply-classifier.mjs')).classifyOwnerReply(String(text || '')) === 'approve'; } catch { /* wording only */ }
  const first = (e) => String(e && e.message || e).split('\n')[0];
  const since = Math.floor(askedSince(issue) / 1000);
  const askedOn = new Date(since * 1000).toISOString().slice(0, 10);
  // BRO-8863: every network git call is bounded (120 s) and killed with its whole process group on expiry, so a slow
  // fetch can neither hang the Void for 25+ minutes nor leave an orphan holding .git/shallow.lock. A test's git stub
  // (deps.git) stands in for the network calls too.
  const netGit = deps.netGit || (deps.git ? async (a) => deps.git(a) : (a) => require('./lib/bounded-git.js').gitBounded(a, {
    timeoutMs: /^ls-remote$/.test(a[0]) ? 30 * 1000 : 110 * 1000, // ls-remote + fetches + the fallback stay inside the CI job's 10-minute limit
    timeoutMessage: `the git fetch for the hold (asked ${askedOn}) is too slow to check locally; nothing was recorded. Check it on GitHub (compare main...${hold}) by hand`,
  }));
  // A depth-1 CI checkout has no history to search or merge-base with: deepen to 6 hours before the ask (request
  // rebases onto current main just before it asks; main takes ~1,400 commits a day, so two days took 5 minutes
  // and the job's limit is 5). Never make a full clone shallow. A hold forked earlier has no merge-base here, the
  // diff below throws, and the Void is refused with that reason (fails closed).
  let shallow = false;
  try { shallow = git(['rev-parse', '--is-shallow-repository']) === 'true'; } catch { /* not a repo: the fetch below fails closed */ }
  // BRO-8863: an ask older than two days is never deepened by date (25+ minutes on main): GitHub answers instead.
  const old = shallow && stale.isStaleAsk(since);
  // BRO-10105: blobless. The by-date deepen spent 107 s of its 110 s bound downloading file contents (4 s without them);
  // the local proofs below lazy-fetch the few blobs they read.
  const deepen = shallow && !old ? ['--no-tags', '--filter=blob:none', `--shallow-since=${new Date(va.shallowWindowStart(since) * 1000).toISOString()}`] : [];
  // BRO-10105: the GitHub answer for a hold this checkout cannot read. Only a yes is usable: a later edit hides a landed
  // change from it, so a no must never turn into "ship the hold again".
  const cannotConfirm = () => ({ error: `GitHub's compare cannot confirm ${hold} is on main (a later edit can hide a landed change); check main by hand before doing anything with the hold` });
  const viaGithub = async () => {
    let settled;
    if (!deps.forceAffirmative) settled = await stale.staleHoldSettled(hold, { githubApi, netGit, git });
    else {
      // BRO-9473: an approve is never judged by the unbound compare; it takes the signed-patch-bound read.
      await netGit(['fetch', '--quiet', '--no-tags', '--depth=2', 'origin', `+refs/heads/${hold}:refs/remotes/origin/${hold}`]);
      settled = await stale.approveHoldNoBase(hold, visual.patch, { githubApi, netGit, git, patchIdOfDiff: deps.patchIdOfDiff || va.patchIdOfDiff });
    }
    return settled;
  };
  // A deepen that still times out in a shallow checkout is answered by GitHub instead. Anything else rethrows.
  const timedOutShallow = (e) => {
    if (!(e && e.timedOut && deepen.length)) return false;
    console.error(`[record-owner-answer] ${first(e)}; asking GitHub instead`);
    return true;
  };
  try {
    // Gone from origin = nothing left to ship (the lander's holdSettled reads it the same way). But after an owner
    // yes (BRO-8451: the hold was deleted by a wrong cleanup) a Void would hide that the yes went nowhere: then
    // something naming the card must be on main since the ask.
    if (!(await netGit(['ls-remote', '--heads', 'origin', hold]))) {
      // BRO-8801: an approve never takes the weak "a main commit names the card" proof for a gone hold; that stays a Void-only call.
      if (deps.forceAffirmative) return { holdSettled: false, holdGone: true, affirmative };
      if (!affirmative) return { holdSettled: true, affirmative };
      let onMain;
      if (old) onMain = await stale.cardOnMainSince(issue.identifier, since, { githubApi });
      else {
        try {
          await netGit(['fetch', '--quiet', ...deepen, 'origin', 'main']);
          const named = new RegExp(`\\b${issue.identifier}(?![0-9])`, 'i');
          onMain = named.test(git(['log', 'origin/main', `--since=@${since}`, '--format=%s%n%b']));
        } catch (e) {
          if (!timedOutShallow(e)) throw e;
          onMain = await stale.cardOnMainSince(issue.identifier, since, { githubApi });
        }
      }
      return { holdSettled: onMain, holdGone: !onMain, affirmative };
    }
    // BRO-8863: old ask on a shallow clone: GitHub's compare says whether the hold still differs from main.
    if (old && !deps.forceAffirmative) return { holdSettled: await stale.staleHoldSettled(hold, { githubApi, netGit, git }), affirmative };
    if (old) return { holdSettled: await viaGithub(), affirmative };
    // BRO-8849: never fetch the hold WITH --shallow-since. A hold forked before the window drags its whole side of
    // history in (probed: main + hold at 16 hours ran past 280 s; the hold alone at depth 2 takes 16 s), which is what
    // cancelled three CI runs at the job's 5-minute limit. Main gets the window; the hold gets one parent (depth 2),
    // enough for changeOnMain to read the hold's own change when it shares no history with main.
    if (deepen.length) {
      try {
        await netGit(['fetch', '--quiet', ...deepen, 'origin', 'main']);
        await netGit(['fetch', '--quiet', '--no-tags', '--depth=2', 'origin', `+refs/heads/${hold}:refs/remotes/origin/${hold}`]);
      } catch (e) {
        if (!timedOutShallow(e)) throw e;
        return (await viaGithub()) ? { holdSettled: true, affirmative } : cannotConfirm();
      }
    } else {
      await netGit(['fetch', '--quiet', 'origin', 'main', `+refs/heads/${hold}:refs/remotes/origin/${hold}`]);
    }
  } catch (e) { return { error: first(e) }; }
  // Landed already (land.yml rebases, so the hold keeps its own commits): the change itself must be in main.
  try {
    let settled;
    try { settled = changeOnMain(`origin/${hold}`, undefined, undefined, { allowNoBase: !deps.forceAffirmative }); } catch (e) { // approve: no tip-only proof
      // BRO-9473: an approve on a hold forked before the window has no merge base. Read it via GitHub's merge base, bound to the signed patch.
      if (!deps.forceAffirmative || !/no merge base/i.test(String(e && (e.stderr || e.message)))) throw e;
      settled = await stale.approveHoldNoBase(hold, visual.patch, { githubApi, netGit, git, patchIdOfDiff: deps.patchIdOfDiff || va.patchIdOfDiff });
    }
    // Shipped as its own commit and edited since: the reverse-apply above cannot say so, an identical named commit can.
    // BRO-9061: this second proof is bound to the card's signed patch. When the whole range is readable, the hold must still
    // BE the signed change (a hold re-pushed with other edits is not what the owner was asked about); when it is not (no merge
    // base), landedSameChange accepts only a tip that is itself the signed patch.
    let unread = null; // a proof that could not be read (a lazy blob fetch failed), as opposed to one that said no
    if (!settled) {
      try {
        const bound = holdBoundToSignedPatch(`origin/${hold}`, visual.patch, deps);
        if (bound !== false) settled = landedSameChange(`origin/${hold}`, issue.identifier, since, undefined, undefined, { signedPatch: visual.patch || null });
      } catch (e) { if (BLOB_FETCH_FAILED_RE.test(`${e && e.stderr} ${e && e.message}`) || (e && e.code === 'ETIMEDOUT')) unread = e; }
    }
    // BRO-9085: a hold forked before the shallow window shares no merge base with the deepened main, so every local proof
    // above fails closed and says "not on main" for a change that is. Without a merge base, GitHub's compare decides.
    // Not on the approve path: compare is not bound to the card's signed patch, and a wrong true would drop the owner's yes.
    if (!settled && shallow && !deps.forceAffirmative) {
      let hasBase = true;
      try { hasBase = Boolean(String(git(['merge-base', 'origin/main', `origin/${hold}`]) || '').trim()); } catch { hasBase = false; }
      if (!hasBase) {
        try { settled = await stale.staleHoldSettled(hold, { githubApi, netGit, git }); } catch (e) { console.error(`[record-owner-answer] GitHub compare unavailable for ${hold}: ${e && e.message}`); }
        if (settled) return { holdSettled: true, affirmative };
      }
    }
    if (!settled && shallow && unread) return { error: `a proof could not be read (${first(unread)})` };
    return { holdSettled: settled, affirmative };
  } catch (e) { return { error: first(e) }; }
}

/**
 * BRO-8462: resolveDecision plus, for a visual Void, the git facts it needs. Both the session check and the CI
 * --execute run go through here, so neither can record a Void the other would refuse. `deps` is for tests.
 */
async function decide(issue, choice, text, deps) {
  // BRO-8801: approve gets the same git proof; its words are forced affirmative so a gone hold needs the card on main.
  const facts = (choice === 'void' || choice === 'approve') && issue && link.parseVisualApproval(issue.description) ? await voidFacts(issue, text, { ...deps, forceAffirmative: choice === 'approve' }) : {};
  if (facts.error) return { error: `could not check the held change against main (${facts.error}); a Void is only recorded once that check passes.` };
  return resolveDecision(issue, choice, facts);
}

/** When the latest ask was made (ms): the newest "Asked the owner" comment, else the card's creation. */
function askedSince(issue) {
  const asks = ((issue.comments && issue.comments.nodes) || []).filter((c) => /^Asked the owner to look at/.test(link.unescapeMarkdown(c.body || '').trim()))
    .map((c) => new Date(c.createdAt).getTime()).filter(Number.isFinite);
  return asks.length ? Math.max(...asks) : (new Date(issue.createdAt).getTime() || 0);
}

async function fetchIssue(id) {
  const linear = require('./lib/linear-client');
  // BRO-8947: bounded, so a stuck Linear call cannot hang the answer for minutes.
  const data = await withTimeout(linear.graphql(ISSUE_QUERY, { id }), 45 * 1000, `reading ${id} from Linear`);
  return data && data.issue;
}

function withTimeout(promise, ms, what) {
  let t;
  const limit = new Promise((_, reject) => { t = setTimeout(() => reject(new Error(`timed out after ${ms / 1000}s ${what}`)), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(t));
}

function describe(decision) {
  return `${decision.identifier}: "${decision.question}"\n  choices: ${decision.choices.map((c) => `${c.key} (${c.label})`).join(', ')}, own`;
}

async function execute(opts) {
  const secret = process.env.APPROVAL_HMAC_SECRET;
  if (!secret) { console.error('[record-owner-answer] APPROVAL_HMAC_SECRET is not set (this mode runs in CI)'); return 1; }
  const linear = require('./lib/linear-client');
  // BRO-8462: the same Void check as the session runs, here too, so a direct dispatch (or a hold that moved after
  // the session's check) cannot close an unshipped visual ask.
  const r = await decide(await fetchIssue(opts.id), opts.choice, opts.text);
  if (r.error) { console.error(`[record-owner-answer] refused: ${r.error}`); return 1; }
  if (r.labelOnly) { console.log(`[record-owner-answer] ${opts.id}: ${(await clearLabelOnlyAsk(opts)).status} (tag-only ask)`); return 0; }
  // Public log: card id and choice key only, never the question or the owner's words.
  console.log(`[record-owner-answer] ${opts.id}: recording choice ${r.choiceKey}`);
  // The run that wrote it, so a chat answer can always be traced to its dispatch.
  const run = process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null;
  const via = run ? `${opts.via} (recorded by ${run}${process.env.GITHUB_ACTOR ? `, dispatched by ${process.env.GITHUB_ACTOR}` : ''})` : opts.via;
  const out = await link.recordAnswer({ graphql: linear.graphql, id: opts.id, hash: r.decision.hash, secret, choiceKey: r.choiceKey, allowVoid: true, text: opts.text, via });
  console.log(`[record-owner-answer] ${opts.id}: ${out.status}`);
  // BRO-9061: 'answered' means an earlier answer already stood. If it is a different kind than the one asked for
  // (a Void that lost to an email Approve), say so and fail rather than report success.
  if (out.status === 'answered') {
    const label = r.choiceKey === 'void' ? link.VOID_LABEL : r.choiceKey === 'own' ? 'Own words' : ((r.decision.choices || []).find((c) => c.key === r.choiceKey) || {}).label;
    const want = label && link.summarizeAnswerComment(link.buildAnswerComment({ choiceLabel: label, text: '', ref: 'x' })).split('\n')[0].trim();
    if (want && out.recorded && !String(out.recorded).trim().startsWith(want)) {
      console.error(`[record-owner-answer] ${opts.id}: an earlier, different answer already stands, so this ${opts.choice} was not recorded`);
      return 1;
    }
  }
  return out.status === 'recorded' || out.status === 'answered' ? 0 : 1;
}

async function main(argv = process.argv.slice(2)) {
  if (hasHelpFlag(argv)) { console.log(USAGE); return 0; }
  let opts;
  try { opts = parseArgs(argv); } catch (e) { console.error(`${e.message}\n${USAGE}`); return 2; }
  if (opts.execute) return execute(opts);

  // Check the card first, so a wrong card or a letter from a different question fails here.
  let r;
  try {
    r = await decide(await fetchIssue(opts.id), opts.choice, opts.text);
  } catch (e) { console.error(`[record-owner-answer] could not read the card: ${e.message}`); return 1; }
  if (r.decision) console.log(describe(r.decision));
  if (r.error) { console.error(`[record-owner-answer] refused: ${r.error}`); return 1; }
  if (r.labelOnly) console.log(`${opts.id}: open ask is the awaiting-owner tag only (no DECISION NEEDED line); the answer closes it here, no signing secret needed`);
  if (opts.check) return 0;
  if (r.labelOnly) {
    try { console.log(`[record-owner-answer] ${opts.id}: ${(await clearLabelOnlyAsk(opts)).status}`); return 0; } catch (e) { console.error(`[record-owner-answer] could not close the tag-only ask: ${e.message}`); return 1; }
  }
  const dispatch = require('./cloud-dispatch.js');
  let code;
  try {
    code = await dispatch.main([WORKFLOW, '-f', `issue=${opts.id}`, '-f', `choice=${opts.choice}`, '-f', `text=${opts.text}`, '-f', `via=${opts.via}`, '--wait', '--timeout=15']);
  } catch (e) { console.error(`[record-owner-answer] dispatch failed: ${e.message}`); code = 1; }
  if (code === 0) return 0;
  // BRO-8947: the dispatch is the normal path (the signing secret lives in CI). Where this machine holds the secret
  // too, record through the same recordAnswer the workflow uses, so the hash check, the ANSWERED rewrite and the
  // canonical "Owner decision (answered by the owner ...)" comment are all written. A bare comment would half-record it.
  if (process.env.APPROVAL_HMAC_SECRET) {
    console.error('[record-owner-answer] dispatch did not complete; recording directly (this machine holds the signing secret)');
    return execute(opts);
  }
  console.error('[record-owner-answer] dispatch did not complete and this machine has no APPROVAL_HMAC_SECRET, so nothing was recorded. Re-run, or dispatch record-owner-answer.yml by hand.');
  return code;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (err) => { console.error(`[${path.basename(__filename)}] ${err.stack || err.message}`); process.exitCode = 1; });
}

module.exports = { clearLabelOnlyAsk, holdBoundToSignedPatch, main, execute, withTimeout, decide, parseArgs, resolveDecision, voidFacts, WORKFLOW };
