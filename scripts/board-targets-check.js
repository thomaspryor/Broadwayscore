#!/usr/bin/env node
/**
 * board-targets-check.js (BRO-8799, BRO-8774 step 6): today's board numbers against the targets
 * in scripts/lib/board-numbers.js (BOARD_TARGETS), each with today's value, target and date.
 *
 *   node scripts/board-targets-check.js                 # print the targets (advisory, exit 0)
 *   node scripts/board-targets-check.js --strict        # exit 1 on a missed target past its date, 3 on UNKNOWN
 *   node scripts/board-targets-check.js --json          # the full result as JSON
 *   node scripts/board-targets-check.js --record        # append tonight's row to the ledger (nightly job)
 *   node scripts/board-targets-check.js --record --escalate
 *        # and, after two missed nights in a row past a target date, reopen BRO-8774 with the numbers
 *
 * Ledger: data/audit/board-targets.jsonl. Its first row is the 2026-12-05 baseline (open 488).
 * Kill switch for --escalate: BOARD_TARGETS_ESCALATE_DISABLED=1.
 * Exit: 0 ok | 1 --strict and a target missed | 2 bad usage | 3 --strict and a value unknown.
 */
'use strict';
const path = require('path');
const { execFileSync } = require('child_process');
const { hasHelpFlag } = require('./lib/cli-help.js');
const bt = require('./lib/board-targets.js');

const USAGE = 'Usage: node scripts/board-targets-check.js [--strict] [--json] [--record [--escalate]] [--ledger=FILE]';
const KNOWN = new Set(['--strict', '--json', '--record', '--escalate']);

const { readLedger, appendLedger, DEFAULT_LEDGER } = bt;

function escalationComment(result, targets) {
  const rows = result.rows.filter((r) => targets.includes(r.key));
  return [
    `### ${bt.ESCALATION_MARKER} (${result.date}, BRO-8799 standing check)`,
    ...rows.map((r) => `- ${r.label}: ${r.value}${r.unit} on ${result.date}, target ${r.op} ${r.limit}${r.unit} by ${r.by}`),
    '',
    'Full table:',
    '```',
    ...bt.renderLines(result),
    '```',
    'Reopened automatically by scripts/board-targets-check.js --escalate. Ledger: data/audit/board-targets.jsonl.',
  ].join('\n');
}

/**
 * Reopen BRO-8774 (when closed) and comment the numbers, through linear-brain.js so its guards apply.
 *   - Tonight's comment already on the card (the ledger's "escalated" row can be lost with a failed
 *     push, the card's own comments cannot): only make sure the card is open. linear-brain posts the
 *     comment before it moves the state, so a failed state move must not be skipped on the rerun.
 *   - `continuing` (the same miss was escalated last night): comment only if the card was closed
 *     again; an open card already carries the numbers, one comment per streak is enough.
 */
async function escalate(result, targets, { graphql, continuing = false, run = runLinearBrain } = {}) {
  const d = await graphql('query($id: String!) { issue(id: $id) { state { type name } comments(first: 30) { nodes { body } } } }', { id: bt.ESCALATION_ISSUE });
  const issue = d && d.issue;
  if (!issue) throw new Error(`${bt.ESCALATION_ISSUE} not readable`);
  const closed = ['completed', 'canceled', 'duplicate'].includes(issue.state && issue.state.type);
  const tag = `${bt.ESCALATION_MARKER} (${result.date},`;
  const posted = (issue.comments && issue.comments.nodes || []).some((c) => String(c.body || '').includes(tag));
  if (posted || (continuing && !closed)) {
    if (!closed) return { reopened: false, skipped: true };
    if (posted) { run(['update', bt.ESCALATION_ISSUE, '--state', 'Todo']); return { reopened: true }; }
  }
  const args = ['update', bt.ESCALATION_ISSUE, '--comment', escalationComment(result, targets)];
  if (closed) args.splice(2, 0, '--state', 'Todo');
  run(args);
  return { reopened: closed };
}

