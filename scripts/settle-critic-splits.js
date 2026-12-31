#!/usr/bin/env node
'use strict';
/**
 * settle-critic-splits.js (BRO-9550, owner rule 2026-12-15: nothing waits for a person). audit-critic-splits.js merges
 * clear byline variants on its own and leaves the rest as 'review' pairs. This asks Claude, OpenAI and Gemini about
 * each 'review' pair (names, outlets and show titles only) and:
 *   - all three models say "same", and no hard guard objects -> alias recorded (auto-critic-aliases.json);
 *     the next rebuild merges the pages
 *   - all three models say "different"/"joint" -> pair added to critic-distinct-people.json (never asked again)
 *   - otherwise retried after 30 days; 3 counted checks with no agreement -> left as two pages, not asked again
 * Rules: scripts/lib/critic-split-settlement.js. State and every merge (for undo): data/audit/critic-split-votes.json.
 * Kill switch: CRITIC_SPLIT_SETTLER_DISABLED=true.
 * Undo a merge: add the pair to critic-distinct-people.json and delete its alias strings. Deleting only the alias brings it
 * back next run (--apply re-adds any alias a recorded merge lost to a push conflict, unless the pair is listed distinct).
 *
 * Usage: node scripts/settle-critic-splits.js [--apply] [--limit=10] [--max-usd=0.5] [--backtest-distinct]
 *   --backtest-distinct  vote (dry run) on the pairs people already confirmed are different, to measure wrong merges
 */
const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help.js');

const ROOT = path.join(__dirname, '..');
const REVIEWS = path.join(ROOT, 'data', 'reviews.json');
const ALIASES = path.join(ROOT, 'data', 'auto-critic-aliases.json');
const DISTINCT = path.join(ROOT, 'data', 'audit', 'critic-distinct-people.json');
const STATE = path.join(ROOT, 'data', 'audit', 'critic-split-votes.json');

const USAGE = `settle-critic-splits.js — settle critic pages that may be one person, by model vote (BRO-9550).
  node scripts/settle-critic-splits.js [--apply] [--limit=N] [--max-usd=X] [--backtest-distinct]
  Without --apply nothing is written. Needs at least two of ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY.`;

const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };

/** Per page slug: outlet counts and the shows reviewed ({showId, title, year, outlet, url}). */
function pageDetails(reviews, criticProfileKey, showTitles) {
  const out = new Map();
  for (const r of reviews) {
    if (r.inheritedFromShowId || !r.criticName) continue;
    const slug = criticProfileKey(r.criticName);
    if (!slug) continue;
    let d = out.get(slug);
    if (!d) { d = { outletCounts: {}, shows: [] }; out.set(slug, d); }
    d.outletCounts[r.outlet] = (d.outletCounts[r.outlet] || 0) + 1;
    const year = String(r.publishDate || '').match(/\b(19|20)\d{2}\b/);
    d.shows.push({ showId: r.showId, title: showTitles.get(r.showId) || r.showId, year: year ? year[0] : null, outlet: r.outlet, url: r.url || null });
  }
  return out;
}

function sharedShows(a, b) {
  const byShow = new Map(); // every page-A review per show, not just the first: a clash can sit on any of them
  for (const s of a.shows) { if (!byShow.has(s.showId)) byShow.set(s.showId, []); byShow.get(s.showId).push(s); }
  const shared = [];
  const seen = new Set();
  let clash = 0;
  for (const s of b.shows) {
    const list = byShow.get(s.showId);
    if (!list) continue;
    if (!seen.has(s.showId)) { seen.add(s.showId); shared.push({ title: s.title, outletA: list[0].outlet, outletB: s.outlet }); }
    if (list.some((o) => o.outlet === s.outlet && o.url && s.url && o.url !== s.url)) clash++;
  }
  return { shared, clash };
}

