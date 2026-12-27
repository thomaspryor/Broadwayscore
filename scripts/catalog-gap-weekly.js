#!/usr/bin/env node
'use strict';
// venue-write-guard-ok: writes only data/audit/outlet-census/_catalog-gap-weekly.json (a report); never shows.json
/**
 * catalog-gap-weekly.js (BRO-9644): the weekly step that acts on the outlet census's New York catalogue gaps.
 *
 * Runs in the `census` job of .github/workflows/audit-census-recall.yml right after the census reports are
 * regenerated. It (1) decides which unplaced reviews add up to a show we lack (scripts/lib/catalog-gap-promote.js,
 * Option A: 2+ outlets), (2) writes the capped list to data/audit/outlet-census/_catalog-gap-weekly.json, (3) with
 * --card files ONE Linear dispatch card for the board worker, which validates each title with
 * scripts/validate-show-venue.js and adds it through an add-show approved-fix plan (the path BRO-9589 used by hand),
 * then gathers and scores its reviews, and (4) exits 1 when the step is blind or the count jumps, so the workflow's
 * failure notice fires.
 *
 * FREE: reads local files only. The one outbound call is the Linear card (no scraper or LLM spend).
 * Cap: at most --max-new (default 8) titles per week; the rest are listed as 'capped' and roll to next week.
 *
 * Usage:
 *   node scripts/catalog-gap-weekly.js [--dry-run] [--card] [--max-new=8] [--reports-dir=DIR] [--shows=FILE]
 *        [--diary=FILE] [--dispositions=FILE] [--out=FILE] [--now=ISO]
 *   node scripts/catalog-gap-weekly.js --verify   every title in the weekly file is in shows.json or decided
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { hasHelpFlag } = require('./lib/cli-help');
const { proposeCatalogGapShows, gapHealthVerdict } = require('./lib/catalog-gap-promote');

const ROOT = path.join(__dirname, '..');
const DEFAULT_DIR = path.join(ROOT, 'data', 'audit', 'outlet-census');
const CARD_TITLE = 'Catalogue gaps: New York shows reviewed by tracked outlets that we do not list';
const USAGE = 'Usage: node scripts/catalog-gap-weekly.js [--dry-run] [--card] [--verify] [--max-new=8] [--reports-dir=DIR] [--shows=FILE] [--diary=FILE] [--dispositions=FILE] [--out=FILE] [--now=ISO]';

function parseArgs(argv) {
  const o = { dryRun: false, card: false, verify: false, maxNew: 8, reportsDir: DEFAULT_DIR, shows: path.join(ROOT, 'data', 'shows.json'), diary: path.join(ROOT, 'data', 'diary-shows.json'), dispositions: path.join(ROOT, 'data', 'audit', 'catalog-gap-dispositions.json'), out: null, now: new Date().toISOString(), lookbackDays: 365 };
  for (const a of argv) {
    const [k, v] = a.replace(/^--/, '').split(/=(.*)/s);
    if (k === 'dry-run') o.dryRun = true;
    else if (k === 'card') o.card = true;
    else if (k === 'verify') o.verify = true;
    else if (k === 'max-new') o.maxNew = Math.max(1, Math.min(25, Number(v) || 8));
    else if (k === 'reports-dir') o.reportsDir = path.resolve(v);
    else if (k === 'shows') o.shows = path.resolve(v);
    else if (k === 'diary') o.diary = path.resolve(v);
    else if (k === 'dispositions') o.dispositions = path.resolve(v);
    else if (k === 'out') o.out = path.resolve(v);
    else if (k === 'now') o.now = new Date(v).toISOString();
    else if (k === 'lookback-days') o.lookbackDays = Number(v) || 365;
    else if (k === 'max-age-days') o.maxAgeDays = Number(v) || null;
    else throw new Error(`unknown option --${k}\n${USAGE}`);
  }
  if (!o.out) o.out = path.join(o.reportsDir, '_catalog-gap-weekly.json');
  return o;
}

const readJson = (f, fallback) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; } };
const showRows = (j) => (Array.isArray(j) ? j : (j && j.shows) || []);

/** ISO week label, e.g. 2026-W51 (UTC). */
function isoWeek(iso) {
  const d = new Date(iso);
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return `${t.getUTCFullYear()}-W${String(Math.ceil(((t - y0) / 86400000 + 1) / 7)).padStart(2, '0')}`;
}

function loadReports(dir) {
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.report.json')); } catch { /* none */ }
  const reports = [];
  let unreadable = 0;
  for (const f of files) {
    const r = readJson(path.join(dir, f), null);
    if (r && r.outletId) reports.push(r); else unreadable++;
  }
  return { reports, expected: files.length, unreadable };
}

