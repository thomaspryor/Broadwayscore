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
const { parseTimeBudgetMin, createRunBudget } = require('./lib/run-budget');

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
  // Direct fetch only: the vote's $ cap covers model spend, so no paid proxy is spent on samples. A page that will not
  // load directly leaves the site undecided and is retried next run.
  const page = await fetchPage(url, { directOnly: true });
  const cheerio = require('cheerio');
  const $ = cheerio.load(page.content || '');
  $('script,style,noscript,nav,footer,header').remove();
  const text = $('body').text().replace(/\s+/g, ' ').trim();
  const siteName = $('meta[property="og:site_name"]').attr('content') || '';
  return { url, title: $('title').text().trim() || title, siteName, text };
}

// 'ingested' and 'skipped' (the ingester looked and declined, e.g. not that show) are final; a retry stub, a timeout
// or a crash is 'error' and gets up to 3 tries across runs.
function ingest(showId, url, outletId) {
  const outcome = require('./lib/ingest-outcome');
  const file = outcome.newOutcomeFile();
  try {
    const out = execFileSync(process.execPath, [path.join(__dirname, 'ingest-review-from-url.js'), `--show=${showId}`, `--url=${url}`, `--outlet=${outletId}`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, env: { ...process.env, INGEST_OUTCOME_FILE: file } });
    const reported = outcome.readIngestOutcome(file);
    if (reported && reported.outcome === 'retry-stub') return 'error';
    if (/✅ (Created|Updated)/.test(out)) return 'ingested';
    return reported && reported.outcome === 'skipped' ? 'skipped' : 'error';
  } catch (e) {
    console.log(`  ✗ ingest failed ${url}: ${String(e.stderr || e.message).split('\n')[0]}`);
    return 'error';
  } finally { outcome.removeOutcomeFile(file); }
}

async function main() {
  // Wall-clock budget (--time-budget-min=N): stop cleanly before the job's timeout; leftovers wait for next week.
  const budget = createRunBudget(parseTimeBudgetMin(process.argv.slice(2)));
  const shows = readJson(path.join(ROOT, 'data', 'shows.json'), { shows: [] }).shows || [];
  const hubs = Object.keys(R.REGION_BY_CITY);
  const cityById = new Map(shows.filter((s) => s.category === 'regional' && hubs.includes(s.city)).map((s) => [s.id, s.city]));
  const now = new Date();
  const ledger = R.foldAudit(readJson(LEDGER, { domains: {} }), readJson(AUDIT, {}), (id) => cityById.get(id) || null, now.toISOString());
  const prevMeta = readJson(LEDGER, {})._meta || {};
  const saveLedger = () => fs.writeFileSync(LEDGER, JSON.stringify({ _meta: { ...prevMeta, bro: 'BRO-9306', updatedAt: now.toISOString() }, ...ledger }, null, 2) + '\n');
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
      if (budget.exceeded()) { console.log(`::warning::run budget used up after ${budget.elapsedMin()} min; remaining votes wait for the next run`); break; }
      const e = ledger.domains[domain];
      // Two readable pages from two different shows: one venue page quoting reviews must not pass. Walks the site's
      // URLs until two shows have a readable page; a site with none is set aside for 30 days.
      const samples = [];
      for (const u of e.urls) {
        if (samples.length >= 2) break;
        if (samples.some((x) => x.showId === u.showId)) continue;
        try {
          const s = await pageSample(u.url, u.title);
          if (s.text.length >= 300) samples.push({ ...s, showId: u.showId });
        } catch (err) { console.log(`  ${domain}: sample fetch failed for one page (${String(err.message).slice(0, 80)})`); }
      }
      if (samples.length < 2) {
        e.decision = { result: 'unreadable', at: now.toISOString() };
        console.log(`  ${domain}: could not read pages from two shows; rechecked in 30 days`);
        saveLedger();
        continue;
      }
      const names = [];
      const parse = (text) => { names.push(R.parseName(text)); return R.parseVerdict(text); };
      const votes = await castVote(voters, R.buildPrompt(domain, samples), parse);
      const result = R.tally(votes);
      console.log(`  ${domain}: ${result} (${votes.map((v) => `${v.model}=${v.verdict || 'err'}`).join(', ')})`);
      if (result === 'no_quorum') continue;
      e.decision = { result, at: now.toISOString(), votes: votes.map((v) => ({ model: v.model, verdict: v.verdict })) };
      if (result !== 'registered') { saveLedger(); continue; }
      const { id, entry } = R.buildEntry(domain, e, registry, R.siteNameFrom(samples) || R.majorityName(names));
      const put = R.registerEntry(registry, id, entry, now.toISOString());
      if (!put.ok) {
        e.decision.result = 'refused';
        e.decision.reason = put.reason;
        console.log(`  ${domain}: won the vote but not registered (${put.reason}); rechecked in 90 days`);
        saveLedger();
        continue;
      }
      fs.writeFileSync(REGISTRY, JSON.stringify(registry, null, 2) + '\n');
      e.decision.outletId = id;
      registered++;
      // Ledger right after the registry, so a run that dies later still knows this site's reviews are owed.
      saveLedger();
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
      if (budget.exceeded()) break;
      if (u.ingest === 'ingested' || u.ingest === 'skipped' || (u.ingestTries || 0) >= 3) continue;
      u.ingest = ingest(u.showId, u.url, e.decision.outletId);
      u.ingestTries = (u.ingestTries || 0) + 1;
      tally[u.ingest]++;
    }
    if (tally.ingested + tally.skipped + tally.error) {
      console.log(`  ${domain}: candidate reviews ${tally.ingested} ingested, ${tally.skipped} skipped, ${tally.error} failed`);
      saveLedger();
    }
  }
  saveLedger();
  console.log(`Done. ${registered} site(s) registered.`);
}

main().catch((err) => { console.error(`::error::outlet onboarding failed: ${err.message}`); process.exit(1); });
