#!/usr/bin/env node
'use strict';

/**
 * press-night-record.js — measure one press night end to end (BRO-5912).
 *
 * Modes (one per call):
 *   --probe              sample the deployed show JSON every --interval-min until
 *                        --until (ISO) or --until-offset-hours past the embargo; resumes
 *                        from the record file if it exists. One long-running job, no cron.
 *   --capture-reference  stamp census coverage vs the deployed JSON as of now
 *                        (--label=2h|end). Needs data/aggregator-archive; an unavailable
 *                        checkout is an error. No roundup for the show stays no-census-yet.
 *                        Census = archived roundups plus the BWW roundup fetched live by this
 *                        script (BRO-6067: no other workflow had archived it by +2h). --label=end
 *                        also fills a missing +2h coverage from the record's live timeline, and (BRO-6863)
 *                        stamps perReview[].scoredAt, fileState.files[].inCoreAtEnd and the night's runs of the
 *                        five watched workflows (pipelineRuns, gh api: needs GH_TOKEN) for the watchdog replay.
 *   --import-lane-shadow=DIR  fold a lane-shadow artifact (opening-night-lane-live.yml) into the
 *                        record: finer site-live times and the first lane discovery (publish bound).
 *   --rebuild-reference  recompute +2h and end coverage from the live timeline against a census
 *                        built now (backfill for a night whose census was missing).
 *   --finalize           mark the probe ended and print a summary.
 *   --stamp-pipeline     backfill (BRO-6863): perReview[].scoredAt and the night's watched-workflow runs only
 *                        (needs GH_TOKEN); in-core is not stamped, since today's reviews.json is not the night's.
 *   --auto-log-manual    log hand fixes from review-texts commits in the night window (BRO-6661)
 *   --log-manual         log a hand fix made during the night (BRO-6652): --at=ISO [--outlet-id=ID]
 *                        [--outlet=Name] [--kind=hand-fix] --source="card or comment". The night then never
 *                        counts as passed on its own in the morning email.
 *   --list-due           print the shows (--shows=a,b) whose probe should start now, one per line
 *   --check              verdict against the plan's gates from the committed record only
 *                        (public JSON, no private fields). Exit 0 PASS, EMBARGO-LATER or
 *                        terminal UNMEASURABLE (expired census-only gap); 1 FAIL or UNKNOWN.
 *
 * Common: --show=ID --night=YYYY-MM-DD [--dir=data/audit/press-night] [--json]
 * Probe:  [--embargo-at=ISO] [--interval-min=5] [--until-offset-hours=6] [--base=URL]
 * Check:  [--first-live-within=30] [--coverage2h=0.8]
 * Census: [--bww-url=URL] [--no-fetch] (skip the live BWW roundup fetch)
 * --capture-reference also stamps who published the night (publishedBy, BRO-6652) from the lane-only
 * decision (scripts/lib/opening-night-lane/lane-only-markets.js), read-only: the synced lease file and
 * LANE_ONLY_MARKETS / LANE_STANDDOWN with their *_READ flags, set by the workflow before this step.
 *
 * Reuses decodeSlimShow + dedupByCritic identity from verify-opening-night-live.js,
 * deployedOutletIds from lib/deployed-coverage-diff.js and the census from
 * lib/review-census.js. Pure decisions live in lib/press-night-record.js.
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const path = require('path');
const lib = require('./lib/press-night-record');
const { fetchOverlayReviews, mergeReviews } = require('./lib/press-night-overlay-sample');
const { hasHelpFlag } = require('./lib/cli-help');

const ROOT = path.join(__dirname, '..');
const DEFAULT_DIR = path.join('data', 'audit', 'press-night');
const DEFAULT_BASE = 'https://broadwayscorecard.com/data/shows';

const args = process.argv.slice(2);
const arg = (name, dflt = null) => {
  const a = args.find((x) => x.startsWith(`--${name}=`));
  return a ? a.split('=').slice(1).join('=') : dflt;
};
const has = (n) => args.includes(`--${n}`);

function usage() {
  console.log('Usage: node scripts/press-night-record.js --show=ID --night=YYYY-MM-DD (--probe | --capture-reference --label=2h|end | --finalize | --check) [--dir=DIR] [--json]\nSee the header of this file for the options of each mode.');
}

function readRecord(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}

function writeRecord(file, rec) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(rec, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

async function fetchProdJson(showId, base) {
  const res = await fetch(`${base}/${showId}.json`, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function loadShow(showId) {
  try {
    const shows = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8')).shows;
    return shows.find((s) => (s.id || s.slug) === showId) || null;
  } catch (_) { return null; }
}

function printVerdict(result, asJson, rec) {
  if (asJson) { console.log(JSON.stringify(result, null, 2)); return; }
  const where = rec ? `${rec.showId} ${rec.night}` : 'no record';
  console.log(`[press-night] ${where}: ${result.verdict}`);
  if (result.reason) console.log(`  ${result.reason}`);
  for (const g of result.gates) {
    console.log(`  ${g.status.toUpperCase().padEnd(7)} ${g.name}: ${g.detail}${g.required ? '' : ' (not required)'}`);
  }
  const rel = result.release;
  if (rel) {
    console.log(`[press-night] ${lib.releaseSourceLabel(rel)} (${rel.observedAt}) came ${Math.abs(rel.lateMin)} min ${rel.lateMin < 0 ? 'before' : 'after'} the assumed embargo ${rel.assumedAt}; the verdict above uses the ${rel.verdictUses} embargo. Measured from the observed release: ${rel.observed.verdict}`);
    for (const g of rel.observed.gates) {
      console.log(`  ${g.status.toUpperCase().padEnd(7)} ${g.name}: ${g.detail}${g.required ? '' : ' (not required)'}`);
    }
  }
}

function listDue() {
  // Orchestrator hook: one "showId night market embargoAt" line per show whose probe should start now.
  const ids = String(arg('shows', '')).split(',').map((x) => x.trim()).filter(Boolean);
  const nowMs = arg('now') ? new Date(arg('now')).getTime() : Date.now();
  if (!ids.length || !Number.isFinite(nowMs)) { console.error('[press-night] --list-due needs --shows=a,b and a valid --now'); return 2; }
  for (const id of ids) {
    const show = loadShow(id);
    // stderr: the orchestrator reads stdout line by line as "show night market embargo".
    const problem = lib.embargoOverrideProblem(show);
    if (problem) console.error(`::warning::${id}: ${problem}; using the market default embargo`);
    const due = lib.probeDue(show, nowMs);
    if (due) console.log(`${due.showId} ${due.night} ${due.market} ${due.embargoAt}`);
  }
  return 0;
}

/**
 * BRO-6614: when the lane found the first review well after the assumed embargo, also judge +2h coverage
 * from the observed release (reference['2h-observed']) against the same census, so --check can grade the
 * night both ways. Removed again if the release no longer looks late.
 */
