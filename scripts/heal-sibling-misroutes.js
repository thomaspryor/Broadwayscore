#!/usr/bin/env node
/**
 * BRO-9345: move reviews sitting on the wrong same-title production, when there is proof (scripts/lib/sibling-misroute-heal.js).
 *
 *   node scripts/heal-sibling-misroutes.js            # dry run
 *   node scripts/heal-sibling-misroutes.js --apply [--max=60]
 *
 * Takes the reroute hits of audit-sibling-title-misroute.js --json, so the detector and the heal cannot disagree, and
 * moves them with rehome-listed-reviews.js. When the target page already counts the same article, the misfiled copy is
 * flagged wrongProduction instead (nothing is deleted). Runs in check-corpus-drift.yml before the audits. More than
 * --max moves at once means the router itself is probably wrong: exit 1, nothing written.
 * Kill switch: SIBLING_MISROUTE_HEAL_DISABLED=true.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { hasHelpFlag } = require('./lib/cli-help');
const { healProof, houseHadAnotherRun } = require('./lib/sibling-misroute-heal');
const { plan, applyMoves } = require('./rehome-listed-reviews');
const { EXCERPT_FIELDS } = require('./lib/excerpt-fields');
const { urlKey } = require('./lib/orphan-production-clusters');
const { isIncludableForRebuild, shouldSkipWrongProductionAudit } = require('./lib/review-guards');
const { laneBypasses } = require('./lib/opening-night-lane/trust-model');
const leaseGuard = require('./lib/opening-night-lane/lease-guard');
const { safeWriteReview, invalidateWrongProductionAutoClear } = require('./lib/review-write-guard');

const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'data', 'review-texts'); // the tree the audit reads

/** True when `targetId` already counts the article in `review`: only then may the misfiled copy stop counting. */
function targetCounts(dir, target, review) {
  const targetId = target.id;
  let files;
  try { files = fs.readdirSync(path.join(dir, targetId)).filter((f) => f.endsWith('.json')); } catch { return false; }
  return files.some((f) => {
    const file = path.join(dir, targetId, f);
    let d;
    try { d = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return false; }
    // Never hide the richer copy behind a stub: the one that stays must hold at least as much text and a score if this one does.
    return !!d.url && urlKey(d.url) === urlKey(review.url) && !d.duplicateOf && isIncludableForRebuild(d, target, file)
      && textLength(d) >= textLength(review) && (!scored(review) || scored(d))
      && (!excerpted(review) || excerpted(d) || textLength(d) > 0);
  });
}

const textLength = (d) => String(d.fullText || '').trim().length;
const scored = (d) => d.originalScore != null || d.originalScoreNormalized != null || !!d.aggregatorStars || d.assignedScore != null || !!d.llmScore;
const excerpted = (d) => [d.excerpt, ...EXCERPT_FIELDS.map((f) => d[f])].some(Boolean);

/** Files in the same folder marked as a duplicate of `rel`. Moving `rel` alone would leave them pointing at nothing. */
function localCopies(dir, rel) {
  const [show, file] = rel.split('/');
  return fs.readdirSync(path.join(dir, show)).filter((f) => f.endsWith('.json') && f !== file).flatMap((f) => {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(dir, show, f), 'utf8'));
      return d.duplicateOf === file ? [{ rel: `${show}/${f}`, url: d.url, text: textLength(d), done: !!d.wrongProduction, lane: laneBypasses(d, 'wrongProduction'),
        held: !d.wrongProduction && (!!d._locked || shouldSkipWrongProductionAudit(d)) }] : [];
    } catch { return []; }
  });
}

