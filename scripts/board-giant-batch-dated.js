#!/usr/bin/env node
/**
 * board-giant-batch-dated.js — one-off: settle every dated card on the board NOW
 * (BRO-8995, owner-approved 2026-12-08 on BRO-8774) instead of waiting for each
 * card's RECHECK-AFTER date.
 *
 *   node scripts/board-giant-batch-dated.js --board=<board-report.json>            # dry run, no Linear writes
 *   node scripts/board-giant-batch-dated.js --board=<board-report.json> --apply    # run checks and act
 *   node scripts/board-giant-batch-dated.js --help
 *
 * The board file comes from `node scripts/board-report.js --json --save=<file>`.
 * Each card's own acceptance command runs on ONE fresh origin/main checkout (the same
 * acceptance-check-core the nightly recheck uses). Rules: scripts/lib/giant-batch-dated.js.
 * Closes go through recheck-autoclose (the Done gate re-reads the passing command);
 * hand-backs go through recheck-handoff (BRO-8966 path, Paused/Backlog -> Todo).
 *
 * Every decision is appended to data/audit/board-giant-batch-dated-2026-12.jsonl as it
 * happens, so a cut-off run resumes: a card with an applied row is not run again.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help.js');
const rules = require('./lib/giant-batch-dated.js');

const REPO = path.join(__dirname, '..');
const LEDGER = path.join(REPO, rules.LEDGER_REL);

const USAGE = `board-giant-batch-dated.js — settle every dated card now (BRO-8995).

Usage:
  node scripts/board-giant-batch-dated.js --board=<board-report.json> [--apply] [--limit=N] [--ids=BRO-1,BRO-2]

Without --apply nothing is written to Linear or the ledger; the plan is printed.`;

function argOf(argv, name) {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
}

function readLedger() {
  if (!fs.existsSync(LEDGER)) return [];
  return fs.readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

function appendRow(row) {
  fs.mkdirSync(path.dirname(LEDGER), { recursive: true });
  fs.appendFileSync(LEDGER, `${JSON.stringify(row)}\n`);
}

/** linear-brain main with process.exit trapped (the same shape recheck-autoclose uses). */
async function brain(args) {
  const { ExitTrap } = require('./lib/recheck-autoclose.js');
  const main = require('./linear-brain.js').main;
  const realExit = process.exit;
  let first = null;
  process.exit = (code) => { if (first === null) first = code == null ? 0 : code; throw new ExitTrap(first); };
  try {
    await main(args);
    return { ok: true, error: null };
  } catch (err) {
    if (err instanceof ExitTrap) return { ok: err.exitCode === 0, error: err.exitCode === 0 ? null : `linear-brain exited ${err.exitCode}` };
    return { ok: false, error: String((err && err.message) || err).slice(0, 200) };
  } finally {
    process.exit = realExit;
  }
}

function stampAtMsOf(card) {
  const { parseRecheckAfter } = require('./lib/recheck-stamp.js');
  const recs = Array.isArray(card.commentRecords) ? card.commentRecords : [];
  for (let i = recs.length - 1; i >= 0; i--) {
    if (parseRecheckAfter(recs[i].body) != null) return Date.parse(recs[i].createdAt) || null;
  }
  return null;
}