async function main(argv = process.argv.slice(2), { graphql = null, now = new Date(), log = console.log, measure = bt.measureBoardTargets, escalateFn = escalate } = {}) {
  if (hasHelpFlag(argv)) { log(USAGE); return 0; }
  const ledgerArg = argv.find((a) => a.startsWith('--ledger='));
  const bad = argv.filter((a) => !KNOWN.has(a) && a !== ledgerArg);
  if (bad.length) { console.error(`unknown argument(s): ${bad.join(' ')}\n${USAGE}`); return 2; }
  const has = (f) => argv.includes(f);
  if (has('--escalate') && !has('--record')) { console.error(`--escalate needs --record (it reads the nightly ledger)\n${USAGE}`); return 2; }
  const ledger = ledgerArg ? ledgerArg.slice('--ledger='.length) : DEFAULT_LEDGER;
  const gql = graphql || require('./lib/linear-client.js').graphql;

  const result = await measure({ graphql: gql, now });
  if (has('--json')) log(JSON.stringify(result, null, 2));
  else for (const l of bt.renderLines(result)) log(l);

  if (has('--record')) {
    const row = { kind: 'nightly', date: result.date, ts: result.generatedAt, values: result.values, unknown: result.unknown,
      rows: result.rows.map(({ key, value, status }) => ({ key, value, status })),
      // BRO-10028: null when the board could not be read, so a failed night never counts as a good day.
      idle: result.detail.idle || null, stranded: result.detail.stranded || null,
      closes14d: result.detail.closes14d ?? null, reopened: (result.detail.reopened || []).map((r) => r.identifier),
      autoClosedRecurred: (result.detail.autoClosedRecurred || []).map((r) => r.identifier) };
    // Like board-dispatch.js: a bare hand run never writes the committed ledger (the nightly job owns it).
    if (!ledgerArg && process.env.GITHUB_ACTIONS !== 'true') {
      log('[board-targets] --record skipped: the committed ledger is written only by the nightly job (pass --ledger=FILE to record elsewhere)');
      return bt.exitCodeFor(result.rows, { strict: has('--strict') });
    }
    appendLedger(row, ledger);
    if (has('--escalate')) {
      const decision = bt.decideEscalation(readLedger(ledger));
      if (!decision.escalate) log(`[board-targets] no escalation (needs ${bt.ESCALATE_AFTER_MISSES} missed nights in a row past a target date)`);
      else if (process.env.BOARD_TARGETS_ESCALATE_DISABLED === '1') log(`[board-targets] would reopen ${bt.ESCALATION_ISSUE} for ${decision.targets.join(', ')} (BOARD_TARGETS_ESCALATE_DISABLED=1)`);
      else {
        // One escalation per night: a rerun the same date must not comment twice.
        const escalated = readLedger(ledger).filter((r) => r.kind === 'escalated');
        const yesterday = new Date(Date.parse(`${result.date}T00:00:00Z`) - 86400_000).toISOString().slice(0, 10);
        const prev = escalated.find((r) => r.date === yesterday);
        const continuing = !!prev && decision.targets.every((k) => (prev.targets || []).includes(k));
        if (escalated.some((r) => r.date === result.date)) log(`[board-targets] already escalated on ${result.date}`);
        else {
          const out = await escalateFn(result, decision.targets, { graphql: gql, continuing });
          appendLedger({ kind: 'escalated', date: result.date, ts: new Date().toISOString(), targets: decision.targets, reopened: out.reopened, skipped: !!out.skipped }, ledger);
          log(`[board-targets] ${out.skipped ? 'already on' : out.reopened ? 'reopened' : 'commented on'} ${bt.ESCALATION_ISSUE}: ${decision.targets.join(', ')}`);
        }
      }
    }
  }
  return bt.exitCodeFor(result.rows, { strict: has('--strict') });
}

// Declared after main so the --help check is the first thing a reader (and the help-flag audit) meets.
function runLinearBrain(args) {
  return execFileSync('node', [path.join(__dirname, 'linear-brain.js'), ...args], { stdio: 'inherit', timeout: 120_000 });
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (err) => { console.error(`[board-targets] FAILED: ${err.stack || err.message}`); process.exitCode = has3(); });
}
// A crash is an unknown result: never a pass under --strict.
function has3() { return process.argv.includes('--strict') ? 3 : 0; }

module.exports = { main, escalate, escalationComment, readLedger, DEFAULT_LEDGER };