/** Attach a venue and date hint from the diary catalogue when it knows the show (a lead for the validator, never a source). */
function diaryHints(candidates, diaryRows) {
  const { titleWordsAppear } = require('./lib/outlet-census');
  for (const c of candidates) {
    const d = (diaryRows || []).find((x) => x && x.title && /new york/i.test(x.city || '') && /^(off-)?broadway$/i.test(x.category || '') && String(x.openingDate || '') >= c.firstReview.slice(0, 4) + '-01-01'
      && titleWordsAppear({ title: x.title }, c.phrase));
    if (d) c.diaryHint = { title: d.title, venue: d.venue, openingDate: d.openingDate, diaryId: d.id };
  }
}

function buildPlan(o) {
  const { reports, expected, unreadable } = loadReports(o.reportsDir);
  const shows = showRows(readJson(o.shows, []));
  const diary = showRows(readJson(o.diary, []));
  const dispositions = (readJson(o.dispositions, {}) || {}).titles || {};
  const since = new Date(Date.parse(o.now) - o.lookbackDays * 86400000).toISOString().slice(0, 10);
  const result = proposeCatalogGapShows(reports, shows, { maxNew: o.maxNew, sinceDate: since, dispositions });
  diaryHints(result.candidates, diary);
  const prev = readJson(o.out, {});
  // A same-week rerun replaces that week's entry instead of adding a second sample.
  const history = [...(prev.history || [])];
  if (prev.week === isoWeek(o.now) && history.length) history.pop();
  history.splice(0, Math.max(0, history.length - 11));
  const newest = reports.map((r) => Date.parse(r.generatedAt)).filter(Number.isFinite).sort((a, b) => b - a)[0];
  const health = gapHealthVerdict({
    reportsRead: reports.length, reportsExpected: expected,
    // Report generatedAt only moves when a report's content changes (census skips stamp-only rewrites), so age is opt-in.
    newestReportAgeDays: o.maxAgeDays && newest ? (Date.parse(o.now) - newest) / 86400000 : null, maxAgeDays: o.maxAgeDays || 9,
    candidateCount: result.stats.candidates, history,
  });
  if (!shows.length) { health.ok = false; health.problems.push('shows.json unreadable or empty'); }
  return {
    week: isoWeek(o.now), generatedAt: o.now, since, outletsRead: reports.length, reportsUnreadable: unreadable,
    candidates: result.candidates, capped: result.capped.map((c) => ({ title: c.title, outlets: c.outlets, firstReview: c.firstReview })),
    skipped: result.skipped.map((c) => ({ title: c.title, reason: c.reason })), stats: result.stats,
    history: [...history, result.stats.candidates], health,
  };
}

function cardNotes(plan) {
  const lines = [
    `Weekly list from the outlet census (${plan.week}): ${plan.candidates.length} New York title(s) that 2 or more tracked outlets reviewed and that data/shows.json does not carry. Evidence URLs are below (also in data/audit/outlet-census/_catalog-gap-weekly.json on main once the weekly commit lands).`,
    '',
    'For each title below: (1) check it is a staged New York production, not a concert, reading or another market; (2) run `node scripts/validate-show-venue.js` for it (two sources, CLAUDE.md rule 3; TDF + producer or venue page counts); (3) add it with an add-show approved-fix plan (scripts/pending-fix-actions.md; model data/pending-fixes/bro-4259.json); (4) dispatch gather-reviews.yml for the new id and confirm it scores. Option A only (docs/specs/off-off-broadway-plan.md): do not add a title with one review. A title that is not a show, or cannot be validated, goes into data/audit/catalog-gap-dispositions.json as {"titles": {"<normalized title>": {"decision": "not-a-show|unvalidated|other-market", "reason": "..."}}} so next week does not list it again.',
    '',
  ];
  plan.candidates.forEach((c, i) => {
    lines.push(`${i + 1}. ${c.title} (${c.outlets.length} outlets: ${c.outlets.join(', ')}; reviews ${c.firstReview} to ${c.lastReview})`);
    if (c.diaryHint) lines.push(`   venue/date hint (diary catalogue, not a source): ${c.diaryHint.venue || '?'}, ${c.diaryHint.openingDate || '?'}`);
    c.urls.slice(0, 4).forEach((u) => lines.push(`   ${u}`));
  });
  if (plan.capped.length) lines.push('', `Over this week's cap, rolled to next week: ${plan.capped.map((c) => c.title).join('; ')}.`);
  lines.push('', 'Closes when every title above is added (PR-EVIDENCE on the add-show land) or has a disposition entry.');
  return lines.join('\n');
}

function run(cmd, args, opts) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

/** One card: file it, or add this week's list to the open one (ALREADY-OPEN). `exec` is injectable for tests. */
function fileWeeklyCard(plan, exec = run) {
  if (!plan.candidates.length) return { action: 'none', reason: 'no candidates this week' };
  return fileListCard({ title: CARD_TITLE, notes: cardNotes(plan), week: plan.week }, exec);
}

