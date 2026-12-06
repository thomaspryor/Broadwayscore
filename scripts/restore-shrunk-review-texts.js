#!/usr/bin/env node
'use strict';
/**
 * restore-shrunk-review-texts.js (BRO-8646): put back review texts that a
 * writer replaced with a shorter text dropping the review's prose (the write
 * the review-text-downgrade-guard now refuses), from the review-texts git
 * history. Input is a TSV of `<review key>\t<commit that shrank it>`; the text
 * is read from that commit's parent.
 *
 * A row is restored only when the file's current text is still the shrunk one
 * (same length as at the commit, +-2%), its url still matches, no verdict or
 * deliberate trim has been set since, and textDowngrade() says the shrink is
 * one it refuses. The restored text is flagged for rescore, written through
 * persistReviewViaSafeWrite, and landed by checkpointReviewTexts.
 *
 *   node scripts/restore-shrunk-review-texts.js --list=<tsv>           # dry run
 *   node scripts/restore-shrunk-review-texts.js --list=<tsv> --apply   # write, commit, push
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { textDowngrade } = require('./lib/review-text-downgrade-guard');
const { deliberateTrimMarker } = require('./lib/gap-reopen-cause');
const { TEXT_FIELDS } = require('./restore-lost-recoveries');
// Teaser-describing fields the restored record must not keep when the full
// text lacked them (same list as restore-lost-recoveries' CLEAR_IF_ABSENT).
const CLEAR_IF_ABSENT = new Set(['incompleteReason', 'incompleteDetail', 'truncationSignals', 'contentTierReason']);

const REJECTION_FIELDS = ['wrongShow', 'wrongProduction', 'wrongArticle', 'isRoundupArticle', 'isNonReview', 'nonReview', 'duplicateOf', 'duplicateTextOf', '_locked'];

function arg(name) {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : null;
}
function show(repo, rev, key) {
  try { return JSON.parse(execFileSync('git', ['-C', repo, 'show', `${rev}:${key}`], { encoding: 'utf8', maxBuffer: 1e8, stdio: ['ignore', 'pipe', 'ignore'] })); } catch { return null; }
}

/** Pure: should this row be restored? Returns {ok, reason, before}. */
function planRow({ before, shrunk, current }) {
  if (!before || !shrunk) return { ok: false, reason: 'history unreadable' };
  if (!current) return { ok: false, reason: 'file gone' };
  const text = (r) => String(r.fullText || '').trim();
  // Already restored by an earlier run: only re-sync the text-describing fields.
  if (current.fullTextRestored && text(current) === text(before)) return { ok: true, resync: true, reason: 'already restored' };
  // Identity, not length: a different body of similar length is a correction.
  if (text(current) !== text(shrunk)) return { ok: false, reason: `text changed since (${text(shrunk).length} -> ${text(current).length}ch)` };
  if (current.url !== before.url) return { ok: false, reason: 'url changed since' };
  const flag = REJECTION_FIELDS.find((f) => current[f] != null && current[f] !== false && current[f] !== '');
  if (flag) return { ok: false, reason: `judged since (${flag})` };
  if (deliberateTrimMarker(current)) return { ok: false, reason: `deliberate trim (${deliberateTrimMarker(current)})` };
  if (current.manualContentTier === 'complete' || current.humanReviewText) return { ok: false, reason: 'hand-supplied text' };
  const v = textDowngrade(before, current);
  if (!v.block) return { ok: false, reason: `guard allows this shrink (${v.allowedBy || 'not a prose loss'})` };
  return { ok: true, reason: v.reason };
}

function main() {
  const list = arg('list');
  const APPLY = process.argv.includes('--apply');
  if (!list || process.argv.includes('--help')) {
    console.log('Usage: node scripts/restore-shrunk-review-texts.js --list=<tsv of key\\tcommit> [--apply]');
    return list ? 0 : 2;
  }
  const { resolveReviewTextsDir } = require('./lib/review-texts-dir');
  const repo = fs.realpathSync(process.env.REVIEW_TEXTS_DIR || resolveReviewTextsDir());
  const CP = require('./lib/review-texts-checkpoint');
  const rows = fs.readFileSync(list, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => l.split('\t'));
  const run = () => {
    if (APPLY) {
      const sync = CP.syncCheckoutToOrigin(repo);
      if (!sync.ok) { console.error(`review-texts not in sync with origin (${sync.reason}); not restoring`); return 2; }
    }
    const plan = [];
    for (const [key, commit] of rows) {
      const before = show(repo, `${commit}^`, key);
      const shrunk = show(repo, commit, key);
      let current = null;
      try { current = JSON.parse(fs.readFileSync(path.join(repo, key), 'utf8')); } catch { /* gone */ }
      const p = planRow({ before, shrunk, current });
      console.log(`${p.ok ? (p.resync ? 'RESYNC ' : 'RESTORE') : 'skip   '} ${key} ${p.ok ? `${String(current.fullText).length} -> ${String(before.fullText).length}ch` : `(${p.reason})`}`);
      if (p.ok) plan.push({ key, commit, before, resync: !!p.resync });
    }
    console.log(`${plan.length}/${rows.length} to restore${APPLY ? '' : ' (dry run)'}`);
    if (!APPLY || !plan.length) return 0;
    const { markRescoreNeeded } = require('./lib/rescore-flagging');
    const { readReviewForUpdate, persistReviewViaSafeWrite } = require('./lib/persist-review-snapshot');
    const paths = [];
    const expected = new Map();
    const before0 = new Map();
    for (const p of plan) {
      const abs = path.join(repo, p.key);
      before0.set(abs, fs.readFileSync(abs, 'utf8'));
      const data = readReviewForUpdate(abs);
      for (const f of TEXT_FIELDS) { if (f in p.before) data[f] = p.before[f]; else if (CLEAR_IF_ABSENT.has(f)) delete data[f]; }
      if (!p.resync) {
        data.fullTextRestored = { from: p.commit, reason: 'shorter re-fetch dropped the review prose (BRO-8646)', at: new Date().toISOString() };
        markRescoreNeeded(data, 'review text restored after a shorter overwrite (BRO-8646)', undefined, { requeue: true });
      }
      const res = persistReviewViaSafeWrite({ filePath: abs, data, trailingNewline: true });
      if (res && res.wrote && fs.readFileSync(abs, 'utf8') === before0.get(abs)) { console.log(`  unchanged ${p.key}`); continue; }
      if (!res || !res.wrote) { console.log(`  not restored ${p.key}: write guard refused (${(res && (res.skipped || res.reason)) || 'no write'})`); continue; }
      paths.push(abs);
      expected.set(abs, CP.contentKey(fs.readFileSync(abs, 'utf8')));
    }
    if (!paths.length) return 0;
    const res = CP.checkpointReviewTexts({ repoDir: repo, paths, expected, message: `fix: restore ${paths.length} review texts overwritten by shorter re-fetches (BRO-8646)`, meta: { source: 'restore-shrunk-review-texts' } });
    console.log(`pushed=${res.pushed} commit=${res.commit} landed=${res.landed.length} notLanded=${res.notLanded.length}`);
    return res.notLanded.length ? 1 : 0;
  };
  return APPLY ? require('./lib/review-texts-lock').withReviewTextsLock('restore-shrunk-review-texts', run) : run();
}

if (require.main === module) process.exitCode = main();
module.exports = { planRow };
