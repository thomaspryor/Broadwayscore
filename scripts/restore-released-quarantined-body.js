#!/usr/bin/env node
'use strict';
/**
 * restore-released-quarantined-body.js (BRO-2851): put a quarantined review
 * body back into fullText once its wrong-content verdict was released by a
 * human or an override, when the live fullText is missing or a shorter copy of
 * the same article. Rules: scripts/lib/quarantine-body.js
 * releasedBodyRestoreVerdict.
 *
 * Usage:
 *   node scripts/restore-released-quarantined-body.js --scan [--max=N]
 *   node scripts/restore-released-quarantined-body.js --file=<showId>/<file>.json [--apply]
 *   node scripts/restore-released-quarantined-body.js --moved [--apply --max=N]
 * --moved gives every review that was moved to its own run's page its parked text back (BRO-10035).
 * --scan lists candidates; exit 1 when more than --max (default 0). --empty lists only reviews with no live text at
 * all (daily in check-corpus-drift.js as parked-review-text). --file checks one record and, with --apply, writes it
 * (allowlisted for approved-fix run-script plans). Exit 1 when the record does
 * not qualify, so a plan action fails loudly.
 */
const fs = require('fs');
const path = require('path');
const { releasedBodyRestoreVerdict, restoreReleasedBody, movedToItsOwnRun, restoreDeps } = require('./lib/quarantine-body');
const { classifyContentTier } = require('./lib/content-quality');
const { computeFingerprint } = require('./lib/fingerprint-memo');
const { urlKey, heldAsOtherProduction } = require('./lib/orphan-production-clusters');
const { listShowDirs } = require('./lib/list-show-dirs');
const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `restore-released-quarantined-body.js — restore a released quarantined review body
Usage:
  node scripts/restore-released-quarantined-body.js --scan [--empty] [--max=N]
  node scripts/restore-released-quarantined-body.js --file=<showId>/<file>.json [--apply]
  node scripts/restore-released-quarantined-body.js --moved [--apply --max=N]
`;
const DEPS = restoreDeps();

function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }

/**
 * Reviews moved to their own run's page whose text is still parked (BRO-10035), minus any whose text already counts
 * for another review: the rebuild keeps one copy per text, so putting back a second one would drop a live review.
 */
function movedCandidates(root) {
  const cands = [];
  const live = [];
  for (const showId of listShowDirs(root, { silent: true })) {
    for (const f of fs.readdirSync(path.join(root, showId))) {
      if (!f.endsWith('.json')) continue;
      const d = readJson(path.join(root, showId, f));
      if (!d) continue;
      const rel = `${showId}/${f}`;
      if (movedToItsOwnRun(d) && releasedBodyRestoreVerdict(d, DEPS).ok) cands.push({ rel, data: d, fp: computeFingerprint(d.wrongFullText) });
      else if (!heldAsOtherProduction(d) && !d.wrongShow && !d.duplicateOf) live.push({ rel, showId, url: d.url && urlKey(d.url), text: d.fullText, counts: (d.fullText || '').length >= 200 || typeof d.assignedScore === 'number' });
    }
  }
  const fps = new Set(cands.map((c) => c.fp).filter(Boolean));
  const urls = new Set(cands.map((c) => c.data.url && urlKey(c.data.url)).filter(Boolean));
  const heads = new Set(cands.map((c) => c.data.wrongFullText.toLowerCase().replace(/\s+/g, '').slice(0, 200)));
  // On the pages these reviews left or arrived at, compare every text: one copy may open with page furniture.
  const near = new Set(cands.flatMap((c) => [c.data.reroutedFrom, c.rel.split('/')[0]]));
  const taken = new Map();
  for (const l of live) {
    if (l.url && l.counts && urls.has(l.url)) taken.set(l.url, l.rel);
    if (!l.text || l.text.length < 200) continue;
    if (!near.has(l.showId) && !heads.has(l.text.slice(0, 1000).toLowerCase().replace(/\s+/g, '').slice(0, 200))) continue;
    const fp = computeFingerprint(l.text);
    if (fp && fps.has(fp)) taken.set(fp, l.rel);
  }
  const seen = new Map();
  return cands.map((c) => {
    const url = c.data.url && urlKey(c.data.url);
    if (c.data.isCombinedReview || c.data.allowCrossShowDuplicate) return { ...c, twin: null }; // one article about several shows
    const twin = taken.get(url) || taken.get(c.fp) || seen.get(url) || seen.get(c.fp) || null;
    if (!twin) for (const k of [url, c.fp]) if (k) seen.set(k, c.rel);
    return { ...c, twin };
  });
}

