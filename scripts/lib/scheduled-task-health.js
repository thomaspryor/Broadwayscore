/**
 * scheduled-task-health.js — pure classifier for Claude scheduled tasks
 * (BRO-9416). Fed the entries `list_triggers` returns (claude-code-remote MCP),
 * it says which tasks need attention. No I/O: the daily cloud-worker check
 * (docs/cloud-routines/cloud-worker-check.md step 3e) fetches the entries and
 * the archived-session set, then prints verdicts through this module.
 *
 * Checks (a task can hit several):
 *   FAILED          enabled, last_run.status is FAILED
 *   STALE_RECURRING enabled cron task, last fire older than 2x its interval
 *   ONE_SHOT_MISSED enabled one-shot, run_once_at > 3h past, never fired
 *   ARCHIVED_TARGET persistent_session_id points at an archived session
 */
'use strict';

const HOUR = 3600 * 1000;
const MINUTE = 60 * 1000;
const ONE_SHOT_GRACE_MS = 3 * HOUR;
const STALE_FACTOR = 2;
const SCAN_DAYS = 400; // enough for a monthly/yearly-ish cron to show two fires

const FIELD_RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

function parseField(spec, [lo, hi], isDow, names) {
  const out = new Set();
  if (names) {
    spec = spec.toUpperCase().replace(/[A-Z]{3}/g, (n) => {
      const i = names.indexOf(n);
      return i < 0 ? 'x' : String(names === MONTHS ? i + 1 : i);
    });
  }
  for (const part of spec.split(',')) {
    const [rangePart, stepPart] = part.split('/');
    const step = stepPart ? parseInt(stepPart, 10) : 1;
    if (!(step > 0)) return null;
    let a;
    let b;
    if (rangePart === '*') { a = lo; b = hi; }
    else if (rangePart.includes('-')) { [a, b] = rangePart.split('-').map((n) => parseInt(n, 10)); }
    else { a = parseInt(rangePart, 10); b = stepPart ? hi : a; }
    if (!Number.isInteger(a) || !Number.isInteger(b)) return null;
    if (a < lo || b > (isDow ? 7 : hi) || a > b) return null;
    for (let v = a; v <= b; v += step) out.add(isDow && v === 7 ? 0 : v);
  }
  return out;
}

/** Parse a 5-field cron (optional "CRON_TZ=zone " prefix is ignored: only the gap between fires matters). */
function parseCron(expr) {
  if (typeof expr !== 'string') return null;
  const body = expr.replace(/^CRON_TZ=\S+\s+/, '').trim();
  const f = body.split(/\s+/);
  if (f.length !== 5) return null;
  const sets = f.map((s, i) => parseField(s, FIELD_RANGES[i], i === 4, i === 3 ? MONTHS : i === 4 ? DAYS : null));
  if (sets.some((s) => !s)) return null;
  return { sets, domStar: f[2].startsWith('*'), dowStar: f[4].startsWith('*') };
}

function matches(c, d) {
  const [mi, h, dom, mo, dow] = c.sets;
  if (!mi.has(d.getUTCMinutes()) || !h.has(d.getUTCHours()) || !mo.has(d.getUTCMonth() + 1)) return false;
  const domOk = dom.has(d.getUTCDate());
  const dowOk = dow.has(d.getUTCDay());
  if (c.domStar && c.dowStar) return true;
  if (c.domStar) return dowOk;
  if (c.dowStar) return domOk;
  return domOk || dowOk; // standard cron: either matches when both restricted
}

/**
 * Largest gap (ms) between consecutive fires in the next SCAN_DAYS days, or
 * null if the cron cannot be parsed / never fires twice. The largest gap, not
 * the smallest, so "weekdays 9am" is allowed to be silent across a weekend.
 */
