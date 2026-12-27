#!/usr/bin/env node
'use strict';
/**
 * Morning-after import of opening-night lane recordings into the private repo (BRO-6663).
 *
 *   node scripts/lane-recording-import.js --archive DIR --discover [--lookback-days=30]
 *   node scripts/lane-recording-import.js --archive DIR --from=EXTRACTED_DIR --show=ID --night=YYYY-MM-DD --kind=recording|shadow
 *   node scripts/lane-recording-import.js --archive DIR --verify
 *
 * --archive is the private clone's lane-recordings directory (or data/lane-recordings, which is git-ignored here).
 * Keys: LANE_RECORDING_KEY, REVIEW_TEXTS_TOKEN, LANE_RECORDING_OLD_KEYS (see lane-recording-import.js in lib).
 * Exit 0 ok, 1 an import failed (undecryptable for the first time, over budget, integrity), 78 no keys so nothing
 * could be read: a loud skip, never a pass. Output names shows, nights, counts and urls only, never page text.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const imp = require('./lib/lane-recorded-nights/recording-import');
const { isHarmlessOverBudget, planArchive, importRunTotalBytes, PINNED_NIGHTS } = require('./lib/lane-recording-headroom');
const { hasHelpFlag } = require('./lib/cli-help.js');

if (require.main === module && hasHelpFlag(process.argv.slice(2))) {
  console.log(fs.readFileSync(__filename, 'utf8').split('/**')[1].split('*/')[0].replace(/^ \* ?/gm, '').trim());
  process.exit(0);
}

/** Accepts both `--name=value` and `--name value`. */
const arg = (n, d = null) => {
  const i = process.argv.findIndex((x) => x === `--${n}` || x.startsWith(`--${n}=`));
  if (i < 0) return d;
  const a = process.argv[i];
  if (a.includes('=')) return a.slice(n.length + 3);
  const next = process.argv[i + 1];
  return next && !next.startsWith('--') ? next : d;
};
const flag = (n) => process.argv.includes(`--${n}`);

// The archive's total budget. The env override exists only so the CLI tests can fill an archive without 768 MB of files.
const MAX_TOTAL = Number(process.env.LANE_IMPORT_TEST_MAX_TOTAL_BYTES) || imp.MAX_TOTAL_BYTES;
const LANE_WORKFLOW = 'opening-night-lane-live.yml'; // uploads both lane-recording-* and lane-shadow-*
const gh = (apiPath, binary = false) => execFileSync('gh', ['api', apiPath], { maxBuffer: 256 * 1024 * 1024, ...(binary ? {} : { encoding: 'utf8' }) });

/**
 * Newest non-expired lane artifact per name from main runs inside the lookback. Both lane artifacts are uploaded only by
 * the lane workflow, so this lists that workflow's main runs since the cutoff and then each run's own artifacts. The
 * repo-wide artifact list (7,800+ rows) is not used: GitHub truncates its per_page=100 response ("unexpected end of JSON
 * input"), which failed every scheduled run before Nov 2.
 */
function discoverArtifacts({ repo, lookbackDays, ghApi = gh, now = Date.now, workflow = LANE_WORKFLOW }) {
  const cutoff = now() - lookbackDays * 86400000;
  // Runs are listed from 30 days before the cutoff: a press-night run lasts up to ~12h and a re-run keeps its old
  // created_at while uploading a fresh artifact. The exact cutoff is applied to each artifact's own created_at below.
  const since = new Date(cutoff - 30 * 86400000).toISOString().slice(0, 10);
  const best = new Map();
  const perPage = 50;
  for (let page = 1; page <= 20; page++) {
    const runs = JSON.parse(ghApi(`repos/${repo}/actions/workflows/${workflow}/runs?branch=main&created=%3E%3D${since}&per_page=${perPage}&page=${page}`)).workflow_runs || [];
    for (const r of runs) {
      if (r.head_branch !== 'main') continue;
      const rows = JSON.parse(ghApi(`repos/${repo}/actions/runs/${r.id}/artifacts?per_page=100`)).artifacts || [];
      for (const a of rows) {
        if (a.expired || !imp.parseArtifactName(a.name)) continue;
        if (!a.workflow_run || a.workflow_run.head_branch !== 'main') continue;
        if (new Date(a.created_at).getTime() < cutoff) continue;
        const prev = best.get(a.name);
        if (!prev || a.created_at > prev.created_at) best.set(a.name, a);
      }
    }
    if (runs.length < perPage) break;
    if (page === 20) console.log(`::warning::lane run listing stopped at ${20 * perPage} runs; older runs in the window were not checked`);
  }
  return [...best.values()];
}

