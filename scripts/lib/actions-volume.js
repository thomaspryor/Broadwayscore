'use strict';

/**
 * actions-volume (BRO-8913): pure rules for the GitHub Actions run-volume audit.
 *
 * Three jobs:
 *   1. summarizeRuns: per workflow, how many runs, by which trigger event, and
 *      how many ended without doing work (skipped, cancelled, neutral).
 *   2. parseRunsBudget: read a workflow file's `# runs-budget: N/day` header
 *      (or `# runs-budget-ok: <reason>` for an exempt file).
 *   3. auditBudgets: compare real runs/day with the declared budget, and list
 *      workflow files that carry no budget line.
 *
 * Advisory by design (CLAUDE.md rule 19): the CLI exits 0 unless --strict.
 * The legacy list (scripts/lib/actions-budget-legacy.json) holds the files that
 * existed before the rule; only a file NOT on it needs a budget line, so the
 * audit flags every new workflow without growing a 340-file migration.
 */

// Conclusions that mean the run took (or could take) no useful action.
const NOOP_CONCLUSIONS = new Set(['skipped', 'cancelled', 'neutral', 'stale']);

const BUDGET_RE = /^\s*#\s*runs-budget:\s*(\d+(?:\.\d+)?)\s*\/\s*day\b/im;
const BUDGET_OK_RE = /^\s*#\s*runs-budget-ok:\s*(\S.*)$/im;

// Only the leading part of the file counts (before `jobs:`), so a commented
// line inside a run script or heredoc cannot satisfy or override the header.
function headerOf(text) {
  const src = String(text || '');
  const i = src.search(/^jobs:/m);
  return i < 0 ? src : src.slice(0, i);
}

function parseRunsBudget(text) {
  const src = headerOf(text);
  const m = BUDGET_RE.exec(src);
  if (m && Number(m[1]) > 0) return { budget: Number(m[1]), exempt: null };
  const ok = BUDGET_OK_RE.exec(src);
  if (ok) return { budget: null, exempt: ok[1].trim() };
  return { budget: null, exempt: null };
}

/**
 * @param {Array<{name?:string,path?:string,event?:string,conclusion?:string|null,status?:string,run_started_at?:string,created_at?:string,updated_at?:string}>} runs
 * @returns {Map<string,object>} keyed by workflow file name (path basename), else name
 */
function summarizeRuns(runs) {
  const out = new Map();
  for (const r of runs || []) {
    if (!r) continue;
    const key = r.path ? String(r.path).replace(/@.*$/, '').split('/').pop() : r.name;
    if (!key) continue;
    let s = out.get(key);
    if (!s) {
      s = { key, name: r.name || key, total: 0, noop: 0, failed: 0, runnerMinutes: 0, byEvent: {} };
      out.set(key, s);
    }
    s.total += 1;
    s.byEvent[r.event || 'unknown'] = (s.byEvent[r.event || 'unknown'] || 0) + 1;
    if (NOOP_CONCLUSIONS.has(r.conclusion)) s.noop += 1;
    else if (r.conclusion === 'failure' || r.conclusion === 'timed_out') s.failed += 1;
    const start = Date.parse(r.run_started_at || r.created_at || '');
    const end = Date.parse(r.updated_at || '');
    if (Number.isFinite(start) && Number.isFinite(end) && end > start && r.conclusion !== 'skipped') {
      s.runnerMinutes += (end - start) / 60000;
    }
  }
  return out;
}

function perDay(count, windowHours) {
  return windowHours > 0 ? (count * 24) / windowHours : 0;
}

/**
 * @param {Map<string,object>} summary from summarizeRuns
 * @param {Record<string,{budget:number|null,exempt:string|null}>} budgets by file name
 * @param {{windowHours:number, factor?:number}} opts
 * @returns {Array<{key:string, runsPerDay:number, budget:number, ratio:number}>}
 */
function overBudget(summary, budgets, { windowHours, factor = 2 } = {}) {
  const over = [];
  for (const [key, s] of summary) {
    const b = budgets[key];
    if (!b || b.budget == null) continue;
    const rpd = perDay(s.total, windowHours);
    if (rpd > b.budget * factor) {
      over.push({ key, runsPerDay: Math.round(rpd), budget: b.budget, ratio: Number((rpd / b.budget).toFixed(1)) });
    }
  }
  return over.sort((a, b) => b.ratio - a.ratio);
}

/**
 * Workflow files with no budget line that are not grandfathered.
 * @param {Record<string,string>} files file name -> text
 * @param {Iterable<string>} legacy file names that predate the rule
 */
function missingBudget(files, legacy) {
  const old = new Set(legacy || []);
  const missing = [];
  for (const [name, text] of Object.entries(files || {})) {
    if (old.has(name)) continue;
    const p = parseRunsBudget(text);
    if (p.budget == null && !p.exempt) missing.push(name);
  }
  return missing.sort();
}

module.exports = { parseRunsBudget, summarizeRuns, overBudget, missingBudget, perDay, NOOP_CONCLUSIONS };