async function main() {
  const argv = process.argv.slice(2);
  const arg = (n, d) => { const a = argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.split('=').slice(1).join('=') : d; };
  const APPLY = argv.includes('--apply') && !argv.includes('--backtest-distinct');
  const BACKTEST = argv.includes('--backtest-distinct');
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : d; }; // 0 means 0, never the default
  const LIMIT = num(arg('limit', 10), 10);
  const MAX_USD = num(arg('max-usd', 0.5), 0.5);
  if (process.env.CRITIC_SPLIT_SETTLER_DISABLED === 'true') { console.log('CRITIC_SPLIT_SETTLER_DISABLED=true: nothing to do'); return; }
  const reviewsDoc = readJson(REVIEWS, null);
  if (!reviewsDoc || !Array.isArray(reviewsDoc.reviews)) { console.log('data/reviews.json missing; nothing to settle (core data not attached).'); return; }

  const S = require('./lib/critic-split-settlement');
  const { buildPages, findSplitPairs, loadDistinct, recordMergeAliases, rawJointParts, isPersonShaped } = require('./audit-critic-splits');
  const { criticProfileKey } = require('./lib/url-slug');
  const shows = readJson(path.join(ROOT, 'data', 'shows.json'), { shows: [] });
  const showTitles = new Map(((shows && shows.shows) || shows || []).map((s) => [s.id, s.title]));

  const distinct = loadDistinct();
  const pages = buildPages(reviewsDoc.reviews);
  const all = findSplitPairs(pages, { distinct: BACKTEST ? new Set() : distinct });
  let state = { pairs: {}, merges: [] };
  if (fs.existsSync(STATE)) {
    try { state = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (e) {
      // Never start over silently: the file holds the merge ledger (undo, lost-alias repair) and paid-for attempts.
      console.error(`::error::${path.relative(ROOT, STATE)} is unreadable (${e.message}); fix or restore it from git. Nothing settled.`);
      process.exitCode = 1; return;
    }
  }
  state.pairs = state.pairs || {}; state.merges = state.merges || [];
  const now = Date.now();
  const at = new Date().toISOString();
  const writeAtomic = (file, text) => { const tmp = `${file}.tmp-${process.pid}`; fs.writeFileSync(tmp, text); fs.renameSync(tmp, file); };
  const writeAlias = (pair) => {
    // Re-read each time: detect-critic-typos.js writes it too. An unreadable existing file throws (the run stops)
    // instead of being replaced by a table holding only this merge.
    const doc = fs.existsSync(ALIASES) ? JSON.parse(fs.readFileSync(ALIASES, 'utf8')) : { aliases: {} };
    if (!doc.aliases || typeof doc.aliases !== 'object') doc.aliases = {};
    // All or nothing: stage on a copy and keep it only if the main (spaced) form landed, so a refused merge can never
    // leave exact-spelling aliases behind that merge the pages with no record of it.
    const staged = JSON.parse(JSON.stringify(doc.aliases));
    const added = recordMergeAliases(staged, [{ ...pair, verdict: 'merge' }]);
    if (!S.aliasLanded(staged, pair)) return false;
    if (added) { doc.aliases = staged; doc._lastUpdated = at; writeAtomic(ALIASES, JSON.stringify(doc, null, 2) + '\n'); }
    return true;
  };
  if (APPLY) {
    // A merge whose alias was lost (a push conflict the remote won) is written again, never silently dropped. Runs
    // before the early returns below: on most days nothing is due, and it needs no model keys.
    for (const p of S.lostMerges(state.merges, readJson(ALIASES, { aliases: {} }).aliases, distinct, (slug) => pages.get(slug)?.name)) {
      console.log(writeAlias(p) ? `Re-added lost alias ${p.variant.slug} -> ${p.canonical.slug}` : `::warning::could not re-add lost alias ${p.variant.slug} -> ${p.canonical.slug}`);
    }
  }
  const due = BACKTEST
    ? all.filter((p) => distinct.has(p.key))
    : all.filter((p) => p.verdict === 'review' && S.isDue(state.pairs[p.key], now))
      .sort((a, b) => String((state.pairs[a.key] || {}).triedAt || '').localeCompare(String((state.pairs[b.key] || {}).triedAt || '')))
      .slice(0, LIMIT); // least recently tried first: a pair that keeps waiting cannot starve the rest
  console.log(`Critic page pairs due for a model vote: ${due.length}${BACKTEST ? ' (backtest: pairs people confirmed distinct)' : APPLY ? '' : ' (dry run)'}`);
  // Heartbeat for the live gate (BRO-9034): stamped only when this run could have voted on everything due.
  const stampRun = () => { if (APPLY && !BACKTEST) { state.lastRunAt = at; writeAtomic(STATE, JSON.stringify(state, null, 2) + '\n'); } };
  if (!due.length) { stampRun(); return; }

  const { buildVoters, castVote } = require('./lib/model-vote');
  // (a merge needs all three models: see critic-split-settlement.js decide())
  const { voters, totalUsd } = buildVoters({ maxUsd: MAX_USD });
  if (voters.length < 2) { console.log(`::warning::only ${voters.length} model key(s) set; a critic pair needs 2+ models. Nothing settled.`); return; }

  const details = pageDetails(reviewsDoc.reviews, criticProfileKey, showTitles);
  // Outlet names the alias-file test forbids as keys (buildOutletSlugs: registry ids and names), plus outlets on review pages.
  const { buildOutletSlugs } = require('./lib/critic-alias-picker');
  const { loadOutletRegistry } = require('./lib/review-normalization');
  const outletSlugs = new Set(buildOutletSlugs(loadOutletRegistry()));
  for (const p of pages.values()) for (const o of p.outlets) outletSlugs.add(criticProfileKey(o));
  // A list of people, the same test audit-critic-splits.js uses: "Sara Holdren, Jesse David Fox" is, "Leslie Katz, Bay
  // City News" (a name plus an outlet) is not.
  const isJointName = (n) => { const r = rawJointParts(n); return r.length >= 2 && r.every((x) => isPersonShaped(x) && !outletSlugs.has(criticProfileKey(x))); };
  const tally = { merge: 0, distinct: 0, retry: 0, blocked: 0 };
  const saveState = () => writeAtomic(STATE, JSON.stringify(state, null, 2) + '\n'); // a timeout kill never truncates it
  for (const pair of due) {
    if (totalUsd() >= MAX_USD) { console.log(`Spend cap $${MAX_USD} reached; the rest wait for the next run.`); break; }
    const dA = details.get(pair.canonical.slug) || { outletCounts: {}, shows: [] };
    const dB = details.get(pair.variant.slug) || { outletCounts: {}, shows: [] };
    const { shared, clash } = sharedShows(dA, dB);
    const prompt = S.buildPrompt({ canonical: { ...pair.canonical, outletCounts: dA.outletCounts }, variant: { ...pair.variant, outletCounts: dB.outletCounts } },
      { showsA: dA.shows, showsB: dB.shows, shared });
    const votes = await castVote(voters, prompt, S.parseReply);
    const d = S.decide(votes);
    let block = d.action === 'merge' ? S.mergeBlock(pair, { outletSlugs, isJointName, sameOutletShowClash: clash }) : null;
    if (APPLY && d.action === 'merge' && !block) {
      // Ledger first: a timeout kill after this save but before the alias lands is repaired by the next
      // run's lostMerges pass, so an alias never exists without its recorded, undoable merge.
      state.merges.push({ at, variant: pair.variant.slug, canonical: pair.canonical.slug, canonicalName: pair.canonical.name, spellings: pair.variant.spellings });
      saveState();
      if (!writeAlias(pair)) {
        state.merges.pop();
        block = 'the alias writer refused it (string owned by another critic, or the variant is itself a critic key)';
      }
    }
    const shown = votes.map((v) => `${v.model}:${v.verdict || 'none'}`).join(' ');
    console.log(`— ${pair.variant.slug} (${pair.variant.count}) ~ ${pair.canonical.slug} (${pair.canonical.count}): ${shown} => ${block ? `blocked (${block})` : d.action}`);
    tally[block ? 'blocked' : d.action]++;
    if (!APPLY) continue;
    state.pairs[pair.key] = S.nextState(state.pairs[pair.key], d, { at, block });
    if (d.action === 'distinct') {
      const text = fs.readFileSync(DISTINCT, 'utf8');
      const next = S.addDistinctPairs(text, [pair.key], { noteKey: `model-vote-${at.slice(0, 10)}`, note: 'Settled as different people (or a joint credit) by a unanimous model vote (Claude, OpenAI, Gemini; every answering model agreed), settle-critic-splits.js (BRO-9550):' });
      if (next !== text) writeAtomic(DISTINCT, next);
    }
    saveState(); // per pair: a timeout keeps every vote already paid for
  }
  stampRun();
  console.log(`Result: ${tally.merge} merge, ${tally.distinct} distinct, ${tally.retry} retry, ${tally.blocked} blocked. Model spend: $${totalUsd().toFixed(3)}${tally.merge && APPLY ? ' (merged pages join at the next rebuild)' : ''}`);
}

if (require.main === module) {
  if (hasHelpFlag(process.argv)) { console.log(USAGE); process.exit(0); }
  main().catch((e) => { console.error(e); process.exit(1); });
}
module.exports = { main, pageDetails, sharedShows };
