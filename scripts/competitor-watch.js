#!/usr/bin/env node
'use strict';
/**
 * competitor-watch.js (BRO-9009): what did competitors change on their sites?
 *
 *   node scripts/competitor-watch.js --baseline=wayback:20261108 --out=DIR   # test: a past Wayback copy vs today
 *   node scripts/competitor-watch.js --baseline=DIR_OF_PRIOR_RUN --out=DIR   # weekly: last run's snapshots vs today
 *   node scripts/competitor-watch.js --dry-run                              # fetch + diff, no LLM call, no files
 *
 * Every page goes through fetchPage(). Each page is reduced to its product structure
 * (scripts/lib/competitor-watch-core.js), show-name churn is dropped, the rest is
 * diffed, and one LLM call sorts the raw diff into meaningful changes, keeping what
 * was observed apart from what it might mean. Output: report.json, report.md and
 * snapshots/<slug>.json (the next run's baseline) in --out.
 */
const fs = require('fs');
const path = require('path');
require('./lib/gemini-usage-ledger').install();
const { fetchPage } = require('./lib/scraper');
const { parseTimeBudgetMin, createRunBudget } = require('./lib/run-budget');
const { fetchArchiveIndexJson } = require('./lib/archive-cdx'); // typed IA refusals (BRO-8000)
const { extractStructure, buildChurnFilter, diffStructures, looksBroken } = require('./lib/competitor-watch-core');
const { GPT4O } = require('./lib/models');
const { openaiChatBody } = require('./lib/llm-batch');
const { hasHelpFlag } = require('./lib/cli-help');

// Competitor sites localise by visitor country (Show-Score serves a West End menu to UK
// visitors). Pin live fetches to the US so a proxy's exit country is never read as a change.
const LIVE_FETCH_OPTS = { countryCode: 'us', skipVerify: false };

const TARGETS = [
  { slug: 'show-score-home', competitor: 'Show-Score', url: 'https://www.show-score.com/' },
  { slug: 'show-score-broadway', competitor: 'Show-Score', url: 'https://www.show-score.com/broadway-shows' },
  { slug: 'dtli-home', competitor: 'Did They Like It', url: 'https://didtheylikeit.com/' },
  { slug: 'bww-reviews', competitor: 'BroadwayWorld', url: 'https://www.broadwayworld.com/reviews/' },
  { slug: 'playbill-verdict', competitor: 'Playbill', url: 'https://playbill.com/category/the-verdict' },
];

function arg(name, def = null) {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  if (a) return a.slice(name.length + 3);
  return process.argv.includes(`--${name}`) ? true : def;
}

async function waybackUrl(url, ts, get = (u) => fetchArchiveIndexJson(u, { timeoutMs: 30000 }), pauseMs = 3000) {
  let lastErr = null;
  for (let i = 0; i < 3; i++) {
    try {
      const j = await get(`https://archive.org/wayback/available?url=${encodeURIComponent(url)}&timestamp=${ts}`);
      // archive.org reports its own timeouts inside a 200 reply; that is a failed lookup, not "no copy".
      if (j?.error) throw new Error(`archive.org ${j.error.code || 'error'}: ${j.error.message || ''}`.trim());
      lastErr = null; // archive.org answered
      const c = j?.archived_snapshots?.closest;
      if (c?.available) return { url: c.url.replace(/\/web\/(\d+)\//, '/web/$1id_/').replace(/^http:/, 'https:'), timestamp: c.timestamp };
    } catch (e) { lastErr = e; } // network or rate-limit: retry
    await new Promise((r) => setTimeout(r, pauseMs));
  }
  // A lookup that never got an answer is a failure, not "no copy" (a missing import hid here once).
  if (lastErr) throw new Error(`Wayback lookup failed: ${lastErr.message}`);
  return null;
}

async function structureOf(url, opts = {}) {
  const r = await fetchPage(url, { skipVerify: true, ...opts });
  if (r.format && r.format !== 'html') throw new Error(`got ${r.format}, not HTML (${r.source || 'unknown source'})`);
  const s = extractStructure(r.content || '');
  s.fetchedVia = r.source || 'unknown';
  if (looksBroken(s)) throw new Error(`page did not render usable structure (${r.source || 'unknown source'})`);
  return s;
}

function showTitles() {
  try {
    const shows = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'shows.json'), 'utf8'));
    const list = Array.isArray(shows) ? shows : shows.shows || Object.values(shows);
    const titles = list.map((s) => s && s.title).filter(Boolean);
    if (!titles.length) throw new Error('no titles');
    return titles;
  } catch (e) {
    throw new Error(`data/shows.json unreadable (${e.message}): without it daily show churn cannot be filtered`);
  }
}

