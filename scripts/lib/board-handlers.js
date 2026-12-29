'use strict';
/**
 * board-handlers.js (BRO-7139 Step 1) — which scheduled job acts on each board row.
 *
 * Every CATEGORIES entry in board-categories.js names its handlers (ids below).
 * A row is HANDLED when at least one of its handlers is in mode 'apply' and the
 * workflow really runs it with the exact invocation listed here (flags included,
 * so a report-only call cannot pass for an applying one). A row with no applying
 * handler is a GAP: it is listed in KNOWN_GAPS, and board-handlers.test.mjs fails
 * when the two disagree in either direction. A new category, a removed workflow
 * step or a dropped --apply therefore fails CI instead of leaving cards to rot,
 * and closing a gap forces the list to shrink.
 *
 * Limits: the test reads the workflow text, so it cannot see a job-level `if:`, a
 * shell conditional or a kill-switch variable; `does` says when coverage is partial.
 *
 * Modes: 'apply' writes to Linear on its own; 'report-only' only reports;
 * 'planned' is not built yet (no script, no workflow).
 *
 * armBy (BRO-8796, plan BRO-8774 step 6): every row not in 'apply' mode, and every KNOWN_GAPS
 * entry, carries the date (YYYY-MM-DD) by which it must apply. board-handlers-armby.test.mjs
 * fails once that date passes, so "advisory" cannot become permanent again (BRO-7139 sat
 * report-only for a month after the owner's yes).
 */

const HANDLERS = {
  'owner-decision-emails': {
    script: 'scripts/send-owner-decision-emails.js', workflow: '.github/workflows/owner-decision-emails.yml',
    invocation: 'node scripts/send-owner-decision-emails.js $args', mode: 'apply',
    does: 'emails the owner each written DECISION NEEDED question and re-asks on a clock',
  },
  'linear-reclaim-abandoned': {
    script: 'scripts/linear-reclaim-abandoned.js', workflow: '.github/workflows/land-retry-cancelled.yml',
    invocation: 'run: node scripts/linear-reclaim-abandoned.js', mode: 'apply',
    does: 'moves In Progress cards whose claiming session died back to Todo',
  },
  'close-stuck-verified-cards': {
    script: 'scripts/close-stuck-verified-cards.js', workflow: '.github/workflows/data-health-check.yml',
    invocation: 'node scripts/close-stuck-verified-cards.js --apply', mode: 'apply',
    does: 'closes idle audited In Review/In Progress cards and proven Backlog/Todo cards on hard evidence (single-test checks), bounces failing In Review ones; partial coverage of the rows that name it',
  },
  'autonomous-acceptance-recheck': {
    script: 'scripts/autonomous-acceptance-recheck.js', workflow: '.github/workflows/data-health-check.yml',
    invocation: 'node scripts/autonomous-acceptance-recheck.js --time-budget-min 5', mode: 'apply',
    mustContain: ["RECHECK_AUTOCLOSE: 'true'"],
    does: 're-runs the check of RECHECK-AFTER stamped cards once the date passes and closes the passing ones; hands a card whose check still fails back to a worker once the last hand-off is 7 days old (at most 2 re-hand-offs per stamp, BRO-8966); logs which cards bot-only comments after the stamp keep open (RECHECK_BOT_RECEIPTS=shadow, BRO-8966)',
  },
  'dead-end-card-handler': {
    script: 'scripts/handle-dead-end-cards.js', workflow: '.github/workflows/data-health-check.yml',
    invocation: 'node scripts/handle-dead-end-cards.js --apply', mode: 'apply',
    does: 'BRO-8498: parks (with a reason) or re-scopes once the paused-repeatedly cards the worker picker skips, comments a derived VERIFY on closed cards with no runnable check, files one close-out batch for the rest (capped per run)',
  },
  'sweep-resolved-alert-cards': {
    script: 'scripts/sweep-resolved-alert-cards.js', workflow: '.github/workflows/data-health-check.yml',
    invocation: 'node scripts/sweep-resolved-alert-cards.js --apply', mode: 'apply',
    does: 'closes alert cards whose alert condition has recovered',
  },
  'sweep-recovered-alert-cards': {
    script: 'scripts/sweep-recovered-alert-cards.js', workflow: '.github/workflows/data-health-check.yml',
    invocation: 'node scripts/sweep-recovered-alert-cards.js --apply', mode: 'apply',
    does: 'BRO-7135: closes alert cards whose alert the ledger marks resolved and whose health row is gone (max 25 a run); partial coverage, alert cards with no condition key are skipped',
  },
  'owner-hold-sweep': {
    script: 'scripts/owner-hold-sweep.js', workflow: '.github/workflows/linear-unpark-drain.yml',
    invocation: 'node scripts/owner-hold-sweep.js --apply', mode: 'apply',
    does: 'releases owner-worded holds that are worker work, asks the owner on the rest; leaves password/money/device blocks on their board row (the keep-or-close ask is off by default, BRO-9096)',
  },
  // Not a workflow: a scheduled cloud session follows this doc, so the test reads the doc for the command.
  'board-worker': {
    script: 'scripts/cloud-worker-pick.js', workflow: 'docs/cloud-routines/board-workers.md',
    invocation: 'node scripts/cloud-worker-pick.js', mode: 'apply',
    does: 'the 2-hourly board workers (a scheduled cloud session) take the next ready cards; an urgent card gets one within the hour (docs/cloud-routines/worker-wake.md)',
  },
  'codex-runner': {
    script: 'scripts/codex/daily-runner.js', workflow: '.github/workflows/codex-runner.yml',
    invocation: 'node scripts/codex/daily-runner.js "${args[@]}"', mode: 'apply',
    does: 'runs the Codex lane, which retries bounced cards after their wait',
  },
  'enrich-card-acceptance': {
    script: 'scripts/enrich-card-acceptance.js', workflow: '.github/workflows/card-verifiability-audit.yml',
    invocation: 'node scripts/enrich-card-acceptance.js --source linear --limit 25', mode: 'apply',
    does: 'drafts a safe acceptance check onto cards that have none',
  },
  'board-hygiene-sweep': {
    script: 'scripts/board-hygiene-sweep.js', workflow: '.github/workflows/board-hygiene-report.yml',
    invocation: 'node scripts/board-hygiene-sweep.js --apply --cap=20 |', mode: 'apply',
    mustContain: ['BOARD_HYGIENE_APPLY: ${{ vars.BOARD_HYGIENE_APPLY }}'],
    does: 'weekly: stamps RECHECK-AFTER on prose date-waits, cancels routine audit logs, moves VERIFY-bearing 30-day-old Backlog to Todo and reconfirms the rest; max 20 writes, skips cards claimed in 6h; kill switch vars.BOARD_HYGIENE_APPLY=off (BRO-6857, BRO-8796)',
  },
  'llm-triage': {
    script: 'scripts/llm-triage.js', workflow: '.github/workflows/data-health-check.yml',
    invocation: 'node scripts/llm-triage.js --queue --cap=10 --ask --apply --deadline-min=8 --ledger=data/audit/llm-triage.jsonl', mode: 'apply',
    mustContain: ['LLM_TRIAGE_APPLY: ${{ vars.LLM_TRIAGE_APPLY }}'],
    does: 'nightly: reads up to 10 cards in its rows (7-day cooldown), appends nominations to data/audit/llm-triage.jsonl, and moves release verdicts in parked-other/other to Todo (max 3 a night, guards in scripts/lib/llm-triage-apply.js; kill switch vars.LLM_TRIAGE_APPLY=off). Closes and questions stay nominations (BRO-7139, BRO-8796). BRO-8966: also reads dated-past-failed cards (nominations only) and keeps up to 3 slots a night for P3/P4 cards no person touched in 45+ days ("still needed?")',
  },
  // BRO-8997: a Mac launchd job, not a workflow. The test reads the plist the same way it reads a
  // workflow (the invocation must be in it); mac-lane-drain.test.mjs pins that the label is not retired.
  'mac-lane-drain': {
    script: 'scripts/linear-drain-parked.js', workflow: 'scripts/launchd/com.broadwayscore.mac-lane-drain.plist',
    invocation: 'node scripts/linear-drain-parked.js --mac-lane', mode: 'apply',
    does: 'hourly 09:07-22:07 on the Mac Studio: dispatches one MAC-ONLY Todo card naming something only the Mac has (scripts/lib/mac-lane-drain.js) to a headless session on the Mac; max 2 alive, 20 a day. Runs only while the Mac is on',
  },
  'mac-lane-sweep': {
    script: 'scripts/mac-lane-sweep.js', workflow: '.github/workflows/data-health-check.yml',
    invocation: 'node scripts/mac-lane-sweep.js', mode: 'report-only', armBy: '2027-01-22',
    does: 'BRO-8966: nightly, prints the Mac drain order (priority, then oldest) and flags Mac-lane cards whose MAC-ONLY reason names nothing only the Mac has (a cloud worker should look first); writes nothing yet',
  },
};

