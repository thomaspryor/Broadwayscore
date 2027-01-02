#!/usr/bin/env node
'use strict';
/**
 * audit-coverage-holes.js (BRO-4849, BRO-4838) — counts the classes of "found reviews that never reach the site
 * correctly" across every show open or opened in the last 120 days. Predicates live in scripts/lib/coverage-holes.js.
 *
 *   node scripts/audit-coverage-holes.js [--json=PATH] [--days=120] [--show=ID] [--strict] [--list=A|B|C|D|E|F]
 *                                        [--recent-days=14] [--alert]
 *
 * Advisory by default (exit 0). --strict exits 1 when A, B, C or a PUBLISHED D row (or an unreadable file) exists (arm only after the backlog is triaged,
 * CLAUDE.md section 19: new gates land advisory first).
 *
 * --alert (data-health-check.yml, daily): for shows opened within --recent-days, route only the rows the automatic settler
 * (scripts/settle-coverage-holes.js, BRO-9070) is stuck on to a worker card, keyed per show so each show's line clears
 * on its own. B, unqueued F and G rows are settled by a model vote or a safe default, never by a person. C, D and E
 * are counted in the step summary only: their remedies are automatic (the nightly scorer, the rebuild's runtime block,
 * the enrich-reviews star capture) or need a URL nobody has yet. A rows (fetch abandoned) do NOT heal on their own:
 * nothing re-fetches an abandoned file. scripts/rescue-abandoned-reviews.js (BRO-7131) retries recent tier 3+ A rows
 * whose URL names the show and escalates them to a worker card; audit-t1-silent-gaps.js covers tier 1-2.
 * BRO-5825: an A row whose own record settles it (dead URL, outlet already published, abandoned with nothing tying it
 * to the show; holes.terminalA) is explained automatically, and a lapsed verdict on a class the settler votes on stays
 * explained as revote-due for one settler cycle; so only rows nothing is working on reach the health row.
 *
 * Decisions ledger (BRO-4849): data/audit/coverage-holes-decisions.json records a person's verdict on a row (a B file
 * that really is a round-up, an F rating that was misread and a fix plan is in flight). A row with a live decision is
 * "explained": the summary counts it apart and --alert does not route it again. A decision with `recheckAfter` lapses
 * on that date, so a planned fix that never took brings the row back. Decisions whose row is gone are printed as stale
 * so the ledger can be pruned. Reasons describe, never quote, review text (the ledger is public).
 *
 * C rows carry `scorer`: 'queued' when the scorer's own selection (scripts/lib/scoring-queue-counts.js) will pick the
 * file up on its next run, else the reason it never will (terminal_text_gate_block, no_scorable_text...): those need
 * new text, not a score.
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const { isReviewTextFile } = require('./lib/review-text-sidecars');
const { hasHelpFlag } = require('./lib/cli-help.js');
if (hasHelpFlag(process.argv.slice(2))) {
  console.log('Usage:\n  node scripts/audit-coverage-holes.js [--json=PATH] [--days=120] [--show=ID] [--strict] [--list=A|B|C|D|E|F] [--recent-days=14] [--alert] [--counts=PATH]\n  --counts       write counts-only JSON (classes A-D, no file names) for the health digest row\n  --strict       exit 1 on any A, B or C row, a published D row, or an unreadable file (advisory by default)\n  --list=X       print every row of one class\n  --recent-days  window for the --alert rows (default 14)\n  --alert        file a worker card for rows of recently opened shows the automatic settler is stuck on, per show');
  process.exit(0);
}
const fs = require('fs');
const path = require('path');
const holes = require('./lib/coverage-holes');
const settlement = require('./lib/coverage-hole-settlement');

const ROOT = path.join(__dirname, '..');
const LEDGER = path.join('data', 'audit', 'coverage-holes-decisions.json');
const CLASSES = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
/** A lapsed settler verdict inside its re-vote grace (coverage-hole-settlement.js revoteDue). */
const REVOTE_DUE = 'revote-due';
const arg = (n) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
// reviews.json URLs and review-file URLs differ in scheme, www, query and trailing slash.
const excludedBy = (d, show, filePath) => require('./lib/review-guards').explainExclusion(d, show, filePath);
const { asPublished } = require('./lib/variety-old-links');
const normUrl = (u) => String(u || '').replace(/^https?:\/\/(www\.)?/, '').replace(/[?#].*$/, '').replace(/\/$/, '').toLowerCase();

/** Live decisions keyed `${class}|${file}`. A decision past its recheckAfter date has lapsed and is left out. */
function loadDecisions(root = ROOT, now = Date.now()) {
  const map = new Map();
  let doc;
  try { doc = JSON.parse(fs.readFileSync(path.join(root, LEDGER), 'utf8')); } catch { return map; } // no ledger: nothing explained
  for (const d of (doc && doc.decisions) || []) {
    if (!d || !d.class || !d.file || !d.reason) continue; // a decision without a reason explains nothing
    if (d.recheckAfter && Date.parse(d.recheckAfter) <= now) {
      // BRO-5825: a lapsed hand decision on a class the settler votes on (B, C, F, G) is due a vote, not a stall: it
      // stays explained as revote-due for the settler's grace window (unsettledRows picks it up), never longer.
      const lapsedMs = now - Date.parse(d.recheckAfter);
      if (['B', 'C', 'F', 'G'].includes(d.class) && lapsedMs < settlement.REVOTE_GRACE_HOURS * 36e5) {
        map.set(`${d.class}|${d.file}`, { ...d, verdict: REVOTE_DUE, reason: `hand decision lapsed (${d.verdict || 'decided'}); the settler re-votes it on its next run` });
      }
      continue;
    }
    map.set(`${d.class}|${d.file}`, d);
  }
  return map;
}

/** The scorer's own verdict on a C row: 'queued' (its next run picks the file up) or why it never will. */
function scorerVerdict(d, show, filePath) {
  try {
    return require('./lib/scoring-queue-counts').unscoredSkipReason(d, { show, showTitle: show && show.title, filePath }) || 'queued';
  } catch { return 'unknown'; }
}

function sweep({ root = ROOT, days = 120, only = null, now = Date.now(), recentDays = 14 } = {}) {
  const decisions = loadDecisions(root, now);
  const raw = JSON.parse(fs.readFileSync(path.join(root, 'data', 'shows.json'), 'utf8'));
  const shows = (Array.isArray(raw) ? raw : raw.shows || []).filter((s) => (only ? s.id === only : holes.isCurrentShow(s, now, days)));
  // reviews.json is the source of truth for what the site shows: D rows that are PUBLISHED are the ones doing harm,
  // and F is judged on the published score.
  const published = new Map();
  let publishedUnreadable = false;
  try {
    for (const r of JSON.parse(fs.readFileSync(path.join(root, 'data', 'reviews.json'), 'utf8')).reviews || []) {
      if (r && r.showId && r.url) published.set(`${r.showId}|${normUrl(r.url)}`, r);
    }
  } catch { publishedUnreadable = true; /* none readable: published counts stay 0 */ }
  // BRO-5825: an A row's automatic verdict (holes.terminalA) needs the show's published rows and the file's own
  // failed-fetches.json entry (its stored page <title>). Missing either only means fewer rows are explained, never more.
  const publishedByShow = new Map();
  for (const r of published.values()) {
    if (!publishedByShow.has(r.showId)) publishedByShow.set(r.showId, []);
    publishedByShow.get(r.showId).push(r);
  }
  const fetchFailures = new Map();
  try {
    for (const f of JSON.parse(fs.readFileSync(path.join(root, 'data', 'review-texts', 'failed-fetches.json'), 'utf8'))) if (f && f.reviewId) fetchFailures.set(f.reviewId, f);
  } catch { /* unreadable: no entries, so terminalA never calls a row unverified */ }
  const out = { shows: shows.length, files: 0, unreadable: 0, showsAffected: 0, recentShows: [], scannedShows: [], staleDecisions: [] };
  for (const k of CLASSES) out[k] = [];
  const affected = new Set();
  const usedDecisions = new Set(); // includes decisions reached through a renamed file
  for (const show of shows) {
    const opened = Date.parse(show.openingDate || '');
    const recent = Number.isFinite(opened) && opened <= now && now - opened <= recentDays * 864e5;
    if (recent) out.recentShows.push(show.id);
    const dir = path.join(root, 'data', 'review-texts', show.id);
    if (!fs.existsSync(dir)) continue;
    const entries = [];
    const unreadableBefore = out.unreadable;
    for (const f of fs.readdirSync(dir)) {
      if (!isReviewTextFile(f)) continue; // sidecars (_blocklist.json), not reviews
      const filePath = path.join(dir, f);
      let d;
      try { d = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { out.unreadable++; continue; } // counted: corruption must not hide
      out.files++;
      entries.push({ f, filePath, d });
    }
    // BRO-8250: only a show whose review files all parsed, that has at least one, and whose published list was readable can be called clean
    if (out.unreadable === unreadableBefore && entries.length > 0 && !publishedUnreadable) out.scannedShows.push(show.id);
    // G pairs files, so it needs the show's included set before the per-file pass (BRO-7131).
    const included = entries.filter((e) => !excludedBy(e.d, show, e.filePath))
      .map((e) => ({ file: e.f, outletId: e.d.outletId || null, criticName: e.d.criticName || null, url: e.d.url || null, teaser: holes.isTeaserPointer(e.d) }));
    const includedFiles = new Set(included.map((e) => e.file));
    for (const { f, filePath, d } of entries) {
      const row = asPublished(d.url) ? published.get(`${show.id}|${normUrl(asPublished(d.url))}`) : null;
      // reviews.json rows carry no file name, so the join is by URL. A duplicate or otherwise excluded file shares its
      // URL with the file that IS published: judging F on it compared the published file's score with the excluded
      // copy's stored rating (BRO-4849: 9 of 29 F rows). Only a file the rebuild includes owns the published score.
      const owns = row && typeof row.assignedScore === 'number' && includedFiles.has(f);
      const c = holes.classify(d, show, filePath, owns ? row.assignedScore : undefined);
      // BRO-5825: a forum-thread leftover beside the real, included review page of the same outlet is not a hole.
      if (c.A && holes.supersededForumHusk(d, included.filter((e) => e.file !== f))) delete c.A;
      if (includedFiles.has(f)) {
        const g = holes.teaserTwin(d, included.filter((e) => e.file !== f));
        if (g) c.G = g;
      }
      if (c.D) c.D = { ...c.D, published: !!row };
      if (c.C) c.C = { ...c.C, scorer: scorerVerdict(d, show, filePath), hasText: !!String(d.fullText || '').trim() };
      for (const [k, v] of Object.entries(c)) {
        const file = `${show.id}/${f}`;
        // BRO-9070: a verdict the automatic settler stamped on the file (bound to its current text) explains the row
        // exactly like a ledger decision; the ledger keeps the older verdicts sessions recorded by hand.
        const settled = settlement.liveSettlement(d, k, now);
        // BRO-5825: revote-due (a lapsed hand decision or settler stamp) explains a row only if the settler will pick it up.
        const ledgerKey = decisions.has(`${k}|${file}`) ? `${k}|${file}` : `${k}|${holes.decidedUnderName(d) || file}`;
        const ledgerDecision = decisions.get(ledgerKey);
        if (ledgerDecision) usedDecisions.add(ledgerKey);
        const usable = (dec) => dec && (dec.verdict !== REVOTE_DUE || settlerWillTake(k, v));
        const decision = (usable(ledgerDecision) ? ledgerDecision : null) || (settled ? { verdict: `settled:${settled.verdict}`, reason: settled.reason || 'settled by the automatic settler' } : null)
          || holes.inFlight(k, d, v, now) // BRO-5825: automation still working on it is not a stall
          // BRO-5825: what the A row's own stored record already proves (dead URL, outlet already published, no tie to the show)
          || (k === 'A' ? holes.terminalA(d, show, { published: publishedByShow.get(show.id), fetchFailure: fetchFailures.get(file), bucket: v.bucket, now }) : null)
          || (k === 'C' ? holes.terminalC(d, v, { published: publishedByShow.get(show.id) }) : null)
          // BRO-5825: a settled verdict that just lapsed stays explained while the settler re-votes it (unsettledRows picks it up)
          || (settlement.revoteDue(d, k, now) && settlerWillTake(k, v) ? { verdict: REVOTE_DUE, reason: 'settled verdict lapsed; the settler re-votes it on its next run' } : null);
        const failures = decision ? 0 : settlement.failureCount(d, k);
        out[k].push({ file, show: show.id, outletId: d.outletId || null, recent, ...v, ...(decision ? { decision: decision.verdict || 'decided', reason: decision.reason } : {}), ...(failures ? { settlerFailures: failures } : {}) });
        affected.add(show.id);
      }
    }
  }
  out.showsAffected = affected.size;
  // Only judge staleness on a full sweep: with --show or a narrower window a decision's row may simply be out of scope.
  if (!only) {
    const live = new Set(CLASSES.flatMap((k) => out[k].map((r) => `${k}|${r.file}`)));
    for (const [key, d] of decisions) if (!live.has(key) && !usedDecisions.has(key)) out.staleDecisions.push({ class: d.class, file: d.file });
  }
  return out;
}

/**
 * B, unqueued F and G rows that no decision or settler verdict explains. scripts/settle-coverage-holes.js settles these
 * automatically (enrich-reviews.yml, every 6h); none of it is a person's job (owner 2026-12-13, BRO-9070).
 */
/**
 * BRO-5825: a decision that only says the automation is not done yet. 'revote-due' always; 'in-flight' on a C row the
 * scorer will never pick up (any verdict but 'queued'): nothing else is working on it, so the settler votes inside
 * the grace window instead of after it lapses (which put the row on the health row for up to a settler cycle).
 */
/** The settler's own row filter (unsettledRows): B and G always, F unless queued for re-score, C only with stored text. */
function settlerWillTake(cls, row) {
  if (cls === 'B' || cls === 'G') return true;
  if (cls === 'F') return !(row && row.queued);
  if (cls === 'C') return !!row && row.hasText !== false;
  return false;
}
const awaitingSettler = (r, cls) => !r.decision || r.decision === REVOTE_DUE
  || (cls === 'C' && r.decision === 'in-flight' && r.scorer !== 'queued');

function unsettledRows(out, showId) {
  return [
    ...out.B.filter((r) => r.show === showId && awaitingSettler(r, 'B')).map((r) => ({ cls: 'B', ...r })),
    ...out.F.filter((r) => r.show === showId && !r.queued && awaitingSettler(r, 'F')).map((r) => ({ cls: 'F', ...r })),
    ...out.G.filter((r) => r.show === showId && awaitingSettler(r, 'G')).map((r) => ({ cls: 'G', ...r })),
    // BRO-5825: C rows with text get the same model vote. A row with no stored text has nothing to vote on; it stays
    // visible on the health row instead of using up every run's limit.
    ...(out.C || []).filter((r) => r.show === showId && awaitingSettler(r, 'C') && r.hasText !== false).map((r) => ({ cls: 'C', ...r })),
  ];
}

/**
 * Rows the automatic settler has failed on MAX_FAILURES times running (its model calls are not answering). These, and
 * only these, file a worker card: the fix is the settler, never a person reading the text. A row the settler has not
 * reached yet waits for its next run.
 */
function settlerStuck(out, showId) {
  return unsettledRows(out, showId).filter((r) => (r.settlerFailures || 0) >= settlement.MAX_FAILURES);
}

function summary(out) {
  const tally = (rows, key) => rows.reduce((a, r) => { const k = String(r[key]); a[k] = (a[k] || 0) + 1; return a; }, {});
  const recent = (rows) => rows.filter((r) => r.recent).length;
  const explained = (rows) => rows.filter((r) => r.decision).length;
  return [
    `shows=${out.shows} files=${out.files} unreadable=${out.unreadable} showsAffected=${out.showsAffected} recentShows=${out.recentShows.length}`,
    `A noUsableText=${out.A.length} (recent ${recent(out.A)}) ${JSON.stringify(tally(out.A, 'bucket'))} explained=${explained(out.A)}`,
    `B rejectedYetVerified=${out.B.length} (recent ${recent(out.B)}) urlOtherShow=${out.B.filter((r) => r.urlOtherShow).length} (repair the URL) / ${out.B.filter((r) => !r.urlOtherShow).length} (read the text) blockedBy=${JSON.stringify(tally(out.B, 'blockedBy'))} explained=${explained(out.B)} unexplained=${out.B.length - explained(out.B)}`,
    `C neverScored=${out.C.length} (recent ${recent(out.C)}) alreadyQueued=${out.C.filter((r) => r.queued).length} scorer=${JSON.stringify(tally(out.C, 'scorer'))}`,
    `D blockedUrlUnflagged=${out.D.length} ${JSON.stringify(tally(out.D, 'kind'))} publishedOnSite=${out.D.filter((r) => r.published).length} (the harm; the rest is hygiene)`,
    `E uncapturedStar=${out.E.length} (recent ${recent(out.E)})`,
    `F scoreOutsideBand=${out.F.length} (recent ${recent(out.F)}) queued=${out.F.filter((r) => r.queued).length} explained=${out.F.filter((r) => !r.queued && r.decision).length} unqueued=${out.F.filter((r) => !r.queued && !r.decision).length}`,
    `G teaserTwin=${out.G.length} (recent ${recent(out.G)}) explained=${explained(out.G)}`,
    ...(out.staleDecisions && out.staleDecisions.length ? [`stale decisions (row gone, prune from ${LEDGER}): ${out.staleDecisions.length}`] : []),
  ].join('\n');
}

/** Counts only (the repo is public: no file names, no review text). Read by health-check.js's "Data: review coverage holes" row. */
function countsReport(out, now = Date.now()) {
  const counts = {};
  for (const k of ['A', 'B', 'C', 'D']) {
    const rows = out[k];
    counts[k] = { total: rows.length, recent: rows.filter((r) => r.recent).length, explained: rows.filter((r) => r.decision).length };
  }
  counts.D.published = out.D.filter((r) => r.published).length;
  // BRO-10359: hashed ids of the rows the health row counts, so it can tell a case found today from one repairs failed on.
  const { rowKey } = require('./lib/star-band-drift-alert');
  const open = ['A', 'B', 'C', 'D'].flatMap((k) => out[k].filter((r) => (k === 'D' ? r.published : !r.decision)).map((r) => `${k}:${rowKey(r)}`));
  return { generatedAt: new Date(now).toISOString(), shows: out.shows, files: out.files, unreadable: out.unreadable, showsAffected: out.showsAffected, counts, openKeys: open };
}

/**
 * BRO-8250: open `coverage-holes:<show>` conditions to resolve for shows that are no longer in `recentShows`.
 * The loop below only visits recent shows, so a condition raised while a show was recent was never resolved once
 * the show aged out of the window (even after its rows were fixed), and its card stayed unverifiable forever.
 * A key is returned only when the sweep fully read that show (a show outside --days, removed, or with an
 * unreadable file is never called clean) and nothing needs a person for it any more.
 */
// Any B/F/G row at all, queued or covered by a decision included: those are temporary states, not a fix.
function hasAnyRow(out, showId) {
  // C rows the settler can still act on count too (BRO-5825 put them in unsettledRows, so they can raise the alert).
  return ['B', 'F', 'G'].some((c) => (out[c] || []).some((r) => r.show === showId))
    || (out.C || []).some((r) => r.show === showId && !r.decision);
}

function agedOutResolvable(openKeys, out) {
  const recent = new Set(out.recentShows);
  const scanned = new Set(out.scannedShows || []);
  const prefix = 'coverage-holes:';
  return (openKeys || [])
    .filter((k) => typeof k === 'string' && k.startsWith(prefix))
    .filter((k) => !recent.has(k.slice(prefix.length)) && scanned.has(k.slice(prefix.length)) && !hasAnyRow(out, k.slice(prefix.length)));
}

async function alert(out, { only } = {}) {
  const { routeAlert, resolveCondition, loadLedger } = require('./lib/owner-alert-router.js');
  let raised = 0;
  let failed = 0;
  if (!only) { // a --show run scanned one show only (scannedShows also guards a narrow --days)
    let open = [];
    try { open = Object.entries(loadLedger().conditions || {}).filter(([, c]) => c && c.status === 'open').map(([k]) => k); } catch (err) { console.error(`[coverage-holes] ledger read failed: ${err.message}`); }
    let resolved = 0;
    for (const key of agedOutResolvable(open, out)) {
      try {
        if (resolveCondition(key, { reason: 'show aged out of the recent window and has no B/F/G row (BRO-8250)' })) resolved++;
        else console.error(`[coverage-holes] could not resolve ${key} (ledger write failed); retried next run`);
      } catch (err) { console.error(`[coverage-holes] resolve ${key} failed: ${err.message}`); }
    }
    if (resolved) console.log(`[coverage-holes] resolved ${resolved} aged-out condition(s)`);
  }
  for (const showId of out.recentShows) {
    const key = `coverage-holes:${showId}`;
    const rows = settlerStuck(out, showId);
    // One show's router failure (Linear, Resend) must not skip the shows after it.
    try {
      if (!rows.length) { resolveCondition(key, { reason: 'nothing the automatic settler is stuck on' }); continue; }
      const lines = rows.map((r) => `- ${r.cls} ${r.file}: ${r.settlerFailures} failed settler attempts`);
      await routeAlert({
        conditionKey: key,
        title: `${showId}: ${rows.length} review(s) the automatic settler cannot settle`,
        description: `${lines.join('\n')}\n\nscripts/settle-coverage-holes.js (enrich-reviews.yml step "Settle review disputes") failed on these ${settlement.MAX_FAILURES} times running: its model calls are not answering. Fix the settler (keys, model ids, quota), then run node scripts/settle-coverage-holes.js --show=${showId} --apply. Do not settle the rows by hand and do not ask the owner (BRO-9070).`,
        severity: 'warning',
        disposition: 'digest',
        cooldownHours: 20,
      });
      raised++;
    } catch (err) {
      failed++;
      console.error(`[coverage-holes] alert for ${showId} failed: ${err.message}`);
    }
  }
  if (failed) process.exitCode = 1;
  return raised;
}

module.exports = { REVOTE_DUE, settlerWillTake, alert, agedOutResolvable, sweep, summary, countsReport, settlerStuck, unsettledRows, normUrl, loadDecisions, scorerVerdict, LEDGER };

if (require.main === module) {
  (async () => {
    const out = sweep({ days: Number(arg('days') || 120), only: arg('show'), recentDays: Number(arg('recent-days') || 14) });
    const text = summary(out);
    console.log(text);
    const list = arg('list');
    if (list && out[list]) for (const r of out[list]) console.log(JSON.stringify(r));
    if (arg('json')) fs.writeFileSync(arg('json'), JSON.stringify(out, null, 2));
    if (arg('counts')) fs.writeFileSync(arg('counts'), JSON.stringify(countsReport(out), null, 2) + '\n');
    if (process.env.GITHUB_STEP_SUMMARY) {
      try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Coverage holes\n\`\`\`\n${text}\n\`\`\`\n`); } catch { /* cosmetic */ }
    }
    if (process.argv.includes('--alert')) console.log(`alert: ${await alert(out, { only: arg('show') })} recently opened show(s) routed to the digest`);
    // D only counts when published: a blocked URL the rebuild already drops is hygiene, not a leak.
    if (process.argv.includes('--strict') && (out.A.length || out.B.length || out.C.length || out.D.some((r) => r.published) || out.unreadable)) process.exit(1);
  })().catch((err) => { console.error(`[coverage-holes] ${err.stack || err.message}`); process.exitCode = 1; });
}
