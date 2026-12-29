#!/usr/bin/env node
'use strict';
/**
 * gap-close-corroborated.js — BRO-8691: close open review-text gaps whose stored
 * text independent copies have already matched (gap-corroborated-complete).
 * Writes the corroboratedComplete breadcrumb and sets the tier through the
 * rebuild's own classifier write-back (complete while the breadcrumb's hash
 * matches), then commits and pushes the review-texts repo. Run by
 * gap-recovery-nightly.js after the live run; safe to run by hand.
 *
 * Usage:
 *   node scripts/gap-close-corroborated.js            # dry run: lists what would close
 *   node scripts/gap-close-corroborated.js --apply    # writes + commits + pushes
 *   [--limit=N] [--show=ID] [--ledger=PATH] [--json=PATH]
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
require('./lib/cli-help').exitOnHelp(module);

const fs = require('fs');
const os = require('os');
const path = require('path');
const CC = require('./lib/gap-corroborated-complete');
const L = require('./lib/gap-recovery-ledger');

const argv = process.argv.slice(2);
const arg = (n) => { const h = argv.find((a) => a.startsWith(`--${n}=`)); return h ? h.slice(n.length + 3) : null; };
const APPLY = argv.includes('--apply');
const LIMIT = parseInt(arg('limit') || '0', 10) || 0;
const ROOT = path.join(__dirname, '..');

function showsMap() {
  const local = path.join(ROOT, 'data', 'shows.json');
  const p = process.env.SHOWS_JSON_PATH || (fs.existsSync(local) ? local : path.join(os.homedir(), 'broadway-scorecard-data', 'shows.json'));
  const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  return new Map((Array.isArray(raw) ? raw : raw.shows || []).filter((s) => s && s.id).map((s) => [s.id, s]));
}

function main() {
  require('./lib/load-env').loadEnv(ROOT);
  const ks = L.killSwitchActive();
  if (ks.active && APPLY) { console.log(`gap-close-corroborated: kill switch active (${ks.why}); nothing done.`); return 0; }
  const dir = process.env.REVIEW_TEXTS_DIR || require('./lib/review-texts-dir').resolveReviewTextsDir();
  // Judge the texts origin holds now (same fast-forward-only sync the driver runs before planning):
  // a stale clone could vouch for a text another job already replaced.
  if (APPLY) {
    const { syncCheckoutToOrigin } = require('./lib/review-texts-checkpoint');
    const sync = require('./lib/review-texts-lock').withReviewTextsLock('gap-close-corroborated:sync', () => syncCheckoutToOrigin(fs.realpathSync(dir)));
    console.log(`  review-texts sync: ${sync.ok ? 'up to date with origin/main' : `refused (${sync.reason})`}`);
    if (!sync.ok) return 1;
  }
  const ledgerPath = arg('ledger') || L.ledgerPathDefault();
  const index = L.indexRows(L.readRows(ledgerPath));
  const regRaw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'outlet-registry.json'), 'utf8'));
  const { scanCorpus } = require('./lib/text-gap-metric');
  const scan = scanCorpus({ dir, shows: showsMap(), outlets: regRaw.outlets || regRaw, nowMs: Date.now(), showFilter: arg('show') });
  const hits = [];
  const why = {};
  for (const row of scan.rows) {
    if (!row.open || !CC.ELIGIBLE_CLASSES.has(row.gapClass)) continue;
    const key = `${row.showId}/${row.file}`;
    const rows = index.get(key);
    if (!rows) continue;
    let review;
    try { review = JSON.parse(fs.readFileSync(path.join(dir, row.showId, row.file), 'utf8')); } catch { continue; }
    const proof = CC.corroboratedComplete(L.liveRows(rows), { review, gapClass: row.gapClass });
    const k = proof.ok ? `close:${proof.reason}` : proof.reason.split(':')[0];
    why[k] = (why[k] || 0) + 1;
    if (proof.ok) hits.push({ key, gapClass: row.gapClass, proof });
  }
  // Re-check breadcrumbs already written: a tightened rule withdraws earlier closes.
  const revokes = [];
  const { listShowDirs } = require('./lib/list-show-dirs');
  for (const show of listShowDirs(dir, { silent: true })) {
    if (arg('show') && show !== arg('show')) continue;
    let files = [];
    try { files = fs.readdirSync(path.join(dir, show)).filter((f) => f.endsWith('.json')); } catch { continue; }
    for (const f of files) {
      let review;
      try { review = JSON.parse(fs.readFileSync(path.join(dir, show, f), 'utf8')); } catch { continue; }
      if (!review || !review.corroboratedComplete) continue;
      const v = CC.breadcrumbToRevoke(review);
      if (v.revoke) revokes.push({ key: `${show}/${f}`, reason: v.reason });
    }
  }
  if (revokes.length) console.log(`  revoke ${revokes.length} earlier close(s):`);
  for (const r of revokes.slice(0, 40)) console.log(`  revoke ${r.key}  ${r.reason}`);
  const todo = LIMIT ? hits.slice(0, LIMIT) : hits;
  console.log(`gap-close-corroborated ${APPLY ? 'APPLY' : 'DRY RUN'}: ${hits.length} corroborated complete (${todo.length} this run); ${JSON.stringify(why)}`);
  for (const h of todo.slice(0, 40)) console.log(`  ${h.key}  ${h.gapClass}  ${h.proof.reason}  ${h.proof.sources.map((s) => s.strategy).join('+')}`);
  if (arg('json')) fs.writeFileSync(arg('json'), JSON.stringify({ total: hits.length, why, items: todo.map((h) => ({ key: h.key, gapClass: h.gapClass, rule: h.proof.reason, sources: h.proof.sources })) }, null, 2));
  if (!APPLY || (!todo.length && !revokes.length)) return 0;

  const { withReviewTextsLock } = require('./lib/review-texts-lock');
  const { readReviewForUpdate, persistReviewSnapshot } = require('./lib/persist-review-snapshot');
  const { checkpointReviewTexts } = require('./lib/review-texts-checkpoint');
  const { classifyTierWriteBack, applyTierResultInMemory } = require('./lib/content-tier-reason-sync');
  const written = [];
  const nowIso = new Date().toISOString();
  for (const h of todo) {
    const filePath = path.join(dir, h.key);
    try { withReviewTextsLock(`gap-close-corroborated:${h.key}`, () => {
      const data = readReviewForUpdate(filePath);
      // Fresh read under the lock: the proof must still hold for the text on disk now.
      const again = CC.corroboratedComplete(L.liveRows(index.get(h.key) || []), { review: data, gapClass: h.gapClass });
      if (!again.ok) { console.log(`  skip ${h.key}: ${again.reason} on re-read`); return; }
      Object.assign(data, CC.corroboratedCompletePatch(data, again, { nowIso }));
      // The tier comes from the classifier, exactly as the next rebuild will compute it (it honours the breadcrumb).
      const { tierResult } = classifyTierWriteBack(data);
      if (tierResult.contentTier !== 'complete') { console.log(`  skip ${h.key}: classifier says ${tierResult.contentTier} (${tierResult.tierReason})`); return; }
      applyTierResultInMemory(data, tierResult);
      persistReviewSnapshot({ filePath, data, trailingNewline: true });
      written.push(filePath);
    }); } catch (e) { console.log(`  skip ${h.key}: ${e.message}`); }
  }
  let revoked = 0;
  for (const r of revokes) {
    const filePath = path.join(dir, r.key);
    try { withReviewTextsLock(`gap-close-corroborated:revoke:${r.key}`, () => {
      const data = readReviewForUpdate(filePath);
      if (!CC.breadcrumbToRevoke(data).revoke) return;
      delete data.corroboratedComplete;
      // A 'complete' pin beside a breadcrumb is the closer's own first-version pin (an owned record is
      // never closed), so it goes too. The withdrawal stamp keeps a rebase restore from putting either
      // back (review-write-guard CLEAR_BREADCRUMBS).
      const pinCleared = data.manualContentTier === 'complete';
      if (pinCleared) delete data.manualContentTier;
      data.corroboratedCompleteClearReason = { at: nowIso, reason: r.reason, pinCleared };
      applyTierResultInMemory(data, classifyTierWriteBack(data).tierResult);
      persistReviewSnapshot({ filePath, data, trailingNewline: true });
      written.push(filePath);
      revoked++;
    }); } catch (e) { console.log(`  skip revoke ${r.key}: ${e.message}`); }
  }
  console.log(`  wrote ${written.length} file(s) (${revoked} revoked)`);
  if (!written.length) return 0;
  const res = checkpointReviewTexts({
    repoDir: dir, paths: written,
    message: `data: close ${written.length - revoked} / revoke ${revoked} corroborated-complete review texts (BRO-8691)`,
    meta: { source: 'gap-close-corroborated' },
  });
  console.log(`  [checkpoint] committed ${res.committed} pushed ${res.pushed}; ${res.landed.length} landed, ${res.notLanded.length} not landed`);
  return res.notLanded.length ? 1 : 0;
}

try { process.exitCode = main(); } catch (e) { console.error(`gap-close-corroborated: ${e.stack || e.message}`); process.exitCode = 1; }