/** Pure apart from reading `dir`: what to move, what to flag, what to leave. */
function healPlan(hits, shows, dir, { leased = new Set() } = {}) {
  const byId = new Map(shows.map((s) => [s.id, s]));
  const spec = {};
  const allowUndated = new Set();
  const left = [];
  const copies = new Map();
  for (const h of hits) {
    const rel = `${h.showId}/${h.file}`;
    const review = JSON.parse(fs.readFileSync(path.join(dir, rel), 'utf8'));
    const proof = healProof(h, review, byId.get(h.showId), byId.get(h.targetShowId));
    if (!proof) { left.push({ rel, targetId: h.targetShowId, why: 'no-proof' }); continue; }
    // The push undoes changes under a show the opening-night lane holds, one side at a time, which would split a move.
    if (leased.has(h.showId) || leased.has(h.targetShowId)) { left.push({ rel, targetId: h.targetShowId, why: 'opening-night-lease' }); continue; }
    if (proof === 'venue-in-url' && houseHadAnotherRun(review, byId.get(h.targetShowId), shows)) { left.push({ rel, targetId: h.targetShowId, why: 'undated-and-that-house-had-two-runs' }); continue; }
    const mine = localCopies(dir, rel);
    // The rebuild ignores a flag on an opening-night copy, so even a flagged one could count once its original is gone.
    if (mine.some((c) => c.lane)) { left.push({ rel, targetId: h.targetShowId, why: 'has-an-opening-night-copy' }); continue; }
    // A locked or person-cleared copy cannot be flagged, so moving its original would leave it counting here.
    if (mine.some((c) => c.held)) { left.push({ rel, targetId: h.targetShowId, why: 'has-a-held-copy' }); continue; }
    if (mine.some((c) => !c.url || urlKey(c.url) !== urlKey(review.url))) { left.push({ rel, targetId: h.targetShowId, why: 'has-a-copy-with-another-url' }); continue; }
    // The proof read this file's text only, and moving a stub would leave the full review hidden here.
    if (mine.some((c) => c.text > textLength(review))) { left.push({ rel, targetId: h.targetShowId, why: 'a-copy-has-more-text' }); continue; }
    copies.set(rel, mine.filter((c) => !c.done));
    (spec[h.targetShowId] ||= []).push(rel);
    if (proof === 'venue-in-url') allowUndated.add(rel);
  }
  const planned = plan(spec, shows, dir, { allowUndated });
  const { skipped } = planned;
  // Another file holds the same text, so the move would set this one's text and scores aside. Which of the two is
  // filed right is a person's call.
  const twins = new Map(planned.borrowed.map((b) => [b.rel, b.twin]));
  const relOf = (m) => `${m.host}/${path.basename(m.from)}`;
  const moves = planned.moves.filter((m) => !twins.has(relOf(m)));
  for (const m of planned.moves) if (twins.has(relOf(m))) left.push({ rel: relOf(m), targetId: m.target.id, why: `same-text-as ${twins.get(relOf(m))}` });
  // The article already sits on its own page: this copy only needs to stop counting here.
  const isCopy = (s) => (s.why === 'same-url-on-target' || s.why === 'already-on-target')
    && targetCounts(dir, byId.get(s.targetId), JSON.parse(fs.readFileSync(path.join(dir, s.rel), 'utf8')));
  const flags = skipped.filter(isCopy).map((s) => ({ ...s, target: byId.get(s.targetId) }));
  left.push(...skipped.filter((s) => !isCopy(s)));
  // A moved file takes its local copies' reason not to count with it, so they are flagged in the same run.
  for (const m of moves) {
    for (const c of copies.get(relOf(m)) || []) flags.push({ rel: c.rel, targetId: m.target.id, target: m.target, neverCounted: true });
  }
  return { moves, flags, left };
}

function flagCopy(dir, { rel, targetId, target, neverCounted }) {
  const file = path.join(dir, rel);
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (laneBypasses(d, 'wrongProduction') || shouldSkipWrongProductionAudit(d)) return false;
  // Checked again here: an earlier flag of this run may have hidden the copy that counted.
  if (!neverCounted && !targetCounts(dir, target, d)) return false;
  d.wrongProduction = true;
  invalidateWrongProductionAutoClear(d);
  d.wrongProductionReason = `sibling-misroute: this article is about ${targetId}, which already has it`;
  const res = safeWriteReview(file, d);
  if (res && res.wrote === false) throw new Error(`${rel}: not flagged (${res.skipped || res.reason || 'write refused'})`);
  return true;
}

/** Drop hits the baseline records as confirmed false positives: the audit keeps listing them, the heal must not act. */
function notBaselined(hits, file = path.join(ROOT, 'data', 'audit', 'sibling-title-misroute-baseline.json')) {
  const key = (h) => `${h.type}:${h.showId}:${h.file}:${h.targetShowId || ''}`;
  const held = new Set(JSON.parse(fs.readFileSync(file, 'utf8')).hits.map(key));
  return hits.filter((h) => !held.has(key(h)));
}

function main(argv) {
  if (hasHelpFlag(argv)) { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); return 0; }
  if (process.env.SIBLING_MISROUTE_HEAL_DISABLED === 'true') { console.log('disabled by SIBLING_MISROUTE_HEAL_DISABLED'); return 0; }
  const max = Number((argv.find((a) => a.startsWith('--max=')) || '--max=60').slice(6));
  if (!Number.isInteger(max) || max < 0) { console.error('--max needs a whole number'); return 2; }
  const out = execFileSync(process.execPath, [path.join(__dirname, 'audit-sibling-title-misroute.js'), '--json'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28 });
  const audit = JSON.parse(out);
  if (!audit.scanned) { console.error('audit scanned no review files'); return 2; }
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8'));
  leaseGuard.syncNow(); // on CI: the push re-syncs right before it enforces, so read the same leases
  const leased = new Set(leaseGuard.writeBlockedShowIds().shows);
  const { moves, flags, left } = healPlan(notBaselined(audit.reroute), raw.shows || raw, DIR, { leased });
  for (const m of moves) console.log(`move ${m.host}/${path.basename(m.from)} -> ${m.target.id}`);
  for (const f of flags) console.log(`flag ${f.rel} (already on ${f.targetId})`);
  for (const l of left) console.log(`left ${l.rel} -> ${l.targetId}: ${l.why}`);
  console.log(`to move: ${moves.length}, to flag: ${flags.length}, left for the audit: ${left.length}`);
  if (!argv.includes('--apply')) return 0;
  if (moves.length + flags.length > max) { console.error(`refused: ${moves.length + flags.length} changes is over --max=${max}; check the router before moving this many`); return 1; }
  applyMoves(moves);
  const flagged = flags.filter((f) => flagCopy(DIR, f)).length;
  console.log(`moved ${moves.length}, flagged ${flagged}`);
  return 0;
}

if (require.main === module) require('./lib/exit-flushed.js').exitFlushed(main(process.argv.slice(2)));
module.exports = { healPlan, flagCopy, notBaselined };