async function callOpenAI(prompt) {
  // JSON mode: a free-text answer once came back unparseable and the run's findings were lost.
  // global fetch (not https) so gemini-usage-ledger's install() meters the spend.
  const body = JSON.stringify({ ...openaiChatBody({ model: GPT4O, temperature: 0.1, maxTokens: null, messages: [{ role: 'user', content: prompt }] }), response_format: { type: 'json_object' } });
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body, signal: AbortSignal.timeout(180000),
  });
  const d = await res.text();
  if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}: ${d.slice(0, 200)}`);
  const choice = JSON.parse(d).choices?.[0];
  if (choice?.finish_reason === 'length') throw new Error('OpenAI answer cut off at the output limit');
  return choice?.message?.content || '';
}

function prompt(pages) {
  return `You watch competitors of Broadway Scorecard, a site that scores Broadway and West End shows from critic reviews (a 0-100 Critic Score) plus audience ratings.
Below, for each competitor page, is the raw difference between an older copy and today's copy. Only page structure is included (navigation, headings, buttons, short phrases about scores, apps, memberships, pricing); items naming specific shows were already removed, but some daily news churn may remain.

Pick out only MEANINGFUL product changes: a new or removed feature or section, a change in how scores or ratings are shown or named, new apps, memberships, pricing, sign-up or newsletter pushes, new markets (cities, West End), repositioning in title or description. Ignore article headlines, dates, ads, and anything that is plainly day-to-day news. Do not invent changes the data does not show. Treat a change that looks regional (another country's shows, currency or city appearing) as a likely fetch artifact unless the data shows it plainly on the home market page. Never state a motive as fact.

Return JSON only: {"changes":[{"competitor":"","page":"","observed":"what changed, concrete, with before/after wording quoted from the data","inferred":"your reading, labelled as a guess","confidence":"low|medium|high","implication":"what it might mean for Broadway Scorecard, as a question or option"}],"ignored_count":0,"notes":""}

DATA:
${JSON.stringify(pages)}`;
}

function toMarkdown(report) {
  const lines = [`# Competitor watch: ${report.baselineLabel} vs ${report.runAt.slice(0, 10)}`, ''];
  for (const p of report.pages) lines.push(`- ${p.competitor} (${p.url}): ${p.error ? `ERROR ${p.error}` : `${p.rawChanges} raw changes${p.baselineTimestamp ? `, baseline ${p.baselineTimestamp}` : ''}${p.fetchedVia ? `, via ${p.fetchedVia.baseline} / ${p.fetchedVia.live}` : ''}`}`);
  lines.push('', `## Meaningful changes (${report.analysis?.changes?.length || 0})`, '');
  for (const c of report.analysis?.changes || []) {
    lines.push(`### ${c.competitor}: ${c.page}`, `Observed: ${c.observed}`, `Inferred (${c.confidence}): ${c.inferred}`, `For us: ${c.implication}`, '');
  }
  if (report.analysis?.notes) lines.push(`Notes: ${report.analysis.notes}`);
  return lines.join('\n');
}

