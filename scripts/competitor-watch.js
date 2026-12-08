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
const https = require('https');
require('./lib/gemini-usage-ledger').install();
const { fetchPage } = require('./lib/scraper');
const { extractStructure, buildChurnFilter, diffStructures, looksBroken } = require('./lib/competitor-watch-core');
const { GPT4O } = require('./lib/models');
const { openaiChatBody } = require('./lib/llm-batch');
const { hasHelpFlag } = require('./lib/cli-help');

// Competitor sites localise by visitor country (Show-Score serves a West End menu to UK
// visitors). Pin live fetches to the US so a proxy's exit country is never read as a change.
const LIVE_FETCH_OPTS = { countryCode: 'us' };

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

function getJson(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { timeout: 30000 }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    }).on('error', reject).on('timeout', function () { this.destroy(new Error('timeout')); });
  });
}

async function waybackUrl(url, ts) {
  for (let i = 0; i < 3; i++) {
    try {
      const j = await getJson(`https://archive.org/wayback/available?url=${encodeURIComponent(url)}&timestamp=${ts}`);
      const c = j?.archived_snapshots?.closest;
      if (c?.available) return { url: c.url.replace(/\/web\/(\d+)\//, '/web/$1id_/').replace(/^http:/, 'https:'), timestamp: c.timestamp };
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 3000));
  }
  return null;
}

async function structureOf(url, opts = {}) {
  const r = await fetchPage(url, { skipVerify: true, ...opts });
  const s = extractStructure(r.content || '');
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

function callOpenAI(prompt) {
  // JSON mode: a free-text answer once came back unparseable and the run's findings were lost.
  const body = JSON.stringify({ ...openaiChatBody({ model: GPT4O, temperature: 0.1, maxTokens: null, messages: [{ role: 'user', content: prompt }] }), response_format: { type: 'json_object' } });
  return new Promise((resolve, reject) => {
    const req = https.request('https://api.openai.com/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`OpenAI HTTP ${res.statusCode}: ${d.slice(0, 200)}`));
        try { resolve(JSON.parse(d).choices?.[0]?.message?.content || ''); } catch (e) { reject(e); }
      });
    });
    req.setTimeout(180000, () => req.destroy(new Error('OpenAI timeout after 180s')));
    req.on('error', reject);
    req.end(body);
  });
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
  for (const p of report.pages) lines.push(`- ${p.competitor} (${p.url}): ${p.error ? `ERROR ${p.error}` : `${p.rawChanges} raw changes${p.baselineTimestamp ? `, baseline ${p.baselineTimestamp}` : ''}`}`);
  lines.push('', `## Meaningful changes (${report.analysis?.changes?.length || 0})`, '');
  for (const c of report.analysis?.changes || []) {
    lines.push(`### ${c.competitor}: ${c.page}`, `Observed: ${c.observed}`, `Inferred (${c.confidence}): ${c.inferred}`, `For us: ${c.implication}`, '');
  }
  if (report.analysis?.notes) lines.push(`Notes: ${report.analysis.notes}`);
  return lines.join('\n');
}

async function main() {
  if (hasHelpFlag(process.argv)) {
    console.log('Usage: node scripts/competitor-watch.js [--baseline=wayback:YYYYMMDD|PRIOR_RUN_DIR] [--out=DIR] [--dry-run] [--from-report=FILE]');
    return 0;
  }
  const dry = !!arg('dry-run');
  const baseline = arg('baseline', 'wayback:' + new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10).replace(/-/g, ''));
  const out = arg('out', null);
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
  for (const t of fromReport ? [] : TARGETS) {
    const page = { ...t };
    try {
      const after = await structureOf(t.url, LIVE_FETCH_OPTS);
      snapshots[t.slug] = after;
      let before;
      if (String(baseline).startsWith('wayback:')) {
        const w = await waybackUrl(t.url, String(baseline).slice(8));
        if (!w) throw new Error('no Wayback copy');
        page.baselineTimestamp = w.timestamp;
        await new Promise((r) => setTimeout(r, 15000)); // archive.org rate-limits bursts (429, then resets)
        before = await structureOf(w.url);
      } else {
        before = JSON.parse(fs.readFileSync(path.join(baseline, 'snapshots', `${t.slug}.json`), 'utf8'));
      }
      const d = diffStructures(before, after, isChurn);
      page.rawChanges = d.total;
      page.diff = d.changes;
    } catch (e) {
      page.error = e.message;
    }
    console.log(`[competitor-watch] ${t.slug}: ${page.error ? 'ERROR ' + page.error : page.rawChanges + ' raw changes'}`);
    pages.push(page);
  }
  const report = { runAt: new Date().toISOString(), baselineLabel: saved ? saved.baselineLabel : String(baseline), pages };
  const capped = (p) => {
    // Keep each page's diff whole but bounded, instead of cutting the combined JSON mid-object.
    const diff = {};
    for (const [sec, v] of Object.entries(p.diff || {})) diff[sec] = { added: v.added.slice(0, 40), removed: v.removed.slice(0, 40) };
    return diff;
  };
  const withDiff = pages.filter((p) => p.rawChanges);
  const errored = pages.filter((p) => p.error);
  if (dry) { console.log(`[competitor-watch] dry run: ${withDiff.length} page(s) with changes, no LLM call, nothing written`); return 0; }
  if (withDiff.length) {
    if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY not set');
    const text = await callOpenAI(prompt(withDiff.map((p) => ({ competitor: p.competitor, page: p.slug, url: p.url, diff: capped(p) }))));
    try { report.analysis = JSON.parse(text.replace(/^```(json)?|```$/gm, '').trim()); } catch {
      report.analysis = { changes: [], failed: true, notes: 'ANALYSIS FAILED, LLM output did not parse: ' + text.slice(0, 300) };
    }
  } else report.analysis = { changes: [], notes: errored.length ? '' : 'No structural changes found.' };
  if (errored.length) report.analysis.notes = `${errored.length} of ${pages.length} page(s) could not be compared, so this report is incomplete. ${report.analysis.notes || ''}`.trim();
  if (out) {
    fs.mkdirSync(path.join(out, 'snapshots'), { recursive: true });
    for (const [slug, s] of Object.entries(snapshots)) fs.writeFileSync(path.join(out, 'snapshots', `${slug}.json`), JSON.stringify(s, null, 1));
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 1));
    fs.writeFileSync(path.join(out, 'report.md'), toMarkdown(report));
  }
  console.log(toMarkdown(report));
  return errored.length || report.analysis.failed ? 1 : 0;
}

if (require.main === module) main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(1); });
module.exports = { TARGETS, LIVE_FETCH_OPTS, toMarkdown };