function setObservedReference(rec, census, { fetchedAt, excluded, note }) {
  const rel = lib.observedRelease(rec);
  if (!rel) { delete rec.reference['2h-observed']; return; }
  const obsMs = new Date(rel.observedAt).getTime();
  rec.reference['2h-observed'] = { ...lib.coverageAt({ ...rec, embargoAt: rel.observedAt }, census, obsMs + 2 * 3600000, { fetchedAt, excluded, deferLateSeen: true }), censusNote: note };
  const r = rec.reference['2h-observed'];
  console.log(`[press-night] reference 2h-observed (release ${rel.observedAt}, as of ${r.asOf}): ${r.status}${r.coverage != null ? ` coverage=${r.coverage} (${r.covered}/${r.count})` : ''}`);
}

function readJsonl(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
  } catch (_) { return []; }
}

function findFiles(dir, pred, out = []) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) findFiles(p, pred, out);
    else if (pred(p)) out.push(p);
  }
  return out;
}

/** Read a downloaded lane-shadow artifact (any layout) for this show-night. */
function readLaneShadow(dir, showId, night) {
  const report = findFiles(dir, (p) => path.basename(p) === 'shadow-report.json')[0];
  const live = findFiles(dir, (p) => path.basename(p) === 'live-first-seen.jsonl')[0];
  const ledger = findFiles(dir, (p) => path.basename(p) === `${showId}-${night}.jsonl`)[0];
  if (!report && !live && !ledger) return null; // BRO-8905: a lane-only night has a ledger and no shadow report
  let rep = null;
  try { rep = report ? JSON.parse(fs.readFileSync(report, 'utf8')) : null; } catch (_) { rep = null; }
  if (rep && (rep.show !== showId || rep.night !== night)) throw new Error(`lane shadow is for ${rep.show} ${rep.night}, not ${showId} ${night}`);
  return { report: rep, liveRows: live ? readJsonl(live) : [], ledgerRows: ledger ? readJsonl(ledger) : [] };
}

