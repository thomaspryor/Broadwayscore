// Append-only-ledger merge for data/audit/scraper-spend-ledger.jsonl.
//
// Why this exists (task #784, sibling of task #698's bww-roundup-miss-ledger
// fix): provider-telemetry.js's _appendLedgerLine() does a local
// readFileSync + push + writeFileSync — not a true append. At least 5
// workflows (collect-review-texts.yml matrix, gather-reviews.js,
// opening-night-poller.js, sweep-we-aggregators.js x2, scrape-thestage-
// roundups.js) call this from separate CI runners/checkouts that can be in
// flight concurrently. `git rebase -X theirs` resolves a conflicting hunk in
// favour of the replayed local commit WITHOUT ever reporting a conflict (same
// #420 class as commercial-pending-review.json et al.), so the losing run's
// appended row(s) can be silently dropped instead of unioned.
//
// Used by:
//   - scripts/lib/reconcile-merged-json.js (post-rebase reconcile pass,
//     opt-in via PUSH_RECONCILE_MERGED_JSON=1 on the committing step)
//   - tests/unit/provider-telemetry.test.mjs
//
// Merge rules:
//   * Shape: array of provider-call record objects (one per JSONL line — see
//     recordProviderCall() in provider-telemetry.js). No single field is a
//     unique event ID, so the natural key is the FULL serialized record: two
//     rows collapse only when every field matches exactly (the read-back-as-
//     both-ours-and-remote case after an amend — a real duplicate of the same
//     write, not two distinct calls). Two genuinely different calls — even
//     ones sharing ts/provider/host/fn — survive as long as ANY field differs
//     (status, credits, script, purpose, etc. commonly do).
//   * Union of keys is kept: entries present on only one side survive. This
//     is the whole point — a concurrent runner's call must never be dropped
//     just because it landed in the same rebase window as another runner's.
//   * Keyless entries (not a parseable object, e.g. a hand-edited or torn
//     line) are kept verbatim from ours but can't be deduped against remote;
//     they pass through unchanged, matching mergeBwwRoundupLedger's/
//     mergeDiaryShows' safe never-drop behaviour. A genuinely CORRUPT line
//     (unparsable JSON) never reaches this function at all — reconcile-
//     merged-json.js's parseJsonlLines() throws on those, which skips
//     reconciliation for the whole file rather than silently dropping the
//     line and committing that deletion.
//   * Order: ours first (original append order preserved), then remote-only
//     entries appended in remote order — deterministic, minimal diff.
//     countCallsByProvider/topCallers/computeAttributedPct only aggregate by
//     day+provider, never assume ordering, so this is safe.

const { trimLedgerLines } = require('./spend-ledger-trim');

function keyOf(entry) {
  if (!entry || typeof entry !== 'object') return null;
  try {
    return JSON.stringify(entry);
  } catch {
    return null;
  }
}

function mergeScraperSpendLedger(oursEntries, remoteEntries) {
  const ours = Array.isArray(oursEntries) ? oursEntries : [];
  const remote = Array.isArray(remoteEntries) ? remoteEntries : [];

  const oursKeys = new Set();
  for (const e of ours) {
    const k = keyOf(e);
    if (k) oursKeys.add(k);
  }

  const merged = [...ours];
  let added = 0;
  let kept = 0;
  for (const e of remote) {
    const k = keyOf(e);
    if (k && oursKeys.has(k)) {
      kept++; // exact-duplicate key — ours already has this exact row, keep ours
      continue;
    }
    merged.push(e);
    if (k) oursKeys.add(k);
    added++;
  }

  return {
    merged,
    stats: { added, kept, total: merged.length },
  };
}

/**
 * BRO-10088: the union above, then the size limits the writer applies. The
 * plain union put back every row provider-telemetry.js had just trimmed (run
 * 52138735459: 150,000 rows in, 167,274 out), so the committed file grew past
 * its cap on every contended push. Rows are kept newest-first by ts, so a
 * run's own fresh rows always survive. Only the scraper-spend ledger's registry
 * entry uses this; its siblings keep the plain union. Two parameters on purpose:
 * reconcile-merged-json.js passes the merge base to mergers that take three.
 */
function mergeScraperSpendLedgerCapped(oursEntries, remoteEntries) {
  const { merged, stats } = mergeScraperSpendLedger(oursEntries, remoteEntries);
  const lines = merged.map((e) => JSON.stringify(e));
  const kept = trimLedgerLines(lines);
  if (kept === lines) return { merged, stats };
  return {
    merged: kept.map((l) => JSON.parse(l)),
    stats: { ...stats, trimmed: lines.length - kept.length, total: kept.length },
  };
}

/**
 * The same capped union on raw JSONL text, for the API fallback (BRO-9632).
 * There the merge runs inside the window where a lost ref race costs the whole
 * attempt, and parsing and re-serializing 150,000 rows took ~4s of an ~11s
 * attempt. Rows are written by JSON.stringify, so the line IS the key; each is
 * parsed once, only to fail closed on a torn line as the parsed path does.
 * Validation runs before the trim, so a torn line cannot be dropped silently.
 * @returns {{merged: string, stats: object}}
 */
function mergeScraperSpendLedgerText(oursText, remoteText) {
  const split = (t) => String(t || '').split(/\r?\n/).filter((l) => l.trim());
  const lines = split(oursText);
  const seen = new Set(lines);
  let added = 0;
  let kept = 0;
  for (const l of split(remoteText)) {
    if (seen.has(l)) { kept++; continue; }
    seen.add(l);
    lines.push(l);
    added++;
  }
  for (const l of seen) JSON.parse(l);
  const out = trimLedgerLines(lines);
  const trimmed = lines.length - out.length;
  return {
    merged: out.length ? out.join('\n') + '\n' : '',
    stats: { added, kept, total: out.length, ...(trimmed ? { trimmed } : {}) },
  };
}

module.exports = { mergeScraperSpendLedger, mergeScraperSpendLedgerCapped, mergeScraperSpendLedgerText, keyOf };
