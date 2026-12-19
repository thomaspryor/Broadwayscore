#!/usr/bin/env node
'use strict';
/**
 * backtest-held-out-settler.js (BRO-9281): replay the held-out settler's model vote on review files a person already
 * ruled on, and count how often the vote agrees. Ground truth:
 *   release  a person cleared the exclusion with a fix plan on this same body (approvedFixes entry bound to the
 *            current url + body, not by a settler)
 *   stands   a person wrote a "manual ..." exclusion reason (not a review / wrong production / wrong show), or kept a
 *            cross-show URL flag (data/audit/cross-show-url-flags-reviewed.json), and the file is still excluded
 * Hard cases first: files that pass the held-out queue's own signals (complete text, names the cast, has a score).
 *
 *   node scripts/backtest-held-out-settler.js [--per-side=30] [--max-usd=3] [--seed=1] [--json=PATH]
 *
 * Prints file names, truth, votes and outcome only, never review text. Costs model calls (OpenAI, Gemini, Claude
 * when their keys are set). Writes nothing to the corpus.
 */
require('./lib/llm-usage-install');
const { hasHelpFlag } = require('./lib/cli-help.js');
if (hasHelpFlag(process.argv.slice(2))) { console.log(require('fs').readFileSync(__filename, 'utf8').split('*/')[0]); process.exit(0); }
const fs = require('fs');
const path = require('path');
const S = require('./lib/held-out-settlement');
const { approvedFixBinding } = require('./lib/approved-fix-flag');
const { buildVoters, castVote } = require('./lib/model-vote');

const ROOT = path.join(__dirname, '..');
const arg = (n) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
const PER_SIDE = Number(arg('per-side') || 30);
let seed = Number(arg('seed') || 1);
const rand = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
const RELEASE_FIELDS = new Set(['isNonReview', 'wrongProduction', 'wrongShow', 'wrongArticleManualClear', 'nonReviewManualClear', 'wrongProductionManualClear', 'wrongShowManualClear', 'rejectionReason']);
const SETTLERS = new Set(['coverage-holes-settler', S.SETTLER]);

function truthOf(d, key, reviewed) {
  if (Object.prototype.hasOwnProperty.call(reviewed, key)) return /flag stands/.test(reviewed[key]) ? 'stands' : null;
  const b = approvedFixBinding(d);
  const human = (d.approvedFixes || []).filter((a) => RELEASE_FIELDS.has(a.field) && !SETTLERS.has(a.by)
    && (a.newValue === false || a.newValue === null || (a.newValue === true && /ManualClear/.test(a.field)))
    && a.boundTo && a.boundTo.url === b.url && a.boundTo.contentHash === b.contentHash);
  if (human.length) return 'release';
  const manual = ['isNonReviewReason', 'wrongProductionReason', 'wrongShowReason', 'rejectionReasoning']
    .some((k) => typeof d[k] === 'string' && /^\s*manual/i.test(d[k]));
  if (manual && (d.isNonReview === true || d.wrongProduction === true || d.wrongShow === true || d.rejectionReason)) return 'stands';
  return null;
}

async function main() {
  const { ownShowTextEvidence } = require('./lib/own-show-text-evidence');
  const { hasScore } = require('./lib/held-out-queue');
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8'));
  const shows = Array.isArray(raw) ? raw : raw.shows || [];
  const byId = new Map(shows.map((s) => [s.id, s]));
  let reviewed = {};
  try { reviewed = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'audit', 'cross-show-url-flags-reviewed.json'), 'utf8')); } catch { /* none */ }
  const dir = path.join(ROOT, 'data', 'review-texts');
  const pool = { release: [], stands: [] };
  for (const showId of fs.readdirSync(dir)) {
    if (showId.startsWith('.') || showId.startsWith('_') || !byId.has(showId)) continue;
    let names = [];
    try { names = fs.readdirSync(path.join(dir, showId)); } catch { continue; }
    for (const name of names) {
      if (!name.endsWith('.json') || name.startsWith('_')) continue;
      let d;
      try { d = JSON.parse(fs.readFileSync(path.join(dir, showId, name), 'utf8')); } catch { continue; }
      if (String(d.fullText || '').length < 800) continue; // no text, nothing to vote on
      const key = `${showId}/${name}`;
      const truth = truthOf(d, key, reviewed);
      if (!truth) continue;
      const hard = d.contentTier === 'complete' && hasScore(d) && ownShowTextEvidence(d.fullText, byId.get(showId)).strong;
      pool[truth].push({ key, showId, hard, r: rand() });
    }
  }
  const pick = (rows) => rows.sort((a, b) => (Number(b.hard) - Number(a.hard)) || (a.r - b.r)).slice(0, PER_SIDE);
  const sample = [...pick(pool.release).map((x) => ({ ...x, truth: 'release' })), ...pick(pool.stands).map((x) => ({ ...x, truth: 'stands' }))];
  const { voters, totalUsd } = buildVoters({ maxUsd: Number(arg('max-usd') || 3) });
  console.log(`[backtest] pool: ${pool.release.length} human releases, ${pool.stands.length} human-kept exclusions; sample ${sample.length}; voters: ${voters.map((v) => v.model).join(', ')}`);
  const results = [];
  for (const row of sample) {
    if (totalUsd() >= Number(arg('max-usd') || 3)) { console.log('[backtest] spend cap reached; the rest is not counted'); break; }
    const d = JSON.parse(fs.readFileSync(path.join(dir, row.key), 'utf8'));
    const show = byId.get(row.showId);
    const votes = await castVote(voters, S.buildPrompt(show, d, S.siblingProductions(show, shows)), S.parseVerdict);
    const tally = S.tallyVotes(votes);
    // The deployed rule (unanimous "review" releases; 2-1 is kept held), not a plain majority.
    const dec = S.releaseDecision(tally);
    const decided = dec === 'not-unanimous' ? 'split' : dec;
    const res = { file: row.key, truth: row.truth, hard: row.hard, decided, votes: votes.map((v) => `${v.model}=${v.verdict || 'err'}`).join(' ') };
    results.push(res);
    console.log(`[backtest] ${res.truth.padEnd(7)} ${res.hard ? 'hard' : 'easy'} -> ${String(res.decided).padEnd(9)} ${res.file} (${res.votes})`);
  }
  const count = (f) => results.filter(f).length;
  const summary = {
    releaseTruth: count((r) => r.truth === 'release'),
    releasedCorrectly: count((r) => r.truth === 'release' && r.decided === 'release'),
    standsTruth: count((r) => r.truth === 'stands'),
    wronglyReleased: count((r) => r.truth === 'stands' && r.decided === 'release'),
    wronglyKept: count((r) => r.truth === 'release' && r.decided === 'stands'),
    splitOrNoQuorum: count((r) => r.decided === 'split' || r.decided === 'no-quorum'),
    usd: Number(totalUsd().toFixed(3)),
  };
  console.log(`[backtest] ${JSON.stringify(summary)}`);
  if (arg('json')) fs.writeFileSync(arg('json'), JSON.stringify({ summary, results }, null, 2));
}

main().catch((e) => { console.error(e.stack || e.message); process.exitCode = 1; });