/**
 * Census for the record: archived roundups, plus the BWW roundup fetched live when the archive has
 * none (BRO-6067: the probe waited for another workflow to archive it and read no-census-yet all night).
 * Returns {census, note}.
 */
/**
 * Snapshot the show's review-text files (public-safe rows) into the record and return the census
 * outlets the rebuild keeps off the site (BRO-6070). Without private review texts it keeps any earlier
 * snapshot and returns what that snapshot excludes, never "nothing excluded".
 */
function stampFileState(rec, show, census) {
  const state = require('./lib/press-night-review-state');
  const read = show ? state.readReviewFileState(rec.showId, show) : { available: false, files: [] };
  if (read.available) rec.fileState = { capturedAt: new Date().toISOString(), files: read.files };
  // BRO-8308: same-night-completeness must not owe a review dated inside a declared earlier run.
  if (show && Array.isArray(show.priorRuns) && show.priorRuns.length) rec.priorRuns = show.priorRuns;
  else if (show) delete rec.priorRuns; // a priorRuns declaration since removed must not keep excusing files
  const files = rec.fileState && rec.fileState.files;
  if (!files) console.log('[press-night] review-texts not available: census exclusions and same-night-completeness stay unknown');
  const g = lib.DEFAULT_GATES;
  const embMs = new Date(rec.embargoAt).getTime();
  const opts = Number.isFinite(embMs) ? { windowStartMs: embMs - g.nightStartH * 3600000, night: rec.night, priorRuns: rec.priorRuns || null } : {};
  return files ? state.censusExclusions(census, files, opts) : [];
}

/**
 * BRO-6652: stamp who published the night from the lane's own decision (read-only). Any error is recorded
 * on the stamp and never fails the capture.
 */
function stampPublisher(rec, show, label) {
  const checkedAt = new Date().toISOString();
  try {
    const { createDecider } = require('./lib/opening-night-lane/lane-only-markets');
    const decision = createDecider({ findShow: (id) => (show && (show.id || show.slug) === id ? show : null) }).decide(rec.showId);
    lib.stampPublishedBy(rec, decision, { checkedAt, label });
  } catch (e) {
    lib.stampPublishedBy(rec, null, { checkedAt, label, error: `decision failed: ${String(e.message || e).slice(0, 160)}` });
  }
  const last = rec.publishedBy.checks[rec.publishedBy.checks.length - 1];
  console.log(`[press-night] published by: ${rec.publishedBy.path} (${label}: ${last.reason})`);
}

async function buildCensus(rec, show) {
  const { buildPressNightCensus } = require('./lib/press-night-census');
  return buildPressNightCensus({
    showId: rec.showId, market: rec.market || 'broadway', show, noFetch: has('no-fetch'),
    bwwUrl: arg('bww-url') || (rec.laneShadow && rec.laneShadow.bwwRoundupUrl) || null,
  });
}

