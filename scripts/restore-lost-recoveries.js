#!/usr/bin/env node
'use strict';
/**
 * restore-lost-recoveries.js (BRO-8632): put back gap-recovered review texts
 * that a later writer replaced with a shorter one (the case the collector guard
 * in scripts/lib/gap-reopen-cause.js now refuses). The recovered text is read
 * from the ledger row's pushedBlob in the review-texts repo.
 *
 * A review is restored only when its latest ledger row is 'recovered' or a
 * 'reopened' lost/not-complete row (nothing newer is in flight), its url still
 * points at the recovered article, and recoveredTextDowngrade() says the
 * current text is the kind of shrink the guard now blocks. The restored text
 * is flagged for rescore and lands through checkpointReviewTexts, which writes
 * the 'recovered' ledger row.
 *
 *   node scripts/restore-lost-recoveries.js            # dry run: list what would be restored
 *   node scripts/restore-lost-recoveries.js --apply    # write, commit, push, record
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const L = require('./lib/gap-recovery-ledger');
const G = require('./lib/gap-reopen-cause');

const APPLY = process.argv.includes('--apply');
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log('Usage: node scripts/restore-lost-recoveries.js [--apply]\n  Restores gap-recovered review texts a later writer replaced with a shorter one (BRO-8632).\n  Default is a dry run that lists them; --apply writes, commits, pushes and records the ledger rows.');
  process.exit(0);
}
// Copied from the recovered blob. Fields the blob lacks are left alone, except
// the teaser-describing ones in CLEAR_IF_ABSENT, which would contradict the restored body.
const TEXT_FIELDS = ['fullText', 'contentTier', 'contentTierReason', 'textQuality', 'textStatus', 'textWordCount', 'wordCount', 'isFullReview', 'fetchMethod', 'sourceMethod', 'textFetchedAt', 'textRecoveryProvenance', 'archivePath', 'incompleteReason', 'incompleteDetail', 'truncationSignals'];
const CLEAR_IF_ABSENT = new Set(['incompleteReason', 'incompleteDetail', 'truncationSignals', 'contentTierReason']);
const REJECTION_FIELDS = ['wrongShow', 'wrongProduction', 'wrongArticle', 'isRoundupArticle', 'nonReview', 'wrongFullText', 'duplicateOf', 'duplicateTextOf', 'crossOutletDuplicate', 'isSyndicatedDuplicate', '_locked'];
const REOPEN_LOST = new Set(['recovered_text_lost', 'recovered_file_not_complete']);

function blobJson(repo, sha) {
  try { return JSON.parse(execFileSync('git', ['-C', repo, 'cat-file', '-p', sha], { encoding: 'utf8', maxBuffer: 1e8 })); } catch { return null; }
}

/** Pure: which reviews to restore. */
function planRestores(rows, { readCurrent, readBlob }) {
  const { urlCanonicallyChanged } = require('./lib/url-change-invariant');
  const out = [];
  for (const [key, list] of L.indexRows(rows)) {
    // Lifecycle rows only: a failed retry (rejected / no_evidence) after a
    // reopen leaves the text just as lost; an in-flight pending_push does not.
    const last = list.filter((r) => r.outcome === 'recovered' || r.outcome === 'pending_push' || r.outcome === 'reopened').slice(-1)[0];
    if (!last) continue;
    if (!(last.outcome === 'recovered' || (last.outcome === 'reopened' && REOPEN_LOST.has(last.reason)))) continue;
    const rec = [...list].reverse().find((r) => r.outcome === 'recovered' && r.pushedBlob);
    if (!rec) continue;
    const current = readCurrent(key);
    if (!current) continue;
    if (G.deliberateTrimMarker(current)) continue; // cut on purpose (joint split, isolated column)
    if (REJECTION_FIELDS.some((f) => current[f] != null && current[f] !== false && current[f] !== '')) continue; // judged since: never undo a verdict
    const cv = current.contentVerification;
    if (cv && (cv.wrongArticle || cv.wrongProduction || cv.isValid === false)) continue;
    if (current.manualContentTier === 'complete' || current.manualReview || current.humanReviewText) continue; // hand-supplied text wins
    if (!String(current.fullText || '').trim()) continue; // emptied on purpose (quarantine); the push restore owns blanks
    const recovered = readBlob(rec.pushedBlob);
    if (!recovered || !G.isRecoveredText(recovered)) continue;
    if (current.url && recovered.url && urlCanonicallyChanged(recovered.url, current.url)) continue;
    const cur = typeof current.fullText === 'string' ? current.fullText : '';
    const gate = G.recoveredTextDowngrade(recovered, cur);
    if (!gate.skip) continue;
    out.push({ key, rec, recovered, current, from: cur.trim().length, to: recovered.fullText.trim().length });
  }
  return out;
}

