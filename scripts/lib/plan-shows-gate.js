'use strict';
/**
 * plan-shows-gate.js (BRO-8228): would this fix plan make "Run data validation" fail?
 *
 * execute-approved-fix.js checked only the shape of shows.json, so a plan could push a row validate-data.js
 * refuses: a shouted title, an opening night copied from a same-title show, a "revival" tag beside isRevival:false,
 * a second row for one production, a synopsis about something else. Plans wrote 9 of the 12 bad show rows that
 * turned the step red between 2026-11-09 and 2026-12-30, one for 34 hours. Earlier fixes taught add-show one
 * rule at a time; this asks the validator itself, so a rule added there covers plans the same day.
 *
 * Only errors the plan ADDED count. A row some other writer broke must not block every fix, including its repair.
 * Kill switch: PLAN_SHOWS_GATE_DISABLED=true.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { parseErrorLines } = require('./validation-setdiff');
const { addedErrors, FINISHED_RE } = require('./core-push-gate');

const finished = (run) => Boolean(run) && (run.exitCode === 0 || FINISHED_RE.test(run.output));

const MISSING_IMAGE_RE = /Show "([^"]+)" images\.(hero|poster): local image file does not exist \((".*")\)/;

/**
 * PURE. True when the error is a missing image whose pointer the plan left as it was. Each run looks origin/main up
 * over the network to excuse a file newer than the checkout; when only the second lookup fails, pointers the plan
 * never touched read as new errors (seen replaying data commit 25956095).
 */
function isUntouchedImagePointer(error, beforeRows) {
  const m = MISSING_IMAGE_RE.exec(error);
  if (!m) return false;
  const row = beforeRows.find((s) => s && s.id === m[1]);
  return Boolean(row && row.images) && JSON.stringify(row.images[m[2]]) === m[3];
}

/**
 * PURE. The errors the plan added.
 * @param {{before: {exitCode: number, output: string}, after: {exitCode: number, output: string}, beforeRows?: object[]}} p
 *   beforeRows: the show rows as they were before the plan
 */
function decidePlanShows({ before, after, beforeRows = [] }) {
  if (after.exitCode === 0) return [];
  // A validator that cannot run on the old rows either says nothing about the plan.
  if (!finished(before)) return [];
  if (!finished(after)) return ['the show checks crashed on the rows this plan leaves'];
  return addedErrors(parseErrorLines(before.output), parseErrorLines(after.output))
    .filter((e) => !isUntouchedImagePointer(e, beforeRows));
}

function rowsOf(buffer) {
  try {
    const json = JSON.parse(buffer.toString('utf8'));
    const rows = Array.isArray(json) ? json : json.shows;
    return Array.isArray(rows) ? rows : [];
  } catch { return []; }
}

function runShowChecks(root, showsFile) {
  const env = { ...process.env };
  delete env.VALIDATE_DATA_SHOWS_JSON;
  if (showsFile) env.VALIDATE_DATA_SHOWS_JSON = showsFile;
  const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'validate-data.js'), '--shows-only', '--dry-run'], {
    cwd: root, env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 10 * 60 * 1000,
  });
  return { exitCode: r.status === null ? -1 : r.status, output: `${r.stdout || ''}\n${r.stderr || ''}` };
}

/**
 * @param {{root: string, beforeShows: (Buffer|null|undefined), run?: Function, env?: object}} p
 *   beforeShows: shows.json as it was before the plan; without it there is nothing to compare with
 * @returns {string[]}
 */
function planShowErrors({ root, beforeShows, run = runShowChecks, env = process.env }) {
  if (env.PLAN_SHOWS_GATE_DISABLED === 'true' || !beforeShows) return [];
  const after = run(root, null);
  if (after.exitCode === 0) return []; // the usual case: one run
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-shows-'));
  try {
    const file = path.join(dir, 'shows.json');
    fs.writeFileSync(file, beforeShows);
    return decidePlanShows({ before: run(root, file), after, beforeRows: rowsOf(beforeShows) });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { decidePlanShows, planShowErrors, runShowChecks };