function hasCoverage(ref) { return !!(ref && ref.coverage != null); }

/**
 * Core reviews.json rows of the show as {rows, why}. rows is null (unknown, never "none in core") when core data is
 * not checked out, or when the file predates the end of the night (pnr.coreFreshForNight): the probe clones core data
 * before the night, and a stale copy would read every new review as not in core, i.e. dropped.
 */
function readCoreRows(showId, embargoAt) {
  const file = path.join(ROOT, 'data', 'reviews.json');
  try {
    const mtimeMs = fs.statSync(file).mtimeMs;
    if (!require('./lib/press-night-runs').coreFreshForNight(mtimeMs, embargoAt)) return { rows: null, why: `core reviews.json is from ${new Date(mtimeMs).toISOString()}, before the night's end: in-core not stamped` };
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const all = Array.isArray(raw) ? raw : raw.reviews;
    return Array.isArray(all) ? { rows: all.filter((r) => r.showId === showId).map((r) => ({ outletId: r.outletId, outlet: r.outlet, criticName: r.criticName })), why: null } : { rows: null, why: 'core reviews.json unreadable' };
  } catch (_) { return { rows: null, why: 'core reviews.json not available' }; }
}

/** One watched workflow's runs created in [from, to] (REST, paginated). Throws on any gh failure. */
function listWorkflowRuns(workflow, from, to) {
  const repo = process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore';
  const q = `repos/${repo}/actions/workflows/${workflow}/runs?per_page=100&created=${encodeURIComponent(`${from}..${to}`)}`;
  const out = require('child_process').execFileSync('gh', ['api', '--paginate', q, '--jq', '.workflow_runs[] | {status,conclusion,display_title,run_started_at,created_at,updated_at}'],
    { encoding: 'utf8', timeout: 60000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  return out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

/**
 * BRO-6863: at --label=end, keep what the watchdog replay needs to replay the score/rebuild/deploy stages:
 * perReview[].scoredAt + fileState.files[].inCoreAtEnd, and the night's runs of the watched workflows. Never fails the capture.
 */
function stampPipeline(rec, { withCore = true } = {}) {
  const pnr = require('./lib/press-night-runs');
  const { normalizeOutlet } = require('./lib/review-normalization');
  const normOutlet = (o) => (o ? normalizeOutlet(String(o)) || String(o).toLowerCase() : null);
  try {
    const core = withCore ? readCoreRows(rec.showId, rec.embargoAt) : { rows: null, why: 'in-core not stamped (backfill)' };
    const n = pnr.stampReviewTimes(rec, core.rows, normOutlet);
    console.log(`[press-night] scoredAt stamped on ${n.scored}/${n.reviews} live review(s); ${n.coreKnown ? `${n.inCore}/${n.files} file(s) in core reviews.json` : core.why}`);
    // The file snapshot is refreshed only when review-texts were checked out; otherwise it is an earlier one (+2h).
    const snapAt = rec.fileState && rec.fileState.capturedAt;
    if (snapAt && !pnr.coreFreshForNight(Date.parse(snapAt), rec.embargoAt)) console.log(`::warning::press-night scoredAt read from the file snapshot of ${snapAt}, before the night's end: reviews scored later have none`);
  } catch (e) { console.log(`::warning::press-night scoredAt stamp failed: ${String(e.message || e).slice(0, 160)}`); }
  const win = pnr.runsWindow(rec.embargoAt);
  if (!win) return;
  const listing = {};
  for (const wf of pnr.WATCHED_WORKFLOWS) {
    try { listing[wf] = { runs: listWorkflowRuns(wf, win.listFrom, win.listTo) }; } catch (e) { listing[wf] = { error: String(e.stderr || e.message || e).split('\n')[0] }; }
  }
  const next = pnr.pipelineRunsFrom(listing, win, new Date().toISOString());
  rec.pipelineRuns = pnr.mergePipelineRuns(rec.pipelineRuns, next);
  if (next.complete) console.log(`[press-night] pipeline runs recorded: ${next.runs.length} run(s) of ${pnr.WATCHED_WORKFLOWS.length} workflows, ${win.from} to ${win.to}`);
  else console.log(`::warning::press-night pipeline runs incomplete (${next.errors.map((e) => `${e.workflow}: ${e.error}`).join('; ').slice(0, 300)})${rec.pipelineRuns === next ? '' : '; kept the earlier complete capture'}`);
}

async function main() {
  if (hasHelpFlag(args)) { usage(); return 0; }
  if (has('list-due')) return listDue();
  const showId = arg('show');
  const night = arg('night');
  if (!showId || !night || !/^\d{4}-\d{2}-\d{2}$/.test(night)) {
    console.error('[press-night] --show=ID and --night=YYYY-MM-DD are required');
    usage();
    return 2;
  }
  const dir = path.resolve(ROOT, arg('dir', DEFAULT_DIR));
  const file = lib.recordPath(dir, showId, night);
  const base = arg('base', DEFAULT_BASE);

  if (has('check')) {
    const rec = readRecord(file);
    // Records captured before BRO-8308 carry no priorRuns: read them from shows.json (in memory only).
    if (rec && !rec.priorRuns) { const sh = loadShow(showId); if (sh && Array.isArray(sh.priorRuns) && sh.priorRuns.length) rec.priorRuns = sh.priorRuns; }
    const gates = {};
    if (arg('first-live-within')) gates.firstLiveWithinMin = Number(arg('first-live-within'));
    if (arg('coverage2h')) gates.coverage2h = Number(arg('coverage2h'));
    if (Object.values(gates).some((v) => !Number.isFinite(v))) { console.error('[press-night] --first-live-within and --coverage2h must be numbers'); return 2; }
    const result = lib.checkDisposition(rec, { ...gates, show: loadShow(showId), night });
    printVerdict(result, has('json'), rec);
    return result.exitCode;
  }

  if (has('probe')) {
    const { decodeSlimShow } = require('./show-status');
    const show = loadShow(showId);
    const { at: embargoAt, source: embargoSource } = lib.probeEmbargo(show, night, arg('embargo-at'));
    let rec = readRecord(file);
    if (!rec) {
      if (!embargoAt) { console.error('[press-night] no --embargo-at, and shows.json has no entry with a press night on --night to derive one'); return 2; }
      const market = arg('market') || (show ? show.category : null);
      if (!market) { console.error('[press-night] market unknown: pass --market=broadway|west-end'); return 2; }
      rec = lib.emptyRecord({ showId, night, market, embargoAt, embargoSource, intervalMin: Number(arg('interval-min', 5)) });
    } else if (arg('embargo-at') && new Date(arg('embargo-at')).getTime() !== new Date(rec.embargoAt).getTime()) {
      console.error(`[press-night] record already has embargo ${rec.embargoAt}; refusing to resume with --embargo-at=${arg('embargo-at')}`);
      return 2;
    }
    const intervalMs = Number(arg('interval-min', rec.probe.intervalMin || 5)) * 60000;
    const untilMs = arg('until')
      ? new Date(arg('until')).getTime()
      : new Date(rec.embargoAt).getTime() + Number(arg('until-offset-hours', 6)) * 3600000;
    if (!Number.isFinite(untilMs)) { console.error('[press-night] bad --until / embargo'); return 2; }
    console.log(`[press-night] probing ${showId} every ${intervalMs / 60000} min until ${new Date(untilMs).toISOString()} (embargo ${rec.embargoAt})`);
    const samplesBefore = rec.probe.samples;
    const overlayBase = process.env.LIVE_SCORES_BASE_URL;
    if (!overlayBase) console.warn('[press-night] LIVE_SCORES_BASE_URL is not set: the probe grades static-JSON (deploy) time only, not the live-score overlay readers see earlier');
    const OVERLAY_FAIL_LIMIT = 3;
    let overlayFails = 0;
    await lib.runProbe({
      rec,
      // BRO-8474: static JSON (a throw = failed sample, as before) plus what the live-score overlay serves.
      // An overlay fetch error also fails the sample (so a review seen only via the overlay is never read as
      // dropped); after OVERLAY_FAIL_LIMIT in a row the overlay is treated as broken and the sample falls back
      // to static-only, so a bad URL cannot turn a whole night into UNKNOWN.
      fetchReviews: async () => {
        const staticReviews = decodeSlimShow(await fetchProdJson(showId, base)).reviews;
        let extra = [];
        try {
          extra = await fetchOverlayReviews(showId, overlayBase);
          overlayFails = 0;
        } catch (e) {
          overlayFails += 1;
          if (overlayFails < OVERLAY_FAIL_LIMIT) throw e;
          console.warn(`[press-night] overlay unavailable ${overlayFails}x in a row, sampling static JSON only: ${e.message}`);
        }
        return mergeReviews(staticReviews, extra);
      },
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      untilMs,
      intervalMs,
      maxSamples: Number(arg('max-samples', Infinity)),
      onSample: (r) => {
        writeRecord(file, r);
        console.log(`[press-night] ${r.probe.lastSampleAt} live=${r.liveCount} samples=${r.probe.samples} failed=${r.probe.failedSamples}`);
      },
    });
    writeRecord(file, rec);
    if (rec.probe.samples === samplesBefore) { console.log('[press-night] no sample was due (window already past)'); return 0; }
    return rec.probe.samples - rec.probe.failedSamples > 0 ? 0 : 1; // 1 = every fetch failed
  }

  const rec = readRecord(file);
  if (!rec) { console.error(`[press-night] no record at ${path.relative(ROOT, file)}`); return 1; }

  if (arg('import-lane-shadow') != null) {
    const dirArg = arg('import-lane-shadow');
    if (!dirArg) { console.error('[press-night] --import-lane-shadow=DIR required'); return 2; }
    let parsed;
    try { parsed = readLaneShadow(path.resolve(dirArg), showId, night); } catch (e) { console.error(`[press-night] ${e.message}`); return 1; }
    if (!parsed) { console.log(`[press-night] no lane-shadow files under ${dirArg}; record unchanged`); return 0; }
    rec.laneShadow = lib.mergeLaneShadow(rec.laneShadow, lib.laneShadowFrom({ ...parsed, importedAt: new Date().toISOString(), runId: arg('run-id') }));
    const upgraded = lib.stampLanePublishInstants(rec);
    writeRecord(file, rec);
    const ls = rec.laneShadow;
    console.log(`[press-night] lane shadow imported: ${ls.liveFirstSeen.length} site-live rows, first discovery ${ls.firstDiscoveredAt || 'none'}, BWW roundup ${ls.bwwRoundupUrl || 'none'}, ${upgraded} review(s) given an exact outlet publish time`);
    return 0;
  }

  // BRO-8905: the same import from the night job's log ("[lane-ledger] ..." lines), the one record that survives a runner
  // dying mid-night and that exists before the end-of-job artifact does.
  if (arg('import-lane-log') != null) {
    const logArg = arg('import-lane-log');
    if (!logArg) { console.error('[press-night] --import-lane-log=FILE required'); return 2; }
    const { parseLedgerLog } = require('./lib/opening-night-lane/ledger');
    const ledgerRows = parseLedgerLog(fs.readFileSync(path.resolve(logArg), 'utf8'), { show: showId, night });
    if (!ledgerRows.length) { console.log(`[press-night] no lane-ledger lines in ${logArg}; record unchanged`); return 0; }
    rec.laneShadow = lib.mergeLaneShadow(rec.laneShadow, lib.laneShadowFrom({ ledgerRows: ledgerRows.filter((e) => e.stage === 'discovered'), importedAt: new Date().toISOString(), runId: arg('run-id') }));
    const upgraded = lib.stampLanePublishInstants(rec);
    writeRecord(file, rec);
    console.log(`[press-night] lane log imported: ${ledgerRows.length} ledger lines, first discovery ${rec.laneShadow.firstDiscoveredAt || 'none'}, ${upgraded} review(s) given an exact outlet publish time`);
    return 0;
  }

  if (has('rebuild-reference')) {
    const show = loadShow(showId);
    const { census, note } = await buildCensus(rec, show);
    const excluded = stampFileState(rec, show, census);
    const fetchedAt = new Date().toISOString();
    const embMs = new Date(rec.embargoAt).getTime();
    const endMs = new Date(rec.probe.lastOkSampleAt || rec.probe.lastSampleAt).getTime();
    for (const [label, asOfMs] of [['2h', embMs + 2 * 3600000], ['end', endMs]]) {
      if (!Number.isFinite(asOfMs)) continue;
      if (rec.reference[label] && !rec.reference[`${label}-live`] && rec.reference[label].method !== 'timeline') rec.reference[`${label}-live`] = rec.reference[label];
      rec.reference[label] = { ...lib.coverageAt(rec, census, asOfMs, { fetchedAt, excluded, deferLateSeen: label === '2h' }), censusNote: note };
    }
    setObservedReference(rec, census, { fetchedAt, excluded, note });
    writeRecord(file, rec);
    for (const label of ['2h', 'end']) {
      const r = rec.reference[label];
      if (r) console.log(`[press-night] reference ${label} (timeline, as of ${r.asOf}): ${r.status}${r.coverage != null ? ` coverage=${r.coverage} (${r.covered}/${r.count})` : ''}`);
    }
    console.log(`[press-night] census: ${note}`);
    return 0;
  }

  if (has('capture-reference')) {
    const label = arg('label');
    if (!['2h', 'end'].includes(label)) { console.error('[press-night] --label=2h|end required'); return 2; }
    const fetchedAt = new Date().toISOString();
    stampPublisher(rec, loadShow(showId), label);
    let ref;
    let census = null;
    let note = '';
    let excluded = [];
    try {
      const { decodeSlimShow } = require('./show-status');
      const prod = await fetchProdJson(showId, base);
      const liveCount = decodeSlimShow(prod).reviews.length;
      const { censusVerdict } = require('./lib/review-census');
      const { deployedOutletIds } = require('./lib/deployed-coverage-diff');
      const show = loadShow(showId);
      ({ census, note } = await buildCensus(rec, show));
      excluded = stampFileState(rec, show, census);
      const kept = lib.filterCensus(census, excluded);
      ref = { ...lib.referenceFrom({ census: kept, verdict: censusVerdict(kept, deployedOutletIds(prod)), liveCount, fetchedAt }), censusNote: note, ...(excluded.length ? { excluded } : {}) };
    } catch (e) {
      ref = { status: 'error', error: String(e.message || e).slice(0, 200), source: null, count: 0, covered: null, coverage: null, missing: [], fetchedAt };
    }
    rec.reference[label] = ref;
    if (label === 'end') {
      try { stampPipeline(rec); } catch (e) { console.log(`::warning::press-night pipeline stamp failed: ${String(e.message || e).slice(0, 160)}`); }
    }
    // The +2h census was missing (roundup not out or not fetchable then), or thinner than this one: judge +2h
    // on the live timeline against this later, fuller census (a bigger denominator is the stricter answer).
    const ref2 = rec.reference['2h'];
    const keptCount = census ? lib.filterCensus(census, excluded).count : 0;
    const exKey = (x) => JSON.stringify((x || []).map((e) => e.outletId).sort());
    if (label === 'end' && census && census.count && (!hasCoverage(ref2) || keptCount > (ref2.count || 0) || exKey(ref2 && ref2.excluded) !== exKey(excluded))) {
      if (rec.reference['2h'] && !rec.reference['2h-live']) rec.reference['2h-live'] = rec.reference['2h'];
      rec.reference['2h'] = { ...lib.coverageAt(rec, census, new Date(rec.embargoAt).getTime() + 2 * 3600000, { fetchedAt, excluded, deferLateSeen: true }), censusNote: note };
      console.log(`[press-night] reference 2h filled from the live timeline: ${rec.reference['2h'].status} coverage=${rec.reference['2h'].coverage}`);
    }
    if (label === 'end' && census && census.count) setObservedReference(rec, census, { fetchedAt, excluded, note });
    writeRecord(file, rec);
    console.log(`[press-night] reference ${label}: ${ref.status}${ref.coverage != null ? ` coverage=${ref.coverage} (${ref.covered}/${ref.count})` : ''}${note ? `; census: ${note}` : ''}`);
    return ref.status === 'error' ? 1 : 0;
  }

  if (has('stamp-pipeline')) {
    // BRO-6863 backfill for a night recorded before --label=end kept the runs. Today's reviews.json is not the night's,
    // so in-core is not stamped; the replay then treats a scored review that went live as in core from its rebuild.
    try { stampPipeline(rec, { withCore: false }); } catch (e) { console.error(`[press-night] pipeline stamp failed: ${e.message}`); return 1; }
    writeRecord(file, rec);
    return rec.pipelineRuns && rec.pipelineRuns.complete ? 0 : 1;
  }

  if (has('log-manual')) {
    let res;
    try {
      res = lib.addManualAction(rec, { at: arg('at'), outletId: arg('outlet-id'), outlet: arg('outlet'), kind: arg('kind', 'hand-fix'), source: arg('source') });
    } catch (e) { console.error(`[press-night] ${e.message}`); return 2; }
    if (res.added) writeRecord(file, rec);
    console.log(`[press-night] manual action ${res.added ? 'logged' : 'already logged'}: ${JSON.stringify(res.entry)}`);
    return 0;
  }

  if (has('auto-log-manual')) {
    // BRO-6661: hand fixes from review-texts history (ingest-urls: commits, non-bot authors) inside the night window.
    const pm = require('./lib/press-night-manual-actions');
    const rtDir = path.resolve(ROOT, arg('review-texts-dir', 'data/review-texts'));
    let raw;
    try {
      raw = arg('git-log-file')
        ? fs.readFileSync(arg('git-log-file'), 'utf8')
        : require('child_process').execFileSync('git', ['-C', rtDir, 'log', arg('git-ref', 'HEAD'), `--format=${pm.LOG_FORMAT}`, '--name-only', '--', `${showId}/`], { encoding: 'utf8', timeout: 60000, maxBuffer: 64 * 1024 * 1024 });
    } catch (e) { console.error(`[press-night] cannot read review-texts history: ${e.message}`); return 2; }
    const found = pm.manualActionsFromCommits(pm.parseGitLog(raw), { showId, embargoAt: rec.embargoAt });
    let added = 0;
    for (const a of found) {
      try { if (!pm.alreadyLogged(rec, a) && lib.addManualAction(rec, a).added) added++; } catch (e) { console.error(`[press-night] ${e.message}`); }
    }
    if (added) writeRecord(file, rec);
    console.log(`[press-night] auto-logged ${added} hand fix(es) from review-texts history (${found.length} candidate(s))`);
    return 0;
  }

  if (has('finalize')) {
    rec.probe.endedAt = new Date().toISOString();
    const incomplete = lib.probeIncompleteReason(rec);
    if (incomplete) { rec.probe.incompleteReason = incomplete; console.log(`::warning::press-night probe incomplete: ${incomplete}`); }
    else delete rec.probe.incompleteReason;
    rec.firstOutletPublishAt = lib.firstOutletPublish(rec);
    writeRecord(file, rec);
    printVerdict(lib.evaluateCheck(rec, { show: loadShow(showId), night }), has('json'), rec);
    return 0;
  }

  usage();
  return 2;
}

main().then((c) => process.exit(c), (e) => { console.error('[press-night] fatal:', e.stack || e.message); process.exit(1); });