function maxCronGapMs(expr, fromMs = Date.UTC(2026, 0, 1)) {
  const c = parseCron(expr);
  if (!c) return null;
  const start = Math.ceil(fromMs / MINUTE) * MINUTE;
  const end = start + SCAN_DAYS * 24 * HOUR;
  let prev = null;
  let maxGap = null;
  for (let t = start; t < end; t += MINUTE) {
    if (matches(c, new Date(t))) {
      if (prev !== null) maxGap = Math.max(maxGap ?? 0, t - prev);
      prev = t;
    }
  }
  if (maxGap === null) return SCAN_DAYS * 24 * HOUR; // fires at most once in the window (yearly, Feb 29): treat as the window
  return maxGap;
}

function lastFiredMs(task) {
  const raw = task.last_fired_at || (task.last_run && task.last_run.fired_at) || null;
  const t = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(t) ? t : null;
}

/**
 * @param {object} task    one list_triggers entry
 * @param {number} nowMs
 * @param {{archivedSessions?: Set<string>|string[]}} [opts]
 * @returns {{id:string,name:string,verdict:'ok'|'unhealthy'|'skipped',findings:{code:string,detail:string}[]}}
 */
function classifyTask(task, nowMs, opts = {}) {
  const archived = opts.archivedSessions instanceof Set
    ? opts.archivedSessions
    : new Set(opts.archivedSessions || []);
  const base = { id: task.id, name: task.name || '(unnamed)', findings: [] };

  if (task.enabled === false) return { ...base, verdict: 'skipped', findings: [] };

  const last = lastFiredMs(task);
  const findings = base.findings;

  if (task.last_run && /(^|_)FAILED$/.test(String(task.last_run.status).toUpperCase())) {
    findings.push({ code: 'FAILED', detail: `last run failed${task.last_run.fired_at ? ` (fired ${task.last_run.fired_at})` : ''}` });
  }

  if (task.run_once_at) {
    const due = Date.parse(task.run_once_at);
    if (Number.isFinite(due) && nowMs - due > ONE_SHOT_GRACE_MS && last === null) {
      findings.push({ code: 'ONE_SHOT_MISSED', detail: `run_once_at ${task.run_once_at} passed ${Math.round((nowMs - due) / HOUR)}h ago, never fired` });
    }
  } else if (task.cron_expression) {
    const gap = maxCronGapMs(task.cron_expression);
    if (gap === null) {
      findings.push({ code: 'UNPARSEABLE_CRON', detail: `cannot read cron "${task.cron_expression}"` });
    } else if (last !== null && nowMs - last > STALE_FACTOR * gap) {
      findings.push({ code: 'STALE_RECURRING', detail: `last fired ${Math.round((nowMs - last) / HOUR)}h ago, interval up to ${Math.round(gap / HOUR)}h` });
    } else if (last === null && !Number.isFinite(Date.parse(task.created_at))) {
      findings.push({ code: 'NEVER_FIRED_UNKNOWN_AGE', detail: 'never fired and created_at missing, cannot tell if it is overdue' });
    } else if (last === null && nowMs - Date.parse(task.created_at) > STALE_FACTOR * gap) {
      findings.push({ code: 'STALE_RECURRING', detail: `never fired, created ${task.created_at}, interval up to ${Math.round(gap / HOUR)}h` });
    }
  }

  if (task.persistent_session_id && archived.has(task.persistent_session_id)) {
    findings.push({ code: 'ARCHIVED_TARGET', detail: `fires into archived session ${task.persistent_session_id}` });
  }

  return { ...base, verdict: findings.length ? 'unhealthy' : 'ok', findings };
}

function classifyAll(tasks, nowMs, opts = {}) {
  return (tasks || []).map((t) => classifyTask(t, nowMs, opts));
}

/** One line per task, plus a summary line. */
function formatReport(results) {
  const lines = results.map((r) => `${r.verdict.toUpperCase().padEnd(9)} ${r.id} ${r.name}${r.findings.length ? ' :: ' + r.findings.map((f) => `${f.code}: ${f.detail}`).join('; ') : ''}`);
  const bad = results.filter((r) => r.verdict === 'unhealthy').length;
  lines.push(`${results.length} tasks, ${bad} unhealthy`);
  return lines.join('\n');
}

module.exports = { classifyTask, classifyAll, formatReport, maxCronGapMs, parseCron, ONE_SHOT_GRACE_MS, STALE_FACTOR };