async function main(argv = process.argv.slice(2)) {
  if (hasHelpFlag(argv)) { console.log(USAGE); return 0; }
  const boardPath = argOf(argv, 'board');
  if (!boardPath) { console.error(USAGE); return 2; }
  const apply = argv.includes('--apply');
  const limit = Number(argOf(argv, 'limit')) || Infinity;
  const onlyIds = (argOf(argv, 'ids') || '').split(',').map((s) => s.trim()).filter(Boolean);

  const board = JSON.parse(fs.readFileSync(boardPath, 'utf8'));
  const boardCards = board.cards.filter((c) => rules.DATED_CATEGORIES.includes(c.category));
  const traitsById = new Map(boardCards.map((c) => [c.identifier, [c.category, ...(c.traits || [])]]));
  // A refused write (ok:false) is not settled: a resumed run tries it again.
  const done = new Set(readLedger().filter((r) => r.applied && r.ok !== false).map((r) => r.id));
  let ids = boardCards.map((c) => c.identifier).filter((id) => !done.has(id));
  if (onlyIds.length) ids = ids.filter((id) => onlyIds.includes(id));
  ids = ids.slice(0, limit);
  console.error(`[giant-dated] ${boardCards.length} dated on the board, ${done.size} already settled, ${ids.length} to do (${apply ? 'APPLY' : 'dry run'})`);
  if (!ids.length) return 0;

  const { fetchLinearIssuesByIdentifier } = require('./lib/linear-recheck-source.js');
  const { verifiabilityForCard, isStrongAutoCloseCommand, commentsAfterStampBlockClose } = require('./lib/autonomous-recheck-core.js');
  const { lastStampIndex } = require('./lib/recheck-past-date.js');
  const { hasHeldParkLine } = require('./lib/headless-dispatchability.js');
  const prepass = require('./lib/verify-prepass-guard.js');
  const fetched = await fetchLinearIssuesByIdentifier(null, ids);
  if (fetched.error) console.error(`[giant-dated] fetch error (continuing with ${fetched.cards.length}): ${fetched.error}`);

  const { makeFreshCheckout, removeCheckout, runVerify } = require('./lib/acceptance-check-core.js');
  let checkout = null;
  const counts = {};
  try {
    for (const raw of fetched.cards) {
      const card = { ...raw, traits: traitsById.get(raw.id) || [] };
      const base = { ts: new Date().toISOString(), id: card.id, title: card.name, category: card.traits[0] || null, applied: apply };
      const excluded = rules.exclusionReason(card, { heldParkLine: hasHeldParkLine });
      if (excluded) {
        counts.skip = (counts.skip || 0) + 1;
        console.error(`${card.id} skip: ${excluded}`);
        if (apply) appendRow({ ...base, action: 'skip', excluded, command: null, result: null });
        continue;
      }
      const cmd = verifiabilityForCard(card).cmd || null;
      let result = null;
      if (cmd) {
        if (!checkout) checkout = makeFreshCheckout({ repo: REPO, prefix: 'giant-dated-' });
        result = runVerify(checkout.wt, cmd, { prepared: checkout.prepared, unpreparedReason: checkout.unpreparedReason });
      }
      const sha = checkout ? checkout.sha : null;
      const prepassed = cmd ? prepass.isPrepassed(cmd, [card.notes, ...(card.comments || [])]) : false;
      const comments = Array.isArray(card.comments) ? card.comments : [];
      const commentedAfterStamp = commentsAfterStampBlockClose(comments.slice(lastStampIndex(comments) + 1));
      const d = rules.decide({ cmd, strong: isStrongAutoCloseCommand(cmd), prepassed, commentedAfterStamp, result, stampAtMs: stampAtMsOf(card), nowMs: Date.now() });
      const row = { ...base, action: d.action, why: d.why, command: cmd, result: result ? result.status : null, detail: result ? String(result.detail || '').slice(0, 400) : null, sha, excluded: null };
      let out = { ok: true, error: null };
      if (apply) {
        if (d.action === 'close') {
          const { closeCardAfterPass } = require('./lib/recheck-autoclose.js');
          const r = await closeCardAfterPass({ identifier: card.id, cmd, sha, runUrl: null, expectStateType: card.stateType });
          out = { ok: r.closed, error: r.error };
        } else if (d.action === 'handback') {
          const { handoffCard } = require('./lib/recheck-handoff.js');
          const r = await handoffCard({ identifier: card.id, why: d.why });
          out = { ok: r.handedOff, error: r.error };
        } else if (d.action === 'keep') {
          out = await brain(['update', card.id, '--comment', rules.buildKeepComment({ cmd, sha, detail: result && result.detail, why: d.why })]);
        }
        appendRow({ ...row, action: out.ok ? d.action : `${d.action}-refused`, ok: out.ok, error: out.error });
      }
      const key = out.ok ? d.action : `${d.action}-refused`;
      counts[key] = (counts[key] || 0) + 1;
      console.error(`${card.id} ${key}: ${d.why}${out.error ? ` [${out.error}]` : ''}`);
    }
  } finally {
    if (checkout) removeCheckout(checkout);
  }
  console.error(`[giant-dated] done: ${JSON.stringify(counts)}`);
  return 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code || 0), (err) => { console.error(err); process.exit(1); });
}

module.exports = { main };