function main() {
  const { resolveReviewTextsDir } = require('./lib/review-texts-dir');
  const dir = process.env.REVIEW_TEXTS_DIR || resolveReviewTextsDir();
  const repo = fs.realpathSync(dir);
  const CP = require('./lib/review-texts-checkpoint');
  const ledgerPath = L.ledgerPathDefault();
  if (APPLY) {
    // No driver / Wayback run may write these files between our read and push.
    const { acquireRunLock, RunLockBusyError } = require('./lib/recovery-run-lock');
    try { acquireRunLock('restore-lost-recoveries'); } catch (e) { if (e instanceof RunLockBusyError) { console.error(`gap-recovery run lock busy (${e.message}); not restoring`); return 3; } throw e; }
  }
  const run = () => {
    if (APPLY) {
      const sync = CP.syncCheckoutToOrigin(repo); // under the review-texts lock, as it requires
      if (!sync.ok) { console.error(`review-texts not in sync with origin (${sync.reason}); not restoring`); return 2; }
    }
    return restore({ repo, CP, ledgerPath });
  };
  return APPLY ? require('./lib/review-texts-lock').withReviewTextsLock('restore-lost-recoveries', run) : run();
}

function restore({ repo, CP, ledgerPath }) {
  const rows = L.readRows(ledgerPath);
  const plan = planRestores(rows, {
    readCurrent: (key) => { try { return JSON.parse(fs.readFileSync(path.join(repo, key), 'utf8')); } catch { return null; } },
    readBlob: (sha) => blobJson(repo, sha),
  });
  console.log(`${plan.length} recovered text(s) replaced by a shorter one${APPLY ? '' : ' (dry run)'}`);
  for (const p of plan) console.log(`  ${p.key}  ${p.rec.strategy}  ${p.from} -> ${p.to}ch  (now ${p.current.fetchMethod || '?'})`);
  if (!APPLY || !plan.length) return 0;

  const { markRescoreNeeded } = require('./lib/rescore-flagging');
  const { readReviewForUpdate, persistReviewViaSafeWrite } = require('./lib/persist-review-snapshot');
  const paths = [];
  const expected = new Map(); // checkpoint confirms OUR text landed, not another writer's
  const attempts = {};
  for (const p of plan) {
    const abs = path.join(repo, p.key);
    // Same guarded write the recovery engine uses (gap-acceptance, BRO-7171):
    // three-way merge onto disk, then safeWriteReview's field guards.
    const data = readReviewForUpdate(abs);
    for (const f of TEXT_FIELDS) { if (f in p.recovered) data[f] = p.recovered[f]; else if (CLEAR_IF_ABSENT.has(f)) delete data[f]; }
    markRescoreNeeded(data, 'gap-recovered text restored after a shorter overwrite (BRO-8632)', undefined, { requeue: true });
    const res = persistReviewViaSafeWrite({ filePath: abs, data, trailingNewline: true });
    if (!res || !res.wrote) { console.log(`  not restored ${p.key}: write guard refused (${(res && (res.reason || res.blocked)) || 'no write'})`); continue; }
    paths.push(abs);
    expected.set(abs, CP.contentKey(fs.readFileSync(abs, 'utf8')));
    attempts[p.key] = { reviewKey: p.key, gapClass: p.rec.gapClass, strategy: p.rec.strategy, url: p.rec.url, bytesBefore: p.from, bytesAfter: p.recovered.fullText.length, runId: 'bro-8632-restore' };
  }
  if (!paths.length) return 0;
  const res = CP.checkpointReviewTexts({
    repoDir: repo, paths, expected,
    message: `fix: restore ${paths.length} gap-recovered texts overwritten by shorter re-fetches (BRO-8632)`,
    onLanded: (landed) => {
      const info = L.landingInfo({ ...landed, path: landed.path || landed.abs || landed.rel }, (k) => attempts[k]);
      if (info) L.appendRows(L.landingRows({ ...landed, path: landed.path || landed.abs || landed.rel }, info), ledgerPath);
    },
    meta: { source: 'restore-lost-recoveries', attempts },
  });
  console.log(`pushed=${res.pushed} commit=${res.commit} landed=${res.landed.length} notLanded=${res.notLanded.length}`);
  return res.notLanded.length ? 1 : 0;
}

if (require.main === module) process.exitCode = main();
module.exports = { planRestores, TEXT_FIELDS };
