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
const { extractStructure, buildChurnFilter, diffStructures } = require('./lib/competitor-watch-core');
const { GPT4O } = require('./lib/models');
const { openaiChatBody } = require('./lib/llm-batch');
const { hasHelpFlag } = require('./lib/cli-help');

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
  return extractStructure(r.content || '');
}

function showTitles() {
  try {
    const shows = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'shows.json'), 'utf8'));
    const list = Array.isArray(shows) ? shows : shows.shows || Object.values(shows);
    return list.map((s) => s.title).filter(Boolean);
  } catch { return []; }
}

function callOpenAI(prompt) {
  const body = JSON.stringify(openaiChatBody({ model: GPT4O, temperature: 0.1, maxTokens: null, messages: [{ role: 'user', content: prompt }] }));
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
    req.on('error', reject);
    req.end(body);
  });
}

function prompt(pages) {
  return `You watch competitors of Broadway Scorecard, a site that scores Broadway and West End shows from critic reviews (a 0-100 Critic Score) plus audience ratings.
Below, for each competitor page, is the raw difference between an older copy and today's copy. Only page structure is included (navigation, headings, buttons, short phrases about scores, apps, memberships, pricing); items naming specific shows were already removed, but some daily news churn may remain.

Pick out only MEANINGFUL product changes: a new or removed feature or section, a change in how scores or ratings are shown or named, new apps, memberships, pricing, sign-up or newsletter pushes, new markets (cities, West End), repositioning in title or description. Ignore article headlines, dates, ads, and anything that is plainly day-to-day news. Do not invent changes the data does not show. Never state a motive as fact.

Return JSON only: {"changes":[{"competitor":"","page":"","observed":"what changed, concrete, with before/after wording quoted from the data","inferred":"your reading, labelled as a guess","confidence":"low|medium|high","implication":"what it might mean for Broadway Scorecard, as a question or option"}],"ignored_count":0,"notes":""}

DATA:
${JSON.stringify(pages, null, 1).slice(0, 60000)}`;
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
    console.log('Usage: node scripts/competitor-watch.js [--baseline=wayback:YYYYMMDD|PRIOR_RUN_DIR] [--out=DIR] [--dry-run]');
    return 0;
  }
  const dry = !!arg('dry-run');
  const baseline = arg('baseline', 'wayback:' + new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10).replace(/-/g, ''));
  const out = arg('out', null);
  const isChurn = buildChurnFilter(showTitles());
  const pages = [];
  const snapshots = {};
  for (const t of TARGETS) {
    const page = { ...t };
    try {
      const after = await structureOf(t.url);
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
  const report = { runAt: new Date().toISOString(), baselineLabel: String(baseline), pages };
  const withDiff = pages.filter((p) => p.rawChanges);
  if (dry) { console.log(`[competitor-watch] dry run: ${withDiff.length} page(s) with changes, no LLM call, nothing written`); return 0; }
  if (withDiff.length) {
    const text = await callOpenAI(prompt(withDiff.map(({ competitor, slug, url, diff }) => ({ competitor, page: slug, url, diff }))));
    try { report.analysis = JSON.parse(text.replace(/^```(json)?|```$/gm, '').trim()); } catch { report.analysis = { changes: [], notes: 'LLM output did not parse: ' + text.slice(0, 300) }; }
  } else report.analysis = { changes: [], notes: 'No structural changes found.' };
  if (out) {
    fs.mkdirSync(path.join(out, 'snapshots'), { recursive: true });
    for (const [slug, s] of Object.entries(snapshots)) fs.writeFileSync(path.join(out, 'snapshots', `${slug}.json`), JSON.stringify(s, null, 1));
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 1));
    fs.writeFileSync(path.join(out, 'report.md'), toMarkdown(report));
  }
  console.log(toMarkdown(report));
  return pages.every((p) => p.error) ? 1 : 0;
}

if (require.main === module) main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(1); });
module.exports = { TARGETS, toMarkdown };