// A weekly run reads last week's snapshots; a page that fails this week must not lose its baseline for good.
// A carried copy older than CARRY_MAX_DAYS is dropped, so a long outage restarts the baseline instead of
// comparing against a months-old page.
const CARRY_MAX_DAYS = 28;
function carryForwardSnapshot(baseline, slug, now = Date.now()) {
  if (!baseline || String(baseline).startsWith('wayback:')) return null;
  try {
    const s = JSON.parse(fs.readFileSync(path.join(String(baseline), 'snapshots', `${slug}.json`), 'utf8'));
    // No date, or an unreadable one, counts as too old: an undated copy could be any age.
    const at = Date.parse(s.capturedAt);
    if (!Number.isFinite(at) || now - at > CARRY_MAX_DAYS * 864e5) return null;
    return s;
  } catch { return null; }
}

// The prior run's snapshot for a page, or null when that run has none (new page, or it never got one).
function dirBaseline(baseline, slug) {
  const f = path.join(String(baseline), 'snapshots', `${slug}.json`);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
}

async function main() {
  if (hasHelpFlag(process.argv)) {
    console.log('Usage: node scripts/competitor-watch.js [--baseline=wayback:YYYYMMDD|PRIOR_RUN_DIR] [--out=DIR] [--dry-run] [--from-report=FILE]');
    return 0;
  }
  const dry = !!arg('dry-run');
  const baseline = arg('baseline', 'wayback:' + new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10).replace(/-/g, ''));
  const out = arg('out', null);
  if (out === true || baseline === true) { console.error('--out and --baseline need a value'); return 2; }
  const repoRoot = path.resolve(__dirname, '..');
  if (out && (path.resolve(out) === repoRoot || path.resolve(out).startsWith(repoRoot + path.sep))) {
    console.error('--out must be outside the repo (snapshots are not tracked data)');
    return 2;
  }
  const fromReport = arg('from-report', null);
  let pages = [];
  const snapshots = {};
  // --from-report=FILE: redo only the LLM step on a saved report's diffs (no fetching).
  let saved = null;
  if (fromReport) {
    try {
      if (typeof fromReport !== 'string') throw new Error('needs a file path');
      saved = JSON.parse(fs.readFileSync(fromReport, 'utf8'));
      if (!Array.isArray(saved.pages)) throw new Error('no pages array');
    } catch (e) {
      console.error(`--from-report: cannot load ${fromReport}: ${e.message}`);
      return 2;
    }
    pages = saved.pages;
  }
  const isChurn = fromReport ? null : buildChurnFilter(showTitles());
  // Wall-clock budget: the CI step passes --time-budget-min under its timeout, so a slow
  // fetch chain ends the run cleanly (later pages reported as skipped) instead of a SIGKILL.
  const budget = createRunBudget(parseTimeBudgetMin(process.argv.slice(2)));
  for (const t of fromReport ? [] : TARGETS) {
    const page = { ...t };
    if (budget.exceeded()) {
      page.error = 'skipped: out of time this week';
      console.log(`[competitor-watch] ${t.slug}: skipped, time budget used up`);
      pages.push(page);
      continue;
    }
    try {
      // Find the baseline first so a missing one never costs a paid live fetch.
      let before;
      if (String(baseline).startsWith('wayback:')) {
        if (t !== TARGETS[0]) await new Promise((r) => setTimeout(r, 15000)); // space lookups: archive.org answers bursts with no copy
        const w = await waybackUrl(t.url, String(baseline).slice(8));
        if (w) {
          page.baselineTimestamp = w.timestamp;
          await new Promise((r) => setTimeout(r, 15000)); // archive.org rate-limits bursts (429, then resets)
          before = await structureOf(w.url);
        }
      } else {
        before = dirBaseline(baseline, t.slug);
      }
      const after = await structureOf(t.url, LIVE_FETCH_OPTS);
      after.capturedAt = new Date().toISOString();
      if (!before) {
        // No baseline for this page: today's copy starts one, so next week it is compared instead of failing forever.
        snapshots[t.slug] = after;
        page.baselineStarted = true;
        page.rawChanges = 0;
        console.log(`[competitor-watch] ${t.slug}: no baseline, started one from today's page`);
        pages.push(page);
        continue;
      }
      page.fetchedVia = { baseline: before.fetchedVia || 'unknown', live: after.fetchedVia };
      if (before.capturedAt) page.baselineCapturedAt = before.capturedAt; // a carried copy can be weeks old; the email says so
      const d = diffStructures(before, after, isChurn);
      snapshots[t.slug] = after; // only a cleanly compared page becomes the next baseline
      page.rawChanges = d.total;
      page.diff = d.changes;
    } catch (e) {
      page.error = e.message;
      const prior = carryForwardSnapshot(baseline, t.slug);
      if (prior) snapshots[t.slug] = prior; // a failed week keeps last week's copy as next week's baseline
    }
    console.log(`[competitor-watch] ${t.slug}: ${page.error ? 'ERROR ' + page.error : page.rawChanges + ' raw changes'}`);
    pages.push(page);
  }
  const report = { runAt: new Date().toISOString(), baselineLabel: saved ? saved.baselineLabel : String(baseline), pages };
  const capped = (p) => {
    // Keep each page's diff whole but bounded, instead of cutting the combined JSON mid-object.
    const diff = {};
    for (const [sec, v] of Object.entries(p.diff || {})) {
      const added = v.added || [], removed = v.removed || [];
      diff[sec] = { added: added.slice(0, 40), removed: removed.slice(0, 40) };
      const cut = Math.max(0, added.length - 40) + Math.max(0, removed.length - 40);
      if (cut) { diff[sec].omitted = cut; p.truncated = (p.truncated || 0) + cut; }
    }
    return diff;
  };
  const withDiff = pages.filter((p) => p.rawChanges);
  const errored = pages.filter((p) => p.error);
  if (dry) { console.log(`[competitor-watch] dry run: ${withDiff.length} page(s) with changes, no LLM call, nothing written`); return errored.length ? 1 : 0; }
  if (withDiff.length) {
    if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY not set');
    const text = await callOpenAI(prompt(withDiff.map((p) => ({ competitor: p.competitor, page: p.slug, url: p.url, diff: capped(p) }))));
    try {
      report.analysis = JSON.parse(text.replace(/^```(json)?|```$/gm, '').trim());
      if (!Array.isArray(report.analysis.changes)) throw new Error('no changes array');
    } catch {
      report.analysis = { changes: [], failed: true, notes: 'ANALYSIS FAILED, LLM output did not parse: ' + text.slice(0, 300) };
    }
  } else report.analysis = { changes: [], notes: errored.length ? '' : 'No structural changes found.' };
  const cutPages = pages.filter((p) => p.truncated);
  if (cutPages.length) report.analysis.notes = `${cutPages.map((p) => `${p.slug}: ${p.truncated}`).join(', ')} diff item(s) were not shown to the analysis (40 per section cap). ${report.analysis.notes || ''}`.trim();
  if (errored.length) report.analysis.notes = `${errored.length} of ${pages.length} page(s) could not be compared, so this report is incomplete. ${report.analysis.notes || ''}`.trim();
  if (out) {
    fs.mkdirSync(path.join(out, 'snapshots'), { recursive: true });
    for (const [slug, s] of Object.entries(snapshots)) fs.writeFileSync(path.join(out, 'snapshots', `${slug}.json`), JSON.stringify(s, null, 1));
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 1));
    fs.writeFileSync(path.join(out, 'report.md'), toMarkdown(report));
  }
  // In Actions the log is public; the analysis goes only into the report file and the owner's email.
  if (process.env.GITHUB_ACTIONS) console.log(`[competitor-watch] ${report.analysis.changes.length} meaningful change(s), ${errored.length} page error(s)`);
  else console.log(toMarkdown(report));
  return errored.length || report.analysis.failed ? 1 : 0;
}

if (require.main === module) {
  const { exitFlushed } = require('./lib/exit-flushed');
  main().then((c) => exitFlushed(c), (e) => { console.error(e); exitFlushed(1); });
}
module.exports = { TARGETS, LIVE_FETCH_OPTS, toMarkdown, waybackUrl, carryForwardSnapshot };
