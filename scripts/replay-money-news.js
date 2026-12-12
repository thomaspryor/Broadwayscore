#!/usr/bin/env node
/**
 * Replay a past article through the money-news watch (BRO-9171). Prints the topics the prefilter sees, which
 * candidate shows the body names, and what the classifier extracts. Real LLM call, nothing written.
 *   node scripts/replay-money-news.js --url=<article> [--title="<headline>"]
 */
require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs');
const path = require('path');
const { fetchPage, cleanup } = require('./lib/scraper');
const mn = require('./lib/money-news');
const { extractArticleText } = require('./lib/recoupment-classify');
const { pickRecoupmentCandidates, RSS_SCOPE } = require('./lib/recoupment-scan-scope');
const { runMain } = require('./lib/run-main');

const arg = (k) => (process.argv.find(a => a.startsWith(`--${k}=`)) || '').slice(k.length + 3);

async function main() {
  const url = arg('url');
  if (!url) throw new Error('--url required');
  const { MAIN_REPO_ROOT } = require('./lib/repo-root');
  const local = path.join(__dirname, '..', 'data');
  const root = fs.existsSync(path.join(local, 'shows.json')) ? local : path.join(MAIN_REPO_ROOT, 'data');
  const shows = JSON.parse(fs.readFileSync(path.join(root, 'shows.json'), 'utf8'));
  const commercial = JSON.parse(fs.readFileSync(path.join(root, 'commercial.json'), 'utf8'));
  const cands = pickRecoupmentCandidates(shows.shows || shows, commercial.shows || {}, RSS_SCOPE);
  const fetched = await fetchPage(url, { timeout: 30000 });
  const html = typeof fetched === 'string' ? fetched : (fetched?.content || '');
  const title = arg('title') || (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
  console.log('headline:', title.trim().slice(0, 120));
  console.log('topics (headline):', mn.moneyTopicsIn(title).join(', ') || '(none)');
  const text = extractArticleText(html);
  console.log('topics (body):', mn.moneyTopicsIn(text).join(', ') || '(none)');
  const named = mn.showsNamedInText(`${title} ${text}`, cands, { max: 2 });
  console.log('shows named in body:', named.map(s => s.slug).join(', ') || '(none)');
  for (const show of named) {
    const v = await mn.classifyMoneyArticle(show.title, url, html, { show });
    console.log(`\n${show.slug}: match=${v.productionMatch} conf=${v.confidence} articleDate=${v.articleDate}`);
    for (const c of v.claims) console.log(`  ${c.kind} ${c.field}=${c.value}  "${c.evidence}"`);
    const row = mn.buildMoneyPendingRow(v, { url, host: new URL(url).hostname, headline: title, now: new Date().toISOString() });
    console.log('  pending row:', row ? 'yes' : 'no');
  }
}
runMain(main, { teardown: [cleanup] });
