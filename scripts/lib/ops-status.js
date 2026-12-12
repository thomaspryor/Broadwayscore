'use strict';
/**
 * BRO-8693: the owner's live status dashboard (a claude.ai Artifact) reads ONE
 * Linear document that this module builds. Pure builders + plain-English strings
 * live here; scripts/ops-status-snapshot.js is the thin CLI that gathers inputs
 * and writes the document.
 *
 * Why a Linear document: the page reads it through the owner's Linear connector
 * `get_document`, a read-only tool. The board's card titles already live in
 * Linear, so nothing private leaves it, and the page never holds a
 * write-capable grant (the plan-review rejected Supabase `execute_sql`).
 *
 * Every section is an envelope {ok, observedAt, error, data}. A failed source
 * keeps the previous run's good data (marked with its own observedAt), so a
 * fresh `generatedAt` can never hide a stale section, and "unknown" is never
 * rendered as "fine".
 */

const SNAPSHOT_VERSION = 1;
const SECTION_KEYS = ['board', 'site', 'runs', 'reviews'];
const DOC_TITLE = 'Owner status snapshot (automatic)';
const JSON_FENCE = /```json\s*\n([\s\S]*?)\n```/;

// Key workflows the owner cares about, by stable file name, with a plain name.
const KEY_WORKFLOWS = [
  { file: 'vercel-deploy.yml', name: 'Publishing the website' },
  { file: 'land.yml', name: 'Landing finished work' },
  { file: 'rebuild-reviews.yml', name: 'Rebuilding the review scores' },
  { file: 'opening-night-poller.yml', name: 'Watching for opening-night reviews' },
  { file: 'gather-reviews.yml', name: 'Collecting new reviews' },
  { file: 'data-health-check.yml', name: 'Daily data health check' },
  { file: 'test.yml', name: 'Automatic tests' },
];

const REVIEW_WINDOW_DAYS = 4;
const MAX_LIST = 12;

function section(data, now) {
  return { ok: true, observedAt: now.toISOString(), error: null, data };
}

function failedSection(err, prev) {
  const message = plainError(err);
  if (prev && prev.data) return { ok: false, observedAt: prev.observedAt || null, error: message, data: prev.data };
  return { ok: false, observedAt: null, error: message, data: null };
}

// Errors reach the owner's page and the public Actions log: keep them short and
// free of tokens, URLs with query strings and card titles.
function plainError(err) {
  const raw = String((err && err.message) || err || 'unknown error').split('\n')[0];
  return raw.replace(/https?:\/\/\S+/g, '[link]').replace(/Bearer\s+\S+/gi, 'Bearer [hidden]').slice(0, 160);
}

// ---------------------------------------------------------------- board
function buildBoard(report) {
  if (!report || !Array.isArray(report.cards) || !Array.isArray(report.categories)) {
    throw new Error('board report missing cards or categories');
  }
  const pick = (key) => report.cards
    .filter((c) => c.category === key)
    .sort((a, b) => (a.priority || 9) - (b.priority || 9))
    .slice(0, MAX_LIST)
    .map((c) => ({ title: c.title, url: c.url, urgent: c.priority === 1 || c.priority === 2 }));
  const count = (key) => {
    const cat = report.categories.find((c) => c.key === key);
    return cat ? cat.exclusive : 0;
  };
  return {
    open: report.open != null ? report.open : report.cards.length,
    waitingOnYou: count('waiting-owner'),
    beingWorked: count('being-worked'),
    stalled: count('started-idle'),
    checkFailed: count('dated-past-failed'),
    answeredCheck: report.answeredCheck || null,
    categories: report.categories
      .filter((c) => c.exclusive > 0)
      .map((c) => ({ label: c.label, count: c.exclusive, urgent: (c.byPriority && (c.byPriority.urgent + c.byPriority.high)) || 0 })),
    waitingOnYouCards: pick('waiting-owner'),
    beingWorkedCards: pick('being-worked'),
    flow24h: report.flow ? { added: report.flow.created, done: report.flow.done } : null,
    health: report.health || null,
  };
}

// ---------------------------------------------------------------- site
/**
 * @param {object} p
 * @param {{sha:string|null, ageSec:number|null}} p.deploy   live production deployment
 * @param {'clean'|'dirty'|'error'|null} p.codeState         site code since the live commit
 * @param {number} p.codeFilesWaiting
 * @param {'clean'|'dirty'|'error'|null} p.dataState          compareDataShas() result
 * @param {number} p.backstopSec                              deploy gate's staleness backstop
 */
