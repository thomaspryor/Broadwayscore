'use strict';
/**
 * plan-shows-gate.js (BRO-8228): which shows would this fix plan leave failing "Run data validation"?
 *
 * execute-approved-fix.js checked only the shape of shows.json, so a plan could push a row validate-data.js
 * refuses: a shouted title, an opening night copied from a same-title show, a "revival" tag beside isRevival:false,
 * a second row for one production. Plans wrote 9 of the 12 bad show rows that turned the step red between
 * 2026-11-09 and 2026-12-30, one for 34 hours. This asks the validator itself, so a rule added there covers plans.
 *
 * ADVISORY by default: the errors are logged and recorded on the plan, and the plan still runs. A validator rule can
 * be wrong about a good row (the-engines synopsis, paranormal-activity dates), and refusing then blocks a real fix.
 * PLAN_SHOWS_GATE_ENFORCE=true refuses instead. PLAN_SHOWS_GATE_DISABLED=true turns the check off.
 *
 * Judged per show, never by comparing messages: those carry titles, dates and id lists, so repairing one of two
 * duplicates or retitling a broken row changes the words of an error the plan did not cause.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { parseErrorLines } = require('./validation-setdiff');
const { FINISHED_RE } = require('./core-push-gate');

const finished = (run) => Boolean(run) && (run.exitCode === 0 || FINISHED_RE.test(run.output));
const isEnforced = (env = process.env) => env.PLAN_SHOWS_GATE_ENFORCE === 'true';

// One line, many unrelated shows: each name is its own error.
const LIST_RE = /^(Duplicate show IDs|Duplicate slugs|Show IDs rejected by [^:]*): (.+)$/;
// Depends on a live origin/main lookup, so it can differ between two runs on the same rows. No plan has caused one.
const MISSING_IMAGE_RE = /local image file does not exist/;

/** Error lines -> [{ error, ids }], ids being the shows the line is about. Rows give slugs and titles their ids. */
function errorItems(output, rows) {
  const ids = new Set(rows.map((s) => s.id));
  const idsBy = (key, value) => rows.filter((s) => s[key] === value).map((s) => s.id);
  const items = [];
  for (const error of parseErrorLines(output)) {
    if (MISSING_IMAGE_RE.test(error)) continue;
    const list = LIST_RE.exec(error);
    if (list) {
      const key = list[1] === 'Duplicate slugs' ? 'slug' : 'id';
      for (const name of list[2].split(', ')) items.push({ error: `${list[1]}: ${name}`, ids: idsBy(key, name) });
      continue;
    }
    const named = (error.match(/[a-z0-9]+(?:-[a-z0-9]+)+/g) || []).filter((t) => ids.has(t));
    for (const m of error.matchAll(/[("]([a-z0-9]+)[)"]/g)) if (ids.has(m[1])) named.push(m[1]);
    const title = !named.length && /^(?:Active |Announced |Closed |Open )?show "(.+?)" (?:has|missing)\b/i.exec(error);
    items.push({ error, ids: [...new Set(title ? [...idsBy('title', title[1]), ...idsBy('id', title[1])] : named)] });
  }
  return items;
}

/** Ids whose rows differ between the two files. */
function changedIds(beforeRows, afterRows) {
  const group = (rows) => {
    const m = new Map();
    for (const r of rows) m.set(r.id, (m.get(r.id) || '') + JSON.stringify(r));
    return m;
  };
  const before = group(beforeRows);
  return new Set([...group(afterRows)].filter(([id, json]) => before.get(id) !== json).map(([id]) => id));
}

/**
 * PURE. Errors about a show the plan changed or added, none of whose shows had an error before. So an error that was
 * already there, in any wording, is never the plan's; a second fault added to an already failing show is not caught.
 */
function decidePlanShows({ before, after, beforeRows, afterRows }) {
  if (after.exitCode === 0) return [];
  // No verdict when the validator cannot run on the old rows either, or was killed (exitCode -1: timeout, memory).
  if (!finished(before) || after.exitCode === -1) return [];
  if (!finished(after)) return ['the show checks crashed on the rows this plan leaves'];
  const alreadyFailing = new Set(errorItems(before.output, beforeRows).flatMap((i) => i.ids));
  // A failing row re-added under a new id is the same row.
  const afterIds = new Set(afterRows.map((s) => s.id));
  const movedTitles = new Set(beforeRows.filter((s) => alreadyFailing.has(s.id) && !afterIds.has(s.id)).map((s) => s.title));
  for (const s of afterRows) if (movedTitles.has(s.title)) alreadyFailing.add(s.id);
  const changed = changedIds(beforeRows, afterRows);
  return errorItems(after.output, afterRows)
    .filter(({ ids }) => ids.some((id) => changed.has(id)) && !ids.some((id) => alreadyFailing.has(id)))
    .map(({ error }) => error);
}

function rowsOf(buffer) {
  const json = JSON.parse(buffer.toString('utf8'));
  const rows = Array.isArray(json) ? json : json.shows;
  if (!Array.isArray(rows)) throw new Error('shows.json has no shows array');
  return rows.filter((r) => r && typeof r === 'object');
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
 * @param {{root: string, beforeShows: (Buffer|null|undefined), showsFile: string, run?: Function, env?: object}} p
 *   beforeShows: shows.json as it was before the plan; without it there is nothing to compare with
 *   showsFile: shows.json as the plan left it
 * @returns {string[]}
 */
function planShowErrors({ root, beforeShows, showsFile, run = runShowChecks, env = process.env }) {
  if (env.PLAN_SHOWS_GATE_DISABLED === 'true' || !beforeShows) return [];
  let beforeRows; let afterRows;
  try {
    const afterShows = fs.readFileSync(showsFile);
    if (afterShows.equals(beforeShows)) return [];
    beforeRows = rowsOf(beforeShows);
    afterRows = rowsOf(afterShows);
  } catch { return []; } // an unreadable file is runValidation's to refuse
  const after = run(root, null);
  if (after.exitCode === 0) return []; // the usual case: one run
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-shows-'));
  try {
    const file = path.join(dir, 'shows.json');
    fs.writeFileSync(file, beforeShows);
    return decidePlanShows({ before: run(root, file), after, beforeRows, afterRows });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { decidePlanShows, planShowErrors, runShowChecks, isEnforced };
