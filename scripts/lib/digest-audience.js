/**
 * digest-audience.js — who does a health-check row actually affect?
 *
 * Owner feedback 2026-09-24 on the morning digest: "Clearly our site is not a
 * strong system, very brittle ... if I get updates like this every morning!"
 * The email led with 5 red "site errors", but every one except a catalogue gap
 * was the automation fleet monitoring ITSELF (CI red streak, push retries,
 * autofix throughput, worktree GC, dispatch ledgers, cmux). Visitors never see
 * those and the owner cannot act on them.
 *
 * This pure classifier splits health rows into:
 *   'visitors' — something a site visitor could notice: pages, deploys, show
 *                data, reviews/scores arriving, data freshness, SEO, email to
 *                subscribers.
 *   'internal' — the automation's own machinery (CI, dispatch, cards, logs).
 *
 * FAIL-SAFE: anything not explicitly listed as internal is 'visitors'. A new
 * or renamed check must never be silently demoted out of the owner's view;
 * the cost of a wrong 'visitors' is one noisy line, the cost of a wrong
 * 'internal' is a hidden outage.
 *
 * The row name's category is the text before the first ':' (the same split
 * renderHealthScoreboard uses), or the whole name when there is no colon.
 */
'use strict';

// Categories whose every check is about the automation fleet itself.
const INTERNAL_CATEGORIES = new Set([
  'Main',               // main-branch CI red streak / green rate (deploys are measured separately by "Deploy:")
  'Push-retry deadman', // git push retry failures across worker branches
  'Autofix',            // autofix throughput, canary, jobs-succeeding
  'Infra',              // worktree GC log, notion-schedule coupling
  'Backlog forecast',   // BRO-8949: recovery backlogs that will not finish in 14 days (agent work)
  'Memory sync',        // Mac memory-dir conflict copies (BRO-8840): agent work, never visitor-facing
  'Infra-review',       // review-gate telemetry
  'Skeptic review',     // skeptic-review gate telemetry (BRO-7843)
  'Stuck work',         // paused / orphaned Linear+Notion cards
  'Dispatch',           // "Dispatch: board targeting" (folded in by send-morning-digest.js)
  'Dispatch outcomes',  // dispatch ledger abandoned jobs
  'Dispatch health',    // dead-launch rate
  'Headless dispatch',  // headless job success rate
  'cmux socket',        // terminal multiplexer reachability
  'Digest',             // this email's own content-invariant check
  'Alert Router',       // alert auto-dispatch deadman
  'Codex runner',       // unattended Codex card runner landing cards (BRO-5287)
  'Workflow coverage',  // workflows that never ran (CI hygiene)
  'Improvement',        // root-cause share / recurring classes: how we fix things, not the site (BRO-7132)
]);

// Individual checks whose category is otherwise visitor-facing ("Data:",
// "Push:") but which are about the work queue, not the site.
const INTERNAL_CHECK_NAMES = new Set([
  'Data: undispatchable backlog cards',
  'Data: undispatchable Linear backlog cards',
  'Data: armed-but-vacuous backlog cards',
  'Data: Linear card-verifiability report stale',
  'Data: cards the drain cannot finish unattended',
  'Push: Git Data API fallback usage (24h)',
  'Data: review coverage holes',
]);