/** The same one-card rule for any weekly list (uk-tour-gaps-weekly.js files its own title through it). */
function fileListCard({ title, notes, week }, exec = run) {
  const brain = path.join(__dirname, 'linear-brain.js');
  const open = exec('node', [brain, 'find', title, '--exact-title']);
  let existing = null;
  try { existing = JSON.parse(open.stdout.split('\n').filter((l) => !l.startsWith('[linear-request]')).join('\n') || 'null'); } catch { /* none */ }
  if (existing && existing.identifier) {
    const c = exec('node', [brain, 'update', existing.identifier, '--comment', `Update ${week}:\n\n${notes}`]);
    return { action: c.status === 0 ? 'commented' : 'comment-failed', issue: existing.identifier, status: c.status, detail: c.stderr.slice(-300) };
  }
  const c = exec('node', [brain, 'create', title, '--dispatch', '--priority', '2', '--source', 'workflow:audit-census-recall', '--model', 'sonnet',
    '--no-verify', 'weekly lead list; closes with PR-EVIDENCE on the add-show land or a disposition entry, not a script check', '--notes', notes]);
  // Exit 8: an open near-twin exists (NEAR_DUPLICATE_OPEN). Comment on it instead of failing the weekly job.
  if (c.status === 8) {
    const twin = /__BOARD_CARD_MATCH__=(BRO-\d+)/.exec(c.stdout + c.stderr);
    if (twin) {
      const u = exec('node', [brain, 'update', twin[1], '--comment', `Update ${week}:\n\n${notes}`]);
      return { action: u.status === 0 ? 'commented' : 'comment-failed', issue: twin[1], status: u.status, detail: u.stderr.slice(-300) };
    }
  }
  return { action: c.status === 0 ? 'created' : 'create-failed', status: c.status, detail: (c.stdout + c.stderr).slice(-300) };
}

/** --verify: every candidate in the committed weekly file is held in shows.json or has a disposition. */
function verifyHandled(o) {
  const plan = readJson(o.out, null);
  if (!plan) return { ok: false, open: ['weekly file missing'] };
  const shows = showRows(readJson(o.shows, []));
  const dispositions = (readJson(o.dispositions, {}) || {}).titles || {};
  const open = (plan.candidates || []).filter((c) => !dispositions[c.phrase] && !heldNow(c, shows)).map((c) => c.title);
  return { ok: open.length === 0, open };
}

function heldNow(c, shows) {
  const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const words = (s) => norm(s).split(' ').filter((w) => w.length >= 3);
  const pw = words(c.phrase);
  return shows.some((sh) => {
    const sw = new Set(words(sh.title));
    return pw.length > 0 && pw.every((w) => sw.has(w)) && String(sh.openingDate || '9999') >= `${c.firstReview.slice(0, 4)}-01-01`;
  });
}

function main(argv) {
  if (hasHelpFlag(argv)) { console.log(USAGE); return 0; }
  let o;
  try { o = parseArgs(argv); } catch (e) { console.error(e.message); return 2; }
  if (o.verify) {
    const v = verifyHandled(o);
    console.log(v.ok ? 'catalog-gap: every listed title is added or decided' : `catalog-gap: ${v.open.length} still open: ${v.open.join('; ')}`);
    return v.ok ? 0 : 1;
  }
  const plan = buildPlan(o);
  const md = [`### Catalogue gaps (${plan.week})`, `${plan.candidates.length} New York title(s) with 2+ outlets, ${plan.capped.length} over the cap, ${plan.skipped.length} skipped; ${plan.outletsRead} outlet reports read.`,
    ...plan.candidates.map((c) => `- ${c.title}: ${c.outlets.join(', ')} (${c.firstReview} to ${c.lastReview})${c.diaryHint ? ` [diary: ${c.diaryHint.venue}]` : ''}`)];
  if (!plan.health.ok) md.push('', `HEALTH: ${plan.health.problems.join('; ')}`);
  console.log(md.join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY && !o.dryRun) { try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md.join('\n')}\n`); } catch { /* summary is advisory */ } }
  if (!o.dryRun) {
    fs.mkdirSync(path.dirname(o.out), { recursive: true });
    fs.writeFileSync(o.out, `${JSON.stringify(plan, null, 2)}\n`);
  }
  let rc = plan.health.ok ? 0 : 1;
  if (o.card && !o.dryRun && plan.health.ok) {
    const r = fileWeeklyCard(plan);
    console.log(`card: ${JSON.stringify(r)}`);
    if (/failed$/.test(r.action)) { console.error(`::error::catalog-gap card step failed (${r.action})`); rc = 1; }
  }
  return rc;
}

if (require.main === module) require('./lib/exit-flushed').exitFlushed(main(process.argv.slice(2)));

module.exports = { parseArgs, isoWeek, buildPlan, cardNotes, fileWeeklyCard, fileListCard, verifyHandled, heldNow, CARD_TITLE };