function buildSite({ deploy, codeState, codeFilesWaiting = 0, dataState, backstopSec }) {
  const ageSec = deploy && deploy.ageSec != null ? deploy.ageSec : null;
  const waiting = codeState === 'dirty' || dataState === 'dirty';
  const known = codeState === 'clean' || codeState === 'dirty';
  const dataKnown = dataState === 'clean' || dataState === 'dirty';
  let state;
  if (!deploy || !deploy.sha || ageSec == null) state = 'unknown';
  else if (waiting && ageSec > backstopSec + 3600) state = 'stuck';
  else if (waiting) state = 'waiting';
  else if (known && dataKnown) state = 'current';
  else state = 'unknown';
  return {
    state,
    lastDeployAgeSec: ageSec,
    codeWaiting: codeState === 'dirty' ? codeFilesWaiting : 0,
    dataWaiting: dataState === 'dirty',
    codeState: codeState || 'unknown',
    dataState: dataState || 'unknown',
  };
}

/** Pure: does a changed path count as website code (CODE_PATHS prefixes or exact files)? */
function isSiteCodePath(file, codePaths) {
  return codePaths.some((p) => (p.endsWith('/') ? file.startsWith(p) : file === p));
}

/** Pure: GitHub compare JSON (live sha ... main) -> {state, files}. */
function codeStateFromCompare(cmp, codePaths) {
  if (!cmp || typeof cmp.status !== 'string') return { state: 'error', files: 0 };
  if (cmp.status === 'identical' || cmp.status === 'behind') return { state: 'clean', files: 0 };
  const files = Array.isArray(cmp.files) ? cmp.files : null;
  // The compare API lists at most 300 files; past that, say "changes waiting" without a count.
  if (!files) return { state: 'error', files: 0 };
  const site = files.filter((f) => isSiteCodePath(f.filename, codePaths)).length;
  if (site > 0) return { state: 'dirty', files: site };
  if (files.length >= 300) return { state: 'error', files: 0 };
  return { state: 'clean', files: 0 };
}

/** Pure: should-deploy-gate runDiff() result -> {state, files}. Its file list is capped at 20. */
function codeStateFromTreeDiff(d) {
  if (!d || (d.result !== 'clean' && d.result !== 'dirty')) return { state: 'error', files: 0 };
  if (d.result === 'clean') return { state: 'clean', files: 0 };
  return { state: 'dirty', files: Array.isArray(d.files) && d.files.length ? d.files.length : 1 };
}

// ---------------------------------------------------------------- runs
// A run still queued this long is a GitHub ghost (queued with no jobs, BRO-8908/8967), not work waiting its turn.
const STUCK_QUEUED_MS = 3 * 60 * 60 * 1000;

function buildRuns(activeRuns, latestByFile, now = Date.now()) {
  const runStatus = (r) => {
    if (r.status !== 'queued') return 'running';
    const created = Date.parse(r.created_at || '');
    return Number.isFinite(created) && now - created > STUCK_QUEUED_MS ? 'stuck (GitHub never started it)' : 'waiting to start';
  };
  const nameFor = (path) => {
    const file = String(path || '').split('/').pop();
    const k = KEY_WORKFLOWS.find((w) => w.file === file);
    return k ? k.name : null;
  };
  const active = (activeRuns || [])
    .map((r) => ({ name: nameFor(r.path) || plainWorkflowName(r.name), status: runStatus(r), startedAt: r.run_started_at || r.created_at || null, key: !!nameFor(r.path) }))
    .sort((a, b) => (b.key - a.key) || String(b.startedAt).localeCompare(String(a.startedAt)));
  const key = KEY_WORKFLOWS.map((w) => {
    const r = latestByFile ? latestByFile[w.file] : undefined;
    if (r === undefined) return { name: w.name, result: 'unknown', at: null };
    if (r === null) return { name: w.name, result: 'never ran', at: null };
    return { name: w.name, result: plainConclusion(r), at: r.updated_at || r.created_at || null };
  });
  return {
    runningCount: active.filter((r) => r.status === 'running').length,
    queuedCount: active.filter((r) => r.status === 'waiting to start').length,
    stuckCount: active.filter((r) => r.status.startsWith('stuck')).length,
    active: active.slice(0, 15),
    key,
  };
}

function plainWorkflowName(name) {
  return String(name || 'Background job').replace(/\b[A-Z]{2,}-\d+\b/g, '').replace(/\s{2,}/g, ' ').trim().slice(0, 60) || 'Background job';
}