function main() {
  const argv = process.argv.slice(2);
  if (hasHelpFlag(argv)) { console.log(USAGE); return 0; }
  const arg = (k) => { const a = argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.split('=').slice(1).join('=') : null; };
  const root = arg('dir') || path.join(__dirname, '..', 'data', 'review-texts');
  if (!fs.existsSync(root)) { console.error(`review-texts missing at ${root}`); return 3; }

  if (argv.includes('--scan')) {
    const max = arg('max') != null ? parseInt(arg('max'), 10) : 0;
    if (!fs.existsSync(root) || !listShowDirs(root, { silent: true }).length) { console.error(`no review texts at ${root}`); return 2; }
    const hits = [];
    for (const showId of fs.readdirSync(root)) {
      if (showId.startsWith('_') || showId.startsWith('.')) continue;
      const dir = path.join(root, showId);
      let files;
      try { if (!fs.statSync(dir).isDirectory()) continue; files = fs.readdirSync(dir); } catch { continue; }
      for (const f of files) {
        if (!f.endsWith('.json')) continue;
        let d;
        try { d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
        if (typeof d.wrongFullText !== 'string') continue;
        if (movedToItsOwnRun(d)) continue; // below, with the check for a second copy of a live text
        const v = releasedBodyRestoreVerdict(d, DEPS);
        if (v.ok && (!argv.includes('--empty') || !(d.fullText || '').trim())) hits.push(`${showId}/${f}: ${v.reason} (live ${(d.fullText || '').length} chars, quarantined ${d.wrongFullText.length})`);
      }
    }
    const moved = movedCandidates(root).filter((c) => !c.twin);
    for (const c of moved) hits.push(`${c.rel}: moved to its own run, text still set aside (run --moved --apply --max=${moved.length})`);
    console.log(`${hits.length} released review(s) with the full body still quarantined (max ${max})`);
    for (const h of hits) console.log(`  ${h}`);
    if (hits.length) console.log('Fix: read the quarantined text; if it is this review, approved-fix run-script restore-released-quarantined-body.js --file=<show>/<file> --apply');
    return hits.length > max ? 1 : 0;
  }

  if (argv.includes('--moved')) {
    const all = movedCandidates(root);
    const go = all.filter((c) => !c.twin);
    for (const c of all) console.log(`${c.twin ? `skip, its text already counts as ${c.twin}` : 'restore'}: ${c.rel} (${c.data.wrongFullText.length} chars)`);
    console.log(`${go.length} moved review(s) to give their text back, ${all.length - go.length} skipped`);
    if (!argv.includes('--apply')) return 0;
    const cap = Number(arg('max') || NaN);
    if (!(go.length <= cap)) { console.error(`refused: ${go.length} to restore but --max=${arg('max')}; nothing written`); return 1; }
    const { safeWriteReview } = require('./lib/review-write-guard');
    let refused = 0;
    for (const c of go) {
      restoreReleasedBody(c.data, classifyContentTier);
      const res = safeWriteReview(path.join(root, c.rel), c.data);
      if (res && res.wrote === false) { refused++; console.error(`write refused: ${c.rel} ${JSON.stringify(res)}`); }
    }
    console.log(`restored ${go.length - refused}, refused ${refused}`);
    return refused ? 1 : 0;
  }

  const rel = arg('file');
  if (!rel || rel.includes('..')) { console.error(USAGE); return 2; }
  const fp = path.join(root, rel);
  if (!fs.existsSync(fp)) { console.error(`not found: ${rel}`); return 1; }
  const data = JSON.parse(fs.readFileSync(fp, 'utf8'));
  const v = releasedBodyRestoreVerdict(data, DEPS);
  if (!v.ok) { console.error(`REFUSED ${rel}: ${v.reason}`); return 1; }
  const twin = movedToItsOwnRun(data) && (movedCandidates(root).find((c) => c.rel === rel) || {}).twin;
  if (twin) { console.error(`REFUSED ${rel}: its text already counts as ${twin}`); return 1; }
  restoreReleasedBody(data, classifyContentTier);
  console.log(`${argv.includes('--apply') ? 'RESTORED' : 'WOULD RESTORE'} ${rel}: ${v.reason}; contentTier ${data.contentTier}, ${data.wordCount} words`);
  if (argv.includes('--apply')) {
    const { safeWriteReview } = require('./lib/review-write-guard');
    const res = safeWriteReview(fp, data);
    if (res && res.wrote === false) { console.error(`write refused: ${JSON.stringify(res)}`); return 1; }
  }
  return 0;
}

if (require.main === module) process.exit(main());