// "Cron failed: X" / "Workflow repeat-failure: X" / "Cron: X" name a GitHub
// workflow. Only workflows that do CI, repo plumbing or agent bookkeeping are
// internal; every data/scrape/deploy/email workflow stays 'visitors' (and any
// workflow not listed here defaults to 'visitors').
const INTERNAL_WORKFLOWS = new Set([
  'Test Suite', 'Land', 'Autonomous Merge', 'Dependabot PR Cards',
  'Check Direct Push To Main', 'Check Push Ledger', 'Check Linear Drain Health',
  'Guard — No Orphan Commit', 'Diagnose Shallow Fetch', 'Diag — push-with-retry fetch timing',
  'Mirror to GitLab', 'Mirror Core Data to GitLab', 'Mirror Review Texts to GitLab', 'Rotate GitLab Mirror Token',
  'Get GPT-4 Plan Review',
  'Investigate Alert', 'Execute Approved Fix', 'Card Verifiability Audit', 'Check Arm Yield',
  'Drain Not-Attempted Backlog', 'Monitor Scheduled Email Count', 'Audit Time-Bomb Tests',
  'Secret Scan (gitleaks)', 'Stage Latency Log Rotation', 'Sentry Auto-Triage',
  // BRO-6983: manual-dispatch (workflow_dispatch only) show-id migration for the BRO-4315 batches. A red run
  // is an operator retry on a migration, never something a visitor sees; the card (BRO-4315) owns it.
  'Rename Show IDs',
]);

// BRO-10400: rows that announce something the automation did on its own. There
// is nothing to fix, so they are told as one FYI line: never a problem in the
// email, never a work card. A check that needs a person must not be listed here.
const RECEIPT_CHECK_NAMES = new Set([
  'Data: national tours added automatically',
  'Data: closed national tours reopened automatically',
]);

function isReceiptRow(row) {
  return RECEIPT_CHECK_NAMES.has(String((row && typeof row === 'object' ? row.name : row) || '').trim());
}

const WORKFLOW_ROW_RE = /^(?:Cron failed|Workflow repeat-failure|Cron):\s*(.+)$/;

function categoryOf(name) {
  const s = String(name || '').trim();
  const i = s.indexOf(':');
  return (i === -1 ? s : s.slice(0, i)).trim();
}

/**
 * @param {string|{name?: string}} row - a health row or its name
 * @returns {'visitors'|'internal'}
 */
function classifyHealthCheck(row) {
  const name = String((row && typeof row === 'object' ? row.name : row) || '').trim();
  if (!name) return 'visitors';
  const wf = WORKFLOW_ROW_RE.exec(name);
  if (wf) {
    // BRO-3178 adds " / job / step" to repeat-failure names. Audience is
    // still determined by the workflow, including for stored string rows.
    const workflow = name.startsWith('Workflow repeat-failure:')
      ? wf[1].replace(/ \/ .+ \/ .+$/, '').trim()
      : wf[1].trim();
    return INTERNAL_WORKFLOWS.has(workflow) ? 'internal' : 'visitors';
  }
  if (INTERNAL_CHECK_NAMES.has(name)) return 'internal';
  // Unmeasurable-here variants ("Dispatch health: dead-launch rate
  // (unmeasurable here)") share the category, so the category test covers them.
  return INTERNAL_CATEGORIES.has(categoryOf(name)) ? 'internal' : 'visitors';
}

/**
 * Split a health snapshot's errors/warns by audience. Bare-string rows are
 * tolerated (older snapshots) and normalised to {name}. Receipt rows
 * (isReceiptRow) are not problems and come back under `receipts`.
 */
function splitHealthByAudience(health) {
  const out = {
    visitors: { errors: [], warns: [] },
    internal: { errors: [], warns: [] },
    receipts: [],
  };
  if (!health) return out;
  for (const kind of ['errors', 'warns']) {
    for (const r of Array.isArray(health[kind]) ? health[kind] : []) {
      if (!r) continue;
      const row = typeof r === 'string' ? { name: r } : r;
      if (isReceiptRow(row)) out.receipts.push(row);
      else out[classifyHealthCheck(row)][kind].push(row);
    }
  }
  return out;
}

module.exports = {
  classifyHealthCheck,
  splitHealthByAudience,
  isReceiptRow,
  RECEIPT_CHECK_NAMES,
  categoryOf,
  INTERNAL_CATEGORIES,
  INTERNAL_CHECK_NAMES,
  INTERNAL_WORKFLOWS,
};