function plainConclusion(run) {
  if (run.status && run.status !== 'completed') return 'running now';
  switch (run.conclusion) {
    case 'success': return 'worked';
    case 'failure': case 'timed_out': case 'startup_failure': return 'failed';
    case 'cancelled': return 'stopped early';
    case 'skipped': case 'neutral': return 'skipped';
    default: return 'unknown';
  }
}

// ---------------------------------------------------------------- reviews
function buildReviews(reviews, shows, now, days = REVIEW_WINDOW_DAYS) {
  if (!Array.isArray(reviews)) throw new Error('reviews missing');
  const titleById = new Map((shows || []).map((s) => [s.id, s.title]));
  const today = now.toISOString().slice(0, 10);
  const cutoff = new Date(now.getTime() - days * 86400000).toISOString().slice(0, 10);
  const byShow = new Map();
  let total = 0;
  for (const r of reviews) {
    // Same exclusions as scoring: reviews of the wrong show/production and roundups don't count.
    if (r.wrongShow || r.wrongProduction || r.isRoundupArticle) continue;
    const d = typeof r.publishDate === 'string' && /^\d{4}-\d\d-\d\d$/.test(r.publishDate.slice(0, 10)) ? r.publishDate.slice(0, 10) : null;
    if (!d || d < cutoff || d > today) continue;
    total++;
    const title = titleById.get(r.showId) || 'A show not yet listed';
    const e = byShow.get(title) || { show: title, count: 0, outlets: new Set(), latest: d };
    e.count++;
    if (r.outlet) e.outlets.add(r.outlet);
    if (d > e.latest) e.latest = d;
    byShow.set(title, e);
  }
  const shows_ = [...byShow.values()]
    .sort((a, b) => b.count - a.count || b.latest.localeCompare(a.latest))
    .map((e) => ({ show: e.show, count: e.count, outlets: [...e.outlets].slice(0, 6), latest: e.latest }));
  return { days, total, showCount: shows_.length, shows: shows_.slice(0, 25) };
}

// ---------------------------------------------------------------- document
function mergeSections(fresh, prev) {
  const out = {};
  for (const k of SECTION_KEYS) {
    const f = fresh[k];
    if (f && f.ok) out[k] = f;
    else out[k] = failedSection(f ? f.error : 'not gathered', prev && prev.sections ? prev.sections[k] : null);
  }
  return out;
}

function summaryLine(sections) {
  const parts = [];
  const site = sections.site;
  if (site.ok && site.data) {
    parts.push({ current: 'The live site is up to date.', waiting: 'The live site has updates waiting to publish.', stuck: 'The live site looks stuck: updates have waited over 4 hours.', unknown: 'Can’t tell if the live site is up to date.' }[site.data.state]);
  } else parts.push('Can’t tell if the live site is up to date.');
  const b = sections.board;
  if (b.ok && b.data) parts.push(b.data.waitingOnYou === 1 ? '1 card is waiting on you.' : `${b.data.waitingOnYou} cards are waiting on you.`);
  const r = sections.reviews;
  if (r.ok && r.data) parts.push(`${r.data.total} reviews published in the last ${r.data.days} days.`);
  return parts.join(' ');
}

function buildSnapshot(fresh, prev, now) {
  const sections = mergeSections(fresh, prev);
  return { version: SNAPSHOT_VERSION, generatedAt: now.toISOString(), summary: summaryLine(sections), sections };
}

function renderDocument(snapshot) {
  return [
    'This page is written automatically every 30 minutes for the status dashboard. Do not edit it by hand.',
    '',
    '```json',
    JSON.stringify(snapshot),
    '```',
    '',
  ].join('\n');
}

function parseDocument(content) {
  if (typeof content !== 'string') return null;
  const m = content.match(JSON_FENCE);
  if (!m) return null;
  try {
    const j = JSON.parse(m[1]);
    return j && j.version === SNAPSHOT_VERSION && j.sections ? j : null;
  } catch {
    return null;
  }
}

/** A run where every section failed must not overwrite the last good document. */
function shouldWrite(fresh) {
  return SECTION_KEYS.some((k) => fresh[k] && fresh[k].ok);
}

module.exports = {
  SNAPSHOT_VERSION, SECTION_KEYS, DOC_TITLE, KEY_WORKFLOWS, REVIEW_WINDOW_DAYS,
  section, failedSection, plainError,
  buildBoard, buildSite, isSiteCodePath, codeStateFromCompare, codeStateFromTreeDiff, buildRuns, plainConclusion, plainWorkflowName, buildReviews,
  mergeSections, summaryLine, buildSnapshot, renderDocument, parseDocument, shouldWrite,
};