// Rows nothing applies to today, each with the card that builds its handler and the date it must
// apply by (armby test). Shrink this when a handler lands; never grow it without a card and a date.
const KNOWN_GAPS = {};

/** PURE. Category keys none of whose handlers apply. */
function gapsOf(categories, handlers = HANDLERS) {
  return categories
    .filter((c) => !(c.handlers || []).some((id) => handlers[id] && handlers[id].mode === 'apply'))
    .map((c) => c.key);
}

const SAMPLE = 5;

/**
 * PURE (BRO-7139 Step 2). Group a categorizeBoard() report's cards by the handler that owns them.
 * A card goes to every handler its category names; a card whose category has no applying handler
 * is also listed under gaps. Returns { open, handlers: {id: {mode, categories, count, sample}},
 * gaps: [{category, count, sample}] } with handler ids and gap keys in a stable order.
 */
function planDispatch(report, handlers = HANDLERS) {
  const cats = new Map((report.categories || []).map((c) => [c.key, c]));
  const out = {};
  const gapCards = new Map();
  const gapKeys = new Set(gapsOf([...cats.values()], handlers));
  for (const card of report.cards || []) {
    const cat = cats.get(card.category);
    for (const id of (cat && cat.handlers) || []) {
      const h = handlers[id];
      if (!h) continue;
      const row = out[id] || (out[id] = { mode: h.mode, categories: [], count: 0, sample: [] });
      if (!row.categories.includes(card.category)) row.categories.push(card.category);
      row.count += 1;
      if (row.sample.length < SAMPLE) row.sample.push(card.identifier);
    }
    if (!cat || gapKeys.has(card.category)) {
      const key = card.category || 'uncategorized'; // never an undefined key that JSON drops
      const g = gapCards.get(key) || { category: key, count: 0, sample: [] };
      g.count += 1;
      if (g.sample.length < SAMPLE) g.sample.push(card.identifier);
      gapCards.set(key, g);
    }
  }
  const sorted = {};
  for (const id of Object.keys(out).sort()) sorted[id] = { ...out[id], categories: out[id].categories.sort() };
  return {
    open: (report.cards || []).length,
    handlers: sorted,
    gaps: [...gapCards.values()].sort((a, b) => b.count - a.count || String(a.category).localeCompare(String(b.category))),
  };
}

module.exports = { HANDLERS, KNOWN_GAPS, gapsOf, planDispatch };
