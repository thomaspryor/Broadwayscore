#!/usr/bin/env node
/**
 * owed-gathers.js (BRO-10035): added shows whose review gather has not run yet.
 *
 * gather-reviews runs two at a time. A workflow that adds shows used to fail red when both
 * slots were taken, and nothing ever gathered those shows (62 runs and 519 shows from
 * 2026-10-30 to 2026-12-27). Such shows now wait here, and historical-backfill.yml gathers
 * them before it repeats its own list. A show leaves only when its gather run succeeded.
 *
 * data/audit/owed-gathers/<date>-<run>.json  { "shows": { "<id>": "<date owed since>" } }, one new
 *   file per adding run, so two runs adding at once never edit the same file. Gathered in file-name order.
 * data/audit/owed-gathers/sent.json          [{ "run": <gather run id>, "shows": {...} }], written only by
 *   historical-backfill.yml, which runs one at a time.
 *
 * Usage: node scripts/owed-gathers.js --add=a,b            owe these shows (writes a new file)
 *        node scripts/owed-gathers.js --sent=a,b --run=ID  their gather run has started
 *        node scripts/owed-gathers.js --settle             clear sent runs that succeeded, owe the rest again (gh)
 *        node scripts/owed-gathers.js --check-age=DAYS     exit 1 when a show has waited longer
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { hasHelpFlag } = require('./lib/cli-help');
const { filterToLiveShowIds, loadLiveShowIds } = require('./lib/live-show-ids');

const ROOT = path.join(__dirname, '..');
const OWED_DIR = path.join(ROOT, 'data', 'audit', 'owed-gathers');
const SENT = 'sent.json';
const USAGE = 'Usage: node scripts/owed-gathers.js --add=a,b | --sent=a,b --run=ID | --settle | --check-age=DAYS';
const DAY = 86400000;

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const writeJson = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v, null, 2) + '\n'); };
const batchFiles = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== SENT).sort() : []);
const readSent = (dir = OWED_DIR) => (fs.existsSync(path.join(dir, SENT)) ? readJson(path.join(dir, SENT)) : []);

/** { id: owedSince } in gather order. The first file naming a show wins. */
function readOwed(dir = OWED_DIR) {
  const out = {};
  for (const f of batchFiles(dir)) for (const [id, since] of Object.entries(readJson(path.join(dir, f)).shows)) out[id] = out[id] || since;
  return out;
}

function addOwed(shows, name, dir = OWED_DIR) {
  writeJson(path.join(dir, `${name}.json`), { shows });
}

/** Take ids out of every batch file; an emptied file is deleted. */
function dropOwed(ids, dir = OWED_DIR) {
  const gone = new Set(ids);
  for (const f of batchFiles(dir)) {
    const file = path.join(dir, f);
    const all = Object.entries(readJson(file).shows);
    const kept = all.filter(([id]) => !gone.has(id));
    if (kept.length === 0) fs.unlinkSync(file);
    else if (kept.length < all.length) writeJson(file, { shows: Object.fromEntries(kept) });
  }
}

function markSent(ids, run, dir = OWED_DIR) {
  const owed = readOwed(dir);
  const shows = Object.fromEntries(ids.filter((id) => owed[id]).map((id) => [id, owed[id]]));
  writeJson(path.join(dir, SENT), [...readSent(dir), { run, shows }]);
  dropOwed(ids, dir);
}

/** `runState(id)` returns 'success', 'running', or anything else for a run that ended without succeeding. */
function settle({ runState, liveIds, today, dir = OWED_DIR }) {
  const waiting = [];
  const report = { gathered: 0, again: 0, removed: 0 };
  const sent = readSent(dir);
  for (const s of sent) {
    const state = runState(s.run);
    const n = Object.keys(s.shows).length;
    if (state === 'running') waiting.push(s);
    else if (state === 'success') report.gathered += n;
    else { addOwed(s.shows, `${today}-again-${s.run}`, dir); report.again += n; }
  }
  if (sent.length) writeJson(path.join(dir, SENT), waiting);
  const { dropped } = filterToLiveShowIds(Object.keys(readOwed(dir)), liveIds);
  if (dropped.length) dropOwed(dropped, dir);
  report.removed = dropped.length;
  return report;
}

/** Ids, owed or sent, waiting since more than `days` days before `nowMs`. */
function overdue(days, nowMs, dir = OWED_DIR) {
  const all = Object.assign({}, ...readSent(dir).map((s) => s.shows), readOwed(dir));
  return Object.keys(all).filter((id) => nowMs - Date.parse(all[id]) > days * DAY);
}

/** An unanswered lookup counts as running, so a GitHub error never owes a show twice. */
function ghRunState(run) {
  try {
    const out = execFileSync('gh', ['api', `repos/${process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore'}/actions/runs/${Number(run)}`, '--jq', '.status + " " + (.conclusion // "")'], { encoding: 'utf8' });
    const [status, conclusion] = out.trim().split(' ');
    return status === 'completed' ? conclusion : 'running';
  } catch (e) {
    console.log(`::warning::could not read gather run ${run}: ${String(e.message).split('\n')[0]}`);
    return 'running';
  }
}

function main() {
  const args = process.argv.slice(2);
  if (hasHelpFlag(args)) { console.log(USAGE); return; }
  const opt = Object.fromEntries(args.map((a) => { const m = /^--([a-z-]+)(?:=(.*))?$/.exec(a); return m ? [m[1], m[2] ?? true] : ['bad', a]; }));
  const ids = (v) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : []);
  const today = new Date().toISOString().slice(0, 10);
  if (ids(opt.add).length && args.length === 1) {
    addOwed(Object.fromEntries(ids(opt.add).map((id) => [id, today])), `${today}-${process.env.GITHUB_RUN_ID || Date.now()}`);
  } else if (ids(opt.sent).length && Number(opt.run) > 0 && args.length === 2) {
    markSent(ids(opt.sent), Number(opt.run));
  } else if (opt.settle === true && args.length === 1) {
    const r = settle({ runState: ghRunState, liveIds: loadLiveShowIds(path.join(ROOT, 'data', 'shows.json')), today });
    console.log(`Settled: ${r.gathered} show(s) gathered, ${r.again} owed again after a failed run, ${r.removed} no longer in shows.json`);
  } else if (Number(opt['check-age']) > 0 && args.length === 1) {
    const late = overdue(Number(opt['check-age']), Date.now());
    if (late.length) {
      console.log(`::error::${late.length} show(s) have waited over ${opt['check-age']} days for a review gather, for example ${late.slice(0, 5).join(', ')}`);
      process.exitCode = 1;
    }
  } else { console.error(USAGE); process.exit(2); }
  console.log(`${Object.keys(readOwed()).length} show(s) owed a review gather, ${readSent().length} run(s) awaiting a result`);
}

if (require.main === module) main();
module.exports = { readOwed, readSent, addOwed, dropOwed, markSent, settle, overdue, OWED_DIR };
