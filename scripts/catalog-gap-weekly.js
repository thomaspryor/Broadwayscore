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
const { cardNotes, fileWeeklyCard, fileListCard, CARD_TITLE } = require('./lib/catalog-gap-weekly-card');
const { hasHelpFlag } = require('./lib/cli-help');
const { proposeCatalogGapShows, gapHealthVerdict, findDisposition } = require('./lib/catalog-gap-promote');

const ROOT = path.join(__dirname, '..');
const DEFAULT_DIR = path.join(ROOT, 'data', 'audit', 'outlet-census');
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

/** --verify: every candidate in the committed weekly file is held in shows.json or has a disposition. */
function verifyHandled(o) {
  const plan = readJson(o.out, null);
  if (!plan) return { ok: false, open: ['weekly file missing'] };
  // A blind week can list zero titles; that is not "every title handled".
  if (!plan.health || !plan.health.ok) return { ok: false, open: [`weekly file unhealthy: ${((plan.health || {}).problems || ['no health verdict']).join('; ')}`] };
  const shows = showRows(readJson(o.shows, []));
  const dispositions = (readJson(o.dispositions, {}) || {}).titles || {};
  const open = (plan.candidates || []).filter((c) => !findDisposition(dispositions, c.phrase) && !heldNow(c, shows)).map((c) => c.title);
  // Titles over the weekly cap are still unhandled, including ones an earlier week listed and newer ones pushed out.
  open.push(...(plan.capped || []).map((c) => `${c.title} (over this week's cap)`));
  return { ok: open.length === 0, open };
}

function heldNow(c, shows) {
  const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const words = (s) => norm(s).split(' ').filter((w) => w.length >= 3);
  // A trailing headline article ("... the review") is not part of the title (same rule as findDisposition).
  const pw = words(String(c.phrase || '').replace(/ the$/, ''));
  // Opened this calendar year, or up to 90 days before the first review (a December opening reviewed in January).
  const jan1 = `${c.firstReview.slice(0, 4)}-01-01`;
  const lead = new Date(Date.parse(c.firstReview) - 90 * 86400000).toISOString().slice(0, 10);
  const earliest = lead < jan1 ? lead : jan1;
  return shows.some((sh) => {
    const sw = new Set(words(sh.title));
    return pw.length > 0 && pw.every((w) => sw.has(w)) && String(sh.openingDate || '9999') >= earliest;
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
