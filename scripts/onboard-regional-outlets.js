#!/usr/bin/env node
/**
 * onboard-regional-outlets.js (BRO-9306): register the local review sites regional SERP discovery keeps skipping.
 *
 * Runs after discover-regional-serp-reviews.js in the same job. Folds that run's "newOutletCandidates" into the ledger
 * (data/audit/regional-outlet-candidates.json), puts each site seen on 2+ US-hub shows to a Claude/OpenAI/Gemini vote
 * over two of its pages (from different shows), registers unanimous "outlet" winners in data/outlet-registry.json at tier 4, then ingests the
 * candidate review URLs already found for them. Rules: scripts/lib/regional-outlet-onboarding.js.
 *
 *   node scripts/onboard-regional-outlets.js [--dry-run] [--max-votes=5] [--max-usd=1]
 *
 * --dry-run folds and lists what it would vote on; no fetch, no vote, no write. Without any LLM key it folds the
 * ledger only (a missing key drops that voter; under 2 voters nothing is decided).
 */
require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const R = require('./lib/regional-outlet-onboarding');

// Labels every ingest-review-from-url.js run this script starts (BRO-6588), as discover-regional-serp-reviews.js does.
process.env.INGEST_CALLER = process.env.INGEST_CALLER || 'onboard-regional-outlets';

const ROOT = path.join(__dirname, '..');
const LEDGER = path.join(ROOT, 'data', 'audit', 'regional-outlet-candidates.json');
const AUDIT = path.join(ROOT, 'data', 'audit', 'regional-serp-discovery.json');
const REGISTRY = path.join(ROOT, 'data', 'outlet-registry.json');
const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : d; };
const dryRun = process.argv.includes('--dry-run');
const MAX_VOTES = Number(arg('max-votes', 5));
const MAX_USD = Number(arg('max-usd', 1));

const readJson = (p, fallback) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; } };

async function pageSample(url, title) {
  const { fetchPage } = require('./lib/scraper');
  let page;
  try { page = await fetchPage(url, { directOnly: true }); } catch { page = await fetchPage(url); }
  const cheerio = require('cheerio');
  const $ = cheerio.load(page.content || '');
  $('script,style,noscript,nav,footer,header').remove();
  const text = $('body').text().replace(/\s+/g, ' ').trim();
  const siteName = $('meta[property="og:site_name"]').attr('content') || '';
  return { url, title: $('title').text().trim() || title, siteName, text };
}

function ingest(showId, url, outletId) {
  try {
    const out = execFileSync(process.execPath, [path.join(__dirname, 'ingest-review-from-url.js'), `--show=${showId}`, `--url=${url}`, `--outlet=${outletId}`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 });
    return /✅ (Created|Updated)/.test(out) ? 'ingested' : 'skipped';
  } catch (e) {
    console.log(`  ✗ ingest failed ${url}: ${String(e.stderr || e.message).split('\n')[0]}`);
    return 'error';
  }
}

async function main() {
  const shows = readJson(path.join(ROOT, 'data', 'shows.json'), { shows: [] }).shows || [];
  const hubs = Object.keys(R.REGION_BY_CITY);
  const cityById = new Map(shows.filter((s) => s.category === 'regional' && hubs.includes(s.city)).map((s) => [s.id, s.city]));
  const now = new Date();
  const ledger = R.foldAudit(readJson(LEDGER, { domains: {} }), readJson(AUDIT, {}), (id) => cityById.get(id) || null, now.toISOString());
  const registry = readJson(REGISTRY, null);
  if (!registry || !registry.outlets) { console.error('::error::outlet-registry.json unreadable'); process.exit(1); }
  const due = R.domainsToVote(ledger, R.registeredDomains(registry), now);
  console.log(`Outlet onboarding: ${Object.keys(ledger.domains).length} candidate site(s) in the ledger, ${due.length} due a vote (max ${MAX_VOTES} this run)`);
  for (const d of due.slice(0, MAX_VOTES)) console.log(`  ${d}: seen on ${Object.keys(ledger.domains[d].shows).length} show(s)`);
  if (dryRun) return;

  const { buildVoters, castVote } = require('./lib/model-vote');
  const { voters, totalUsd } = buildVoters({ maxUsd: MAX_USD });
  let registered = 0;
  if (voters.length < 2) {
    console.log(`::warning::only ${voters.length} model key(s) available; folding the ledger without voting`);
  } else {
    for (const domain of due.slice(0, MAX_VOTES)) {
      const e = ledger.domains[domain];
      // Two pages from two different shows where the ledger has them: one venue page quoting reviews must not pass.
      const picks = [];
      for (const u of e.urls) if (picks.length < 2 && !picks.some((p) => p.showId === u.showId)) picks.push(u);
      const samples = [];
      for (const u of picks) {
        try {
          const s = await pageSample(u.url, u.title);
          if (s.text.length >= 300) samples.push(s);
        } catch (err) { console.log(`  ${domain}: sample fetch failed for one page (${String(err.message).slice(0, 80)})`); }
      }
      if (samples.length < Math.min(2, picks.length)) { console.log(`  ${domain}: could not read ${picks.length} sample page(s); retry next run`); continue; }
      const votes = await castVote(voters, R.buildPrompt(domain, samples), R.parseVerdict);
      const result = R.tally(votes);
      console.log(`  ${domain}: ${result} (${votes.map((v) => `${v.model}=${v.verdict || 'err'}`).join(', ')})`);
      if (result === 'no_quorum') continue;
      e.decision = { result, at: now.toISOString(), votes: votes.map((v) => ({ model: v.model, verdict: v.verdict })) };
      if (result !== 'registered') continue;
      const { id, entry } = R.buildEntry(domain, e, registry, R.siteNameFrom(samples));
      registry.outlets[id] = entry;
      registry.lastUpdated = now.toISOString().replace(/\.\d+Z$/, '.000Z');
      registry.lastChange = `BRO-9306: auto-onboarded ${id} (tier 4) by unanimous model vote`;
      fs.writeFileSync(REGISTRY, JSON.stringify(registry, null, 2) + '\n');
      e.decision.outletId = id;
      registered++;
      console.log(`  registered ${id} "${entry.displayName}" (${entry.region || 'no region'})`);
    }
    console.log(`Vote spend: $${totalUsd().toFixed(3)}`);
  }
  // Ingest the candidate reviews of every registered site, this run's winners and earlier ones whose ingest failed
  // (a URL gets 3 tries across runs; one the ingester skips, e.g. not a review of that show, is done).
  for (const [domain, e] of Object.entries(ledger.domains)) {
    if (!e.decision || e.decision.result !== 'registered' || !registry.outlets[e.decision.outletId]) continue;
    const tally = { ingested: 0, skipped: 0, error: 0 };
    for (const u of e.urls) {
      if (u.ingest === 'ingested' || u.ingest === 'skipped' || (u.ingestTries || 0) >= 3) continue;
      u.ingest = ingest(u.showId, u.url, e.decision.outletId);
      u.ingestTries = (u.ingestTries || 0) + 1;
      tally[u.ingest]++;
    }
    if (tally.ingested + tally.skipped + tally.error) console.log(`  ${domain}: candidate reviews ${tally.ingested} ingested, ${tally.skipped} skipped, ${tally.error} failed`);
  }
  fs.writeFileSync(LEDGER, JSON.stringify({ _meta: { bro: 'BRO-9306', updatedAt: now.toISOString() }, ...ledger }, null, 2) + '\n');
  console.log(`Done. ${registered} site(s) registered.`);
}

main().catch((err) => { console.error(`::error::outlet onboarding failed: ${err.message}`); process.exit(1); });