const archivedNights = (root) => {
  const out = [];
  try { for (const s of fs.readdirSync(root, { withFileTypes: true })) if (s.isDirectory() && !s.name.startsWith('_')) for (const n of fs.readdirSync(path.join(root, s.name), { withFileTypes: true })) if (n.isDirectory() && !n.name.endsWith('.importing')) out.push(n.name); } catch { /* empty archive */ }
  return out;
};
/** Archived show/night/kinds with their bytes on disk. */
const archivedUnits = (root) => {
  const out = [];
  try { for (const s of fs.readdirSync(root, { withFileTypes: true })) if (s.isDirectory() && !s.name.startsWith('_')) for (const n of fs.readdirSync(path.join(root, s.name), { withFileTypes: true })) if (n.isDirectory() && !n.name.endsWith('.importing')) for (const k of fs.readdirSync(path.join(root, s.name, n.name), { withFileTypes: true })) if (k.isDirectory() && !k.name.endsWith('.importing')) out.push({ show: s.name, night: n.name, kind: k.name, bytes: imp.dirBytes(path.join(root, s.name, n.name, k.name)) }); } catch { /* empty archive */ }
  return out;
};
const markerFile = (root, a) => path.join(root, '_undecryptable', `${a.name}.json`);

function main() {
  const archive = arg('archive');
  if (!archive) { console.error('--archive is required'); return 1; }
  const root = imp.assertPrivateDest(archive);

  if (flag('verify')) {
    return imp.verifyArchive(root).then((v) => {
      for (const n of v.nights) console.log(`verify ${n.night}: ${n.replayed}/${n.fetches - n.noBody} bodies replayed, ${n.noBody} without a stored body`);
      for (const f of v.failures) console.log(`::warning::verify ${f.night}: ${f.detail}`);
      console.log(`verify: ${v.nights.length} nights, ${v.failures.length} failures`);
      return v.failures.length ? 1 : 0;
    });
  }

  const candidates = imp.candidateKeys();
  const candidateSet = imp.candidateSetId(candidates);
  const work = [];
  let red = 0;
  let skippedSame = 0;
  const counts = {};
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-import-'));
  try {
    if (flag('discover')) {
      const repo = process.env.GITHUB_REPOSITORY;
      if (!repo) { console.error('GITHUB_REPOSITORY is required for --discover'); return 1; }
      const fresh = [];
      for (const a of discoverArtifacts({ repo, lookbackDays: Number(arg('lookback-days', 30)) })) {
        const pn = imp.parseArtifactName(a.name);
        let archived = null;
        try { archived = JSON.parse(fs.readFileSync(path.join(root, pn.show, pn.night, pn.kind, 'meta.json'), 'utf8')); } catch { /* not archived yet */ }
        let marked = null;
        try { marked = JSON.parse(fs.readFileSync(markerFile(root, a), 'utf8')); } catch { /* none */ }
        if (archived && String(archived.artifactId) === String(a.id)) { skippedSame++; continue; } // already imported, no download
        if (marked && marked.candidateSet === candidateSet && String(marked.artifactId) === String(a.id)) { // still undecryptable: stay red, no download
          console.log(`::error::${pn.show} ${pn.night} ${pn.kind}: still undecryptable with the current keys; the artifact expires and the night is lost unless an old key is added to LANE_RECORDING_OLD_KEYS.`);
          red++;
          continue;
        }
        fresh.push({ a, pn });
      }
      // BRO-8432: choose the nights the archive keeps before downloading anything (see planArchive).
      const plan = planArchive({
        existing: archivedUnits(root),
        incoming: fresh.map(({ a, pn }) => ({ name: a.name, show: pn.show, night: pn.night, kind: pn.kind, bytes: Number(a.size_in_bytes) || imp.MAX_NIGHT_BYTES })),
        maxTotalBytes: MAX_TOTAL, maxNightBytes: imp.MAX_NIGHT_BYTES, keepPerShow: imp.KEEP_NIGHTS, pinned: PINNED_NIGHTS,
      });
      if (plan.evict.length) console.log(`retention will remove ${plan.evict.length} older nights after importing: ${plan.evict.join(', ')}`);
      for (const sk of plan.skip) console.log(`::notice::${sk.unit}: outside what the archive keeps (newest nights within ${MAX_TOTAL} bytes, ${imp.KEEP_NIGHTS} per show); not imported`);
      if (plan.skip.length) counts['outside-retention'] = plan.skip.length;
      const wanted = new Set(plan.importNames);
      for (const { a, pn } of fresh) {
        if (!wanted.has(a.name)) continue;
        const dir = path.join(tmpRoot, String(a.id));
        try {
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(`${dir}.zip`, gh(`repos/${repo}/actions/artifacts/${a.id}/zip`, true));
          execFileSync('unzip', ['-q', '-o', `${dir}.zip`, '-d', dir]);
        } catch (e) {
          console.log(`::error::${pn.show} ${pn.night} ${pn.kind}: artifact ${a.id} could not be downloaded or unzipped`);
          red++;
          continue;
        }
        work.push({ a, dir, p: imp.parseArtifactName(a.name), meta: { artifactId: a.id, artifactName: a.name, runId: a.workflow_run.id, headBranch: a.workflow_run.head_branch } });
      }
    } else if (arg('from')) {
      const p = { show: arg('show'), night: arg('night'), kind: arg('kind') };
      work.push({ a: { name: `${p.kind}-${p.show}-${p.night}` }, dir: arg('from'), p, meta: { artifactId: arg('artifact-id'), runId: arg('run-id') } });
    } else { console.error('one of --discover, --from or --verify is required'); return 1; }

    if (skippedSame) counts['skipped-same'] = skippedSame;
    let unread = 0;
    const runTotal = importRunTotalBytes(MAX_TOTAL, imp.MAX_NIGHT_BYTES, work.length); // retention trims to the cap after
    for (const w of work) {
      const marker = markerFile(root, w.a);
      let known = null;
      try { known = JSON.parse(fs.readFileSync(marker, 'utf8')); } catch { /* none */ }
      if (known && known.candidateSet === candidateSet && String(known.artifactId) === String(w.meta.artifactId)) { counts['known-undecryptable'] = (counts['known-undecryptable'] || 0) + 1; red++; continue; }
      const r = imp.importRecording({ srcDir: w.dir, root, ...w.p, candidates, meta: w.meta, maxTotalBytes: runTotal });
      counts[r.status] = (counts[r.status] || 0) + 1;
      const tag = `${w.p.show} ${w.p.night} ${w.p.kind}`;
      if (r.status === 'imported') {
        console.log(`imported ${tag}: ${r.pages} pages, ${r.storedBytes} bytes, key ${r.keyId}${r.replaced ? ', replaced an earlier import' : ''}`);
        fs.rmSync(marker, { force: true });
      } else if (r.status === 'undecryptable') {
        fs.mkdirSync(path.dirname(marker), { recursive: true });
        fs.writeFileSync(marker, `${JSON.stringify({ artifactId: w.meta.artifactId, candidateSet: r.candidateSet, tried: r.tried, at: new Date().toISOString() })}\n`);
        console.log(`::error::${tag}: no available key decrypts this recording (tried ${r.tried.join(', ')}). Add the old key to LANE_RECORDING_OLD_KEYS; it is retried when the key set changes.`);
        red++;
      } else if (r.status === 'no-keys') {
        unread++;
      } else if (isHarmlessOverBudget(r, w.p.night, archivedNights(root))) {
        console.log(`::warning::${tag}: over budget and older than every retained night, so retention would drop it anyway; skipped`);
      } else if (r.status === 'error' || r.status === 'over-budget') {
        console.log(`::error::${tag}: ${r.status}: ${r.detail}`);
        red++;
      } else if (r.status === 'skipped-smaller') console.log(`::warning::${tag}: kept the earlier import (${r.detail})`);
      else console.log(`${tag}: ${r.status}`);
    }
    const removed = imp.applyRetention(root, imp.KEEP_NIGHTS, MAX_TOTAL, PINNED_NIGHTS);
    if (removed.length) console.log(`retention removed ${removed.length} older nights: ${removed.join(', ')}`);
    console.log(`import: ${work.length} artifacts, ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ') || 'nothing to do'}, archive ${imp.dirBytes(root)} bytes`);
    if (unread) {
      console.log(`::error::SKIPPED: ${unread} recording(s) found but no key is available (set LANE_RECORDING_KEY or REVIEW_TEXTS_TOKEN). Nothing was read; this is not a pass.`);
      return 78;
    }
    return red ? 1 : 0;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

module.exports = { discoverArtifacts, LANE_WORKFLOW };

if (require.main === module) {
  Promise.resolve().then(main).then((code) => { process.exitCode = code; }, (e) => { console.error(`::error::${String((e && e.message) || e).slice(0, 200)}`); process.exitCode = 1; });
}
