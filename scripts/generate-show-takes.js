#!/usr/bin/env node
/**
 * Show Takes generator (BRO-9266): "What critics loved / Common gripes / Where
 * critics split" for the Critic Scorecard card, and "What audiences loved /
 * Common gripes" for the Audience Scorecard card.
 *
 * Owner scope (2026-12-13): open shows only, to see if readers use them.
 * A list is regenerated only when its input moved (critic: 3+ reviews added or
 * removed, or any change after 14 days; audience: written reviews grew 15%+, or 28+ days old with
 * new ones), so a weekly run costs little after the first pass.
 *
 * Reads review texts (broadway-review-texts checkout) and audience text
 * (core-data checkout audience-text/). Writes show-takes.json to the core-data
 * checkout in CI (push-core-data commits it; checkout-core-data copies it into
 * data/ for the build), or data/show-takes.json locally.
 *
 * Usage: node scripts/generate-show-takes.js [--shows=a,b] [--max=80] [--budget-min=16] [--force] [--dry-run]
 */
'use strict';
require('./lib/llm-usage-install'); // LLM spend meter: keep it first (BRO-5043)
const fs = require('fs');
const path = require('path');
const T = require('./lib/show-takes');
const store = require('./lib/audience-text-store');
const { SHOW_TAKES_MODEL } = require('./lib/models');
const { hasHelpFlag } = require('./lib/cli-help');

const ROOT = path.join(__dirname, '..');
const CI_CHECKOUT = '/tmp/core-data-checkout';
const REVIEW_TEXTS = [path.join(ROOT, 'data', 'review-texts'), '/tmp/review-texts-checkout', path.join(ROOT, '..', 'broadway-review-texts')]
  .find(d => fs.existsSync(d));
const OUT = fs.existsSync(path.join(CI_CHECKOUT, '.git')) ? path.join(CI_CHECKOUT, 'show-takes.json') : path.join(ROOT, 'data', 'show-takes.json');
const CRITIC_MIN_REVIEWS = 8;
const AUDIENCE_MIN_REVIEWS = 40;
const AUDIENCE_GROWTH = 0.15;
const AUDIENCE_MAX_AGE_DAYS = 28;

function parseArgs(argv) {
  const o = { shows: null, max: 80, force: false, dryRun: false, budgetMin: 16 };
  for (const a of argv) {
    // Naming shows means "redo these now": a hand dispatch for one show should not be skipped as not due.
    if (a.startsWith('--shows=')) { o.shows = a.slice(8).split(',').filter(Boolean); o.force = true; }
    else if (a.startsWith('--max=')) o.max = parseInt(a.slice(6), 10);
    else if (a === '--force') o.force = true;
    else if (a.startsWith('--budget-min=')) o.budgetMin = Number(a.slice(13)) || o.budgetMin;
    else if (a === '--dry-run') o.dryRun = true;
  }
  return o;
}

function readJson(p, fallback) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; } }

function outletName(r, registry) {
  return r.outlet || (registry[r.outletId] && registry[r.outletId].displayName) || String(r.outletId || 'Unknown');
}

function criticItems(showId, registry) {
  if (!REVIEW_TEXTS) return [];
  const dir = path.join(REVIEW_TEXTS, showId);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort()
    .map(f => ({ f, r: readJson(path.join(dir, f), null) }))
    .filter(({ r }) => r && r.fullText && !r.wrongProduction && !r.wrongShow && !r.isRoundupArticle)
    .map(({ f, r }) => {
      const outlet = outletName(r, registry);
      return { key: f, outlet, head: `(${outlet})`, text: String(r.fullText).replace(/\s+/g, ' ').slice(0, 1500) };
    })
    // One review per outlet, so a duplicate file can't count twice toward a point.
    .filter((x, i, all) => all.findIndex(y => y.outlet === x.outlet) === i);
}

function audienceItems(showId, dir) {
  const by = {};
  for (const s of T.AUDIENCE_SOURCES) by[s] = ((store.readShowText(dir, s, showId) || {}).reviews) || [];
  const total = Object.values(by).reduce((n, l) => n + l.filter(r => r && r.text).length, 0);
  const items = T.pickAudienceReviews(by).map(r => ({ source: r.source, head: r.rating != null ? `(${r.rating})` : '', text: r.text.replace(/\s+/g, ' ').slice(0, 400) }));
  return { items, total };
}

const showNames = show => [...(show.cast || []), ...(show.creativeTeam || [])].map(p => p && p.name).filter(Boolean);

const usage = { calls: 0, inTok: 0, outTok: 0 };

async function callModel(model, prompt, effort = 'low') {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('OPENAI_API_KEY not set');
  usage.calls++;
  const r = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, input: prompt, text: { format: { type: 'json_object' } }, reasoning: { effort } }),
    signal: AbortSignal.timeout(180000),
  });
  const j = await r.json();
  if (j.error) throw new Error(`openai: ${JSON.stringify(j.error).slice(0, 300)}`);
  usage.inTok += (j.usage && j.usage.input_tokens) || 0;
  usage.outTok += (j.usage && j.usage.output_tokens) || 0;
  return JSON.parse(j.output.filter(o => o.type === 'message').flatMap(o => o.content).map(c => c.text).join(''));
}

async function generate(kind, { title, good, items, names = [] }) {
  const min = T.minSupport(kind, items.length);
  const prompt = T.buildPrompt({ kind, title, good, items, min });
  let answer;
  try { answer = await callModel(SHOW_TAKES_MODEL, prompt); } catch (e) {
    console.warn(`  retrying once: ${e.message.slice(0, 160)}`);
    answer = await callModel(SHOW_TAKES_MODEL, prompt);
  }
  let res = T.applyRules(answer, { kind, good, items, min, cap: false });
  if (res.loved.length + res.gripes.length + res.split.length) {
    try { res = T.applyCleanup(res, await callModel(SHOW_TAKES_MODEL, T.buildCleanupPrompt({ title, res, items }), 'medium'), items); } catch (e) {
      console.warn(`  cleanup skipped: ${e.message.slice(0, 160)}`); // the rule-checked lines still stand
    }
  }
  const fix = p => T.restoreNameAccents(p, names);
  res = { ...res, loved: res.loved.map(r => ({ ...r, phrase: fix(r.phrase) })), gripes: res.gripes.map(r => ({ ...r, phrase: fix(r.phrase) })),
    split: res.split.map(t => ({ ...t, topic: fix(t.topic) })) };
  return { ...T.capLists(res, good), min };
}

async function main() {
  if (hasHelpFlag(process.argv.slice(2))) {
    console.log('Usage: node scripts/generate-show-takes.js [--shows=a,b] [--max=80] [--budget-min=16] [--force] [--dry-run]\nMakes loved / gripes / split lists for open shows (BRO-9266). Writes show-takes.json.');
    return;
  }
  const opts = parseArgs(process.argv.slice(2));
  const shows = readJson(path.join(ROOT, 'data', 'shows.json'), { shows: [] }).shows;
  const consensus = (readJson(path.join(ROOT, 'data', 'critic-consensus.json'), {}).shows) || {};
  const buzz = (readJson(path.join(ROOT, 'data', 'audience-buzz.json'), {}).shows) || {};
  const regRaw = readJson(path.join(ROOT, 'data', 'outlet-registry.json'), {});
  const registry = regRaw.outlets || regRaw;
  const textDir = store.resolveTextDir();
  const out = readJson(OUT, null) || readJson(path.join(ROOT, 'data', 'show-takes.json'), null) || { _meta: {}, shows: {} };
  const now = new Date();

  const targets = shows.filter(s => s.status === 'open' && (!opts.shows || opts.shows.includes(s.id)));
  // Open shows only: drop lists for shows that closed so the page never shows a stale list.
  if (!opts.shows) for (const id of Object.keys(out.shows)) if (!targets.find(s => s.id === id)) delete out.shows[id];

  let made = 0, failed = 0, lastSave = 0;
  const startedAt = Date.now();
  for (const show of targets) {
    if (made >= opts.max) { console.log(`Reached --max=${opts.max}; the rest wait for the next run.`); break; }
    // The CI step is killed at 20 min (timeout 1200), which loses lists since the last
    // checkpoint and marks the job failed (Dec 15: the clarity pass made lists slower).
    // Stop starting new shows once the budget is spent and save cleanly instead.
    if ((Date.now() - startedAt) / 60000 >= opts.budgetMin) { console.log(`Time budget of ${opts.budgetMin} min spent; the rest wait for the next run.`); break; }
    const entry = out.shows[show.id] || {};

    const crit = criticItems(show.id, registry);
    const critKey = crit.map(i => i.key).join('|');
    if (crit.length >= CRITIC_MIN_REVIEWS && (opts.force || T.isDue('critic', entry.critic, { count: crit.length, key: critKey }, now))) {
      const meanScore = consensus[show.id] && consensus[show.id].meanScore;
      const good = (meanScore != null ? meanScore : 0) >= 70;
      console.log(`critic   ${show.id}: ${crit.length} reviews`);
      if (!opts.dryRun) {
        try {
          const res = await generate('critic', { title: show.title, good, items: crit, names: showNames(show) });
          const outlets = a => a.map(i => crit[i].outlet);
          entry.critic = {
            loved: res.loved.map(x => ({ phrase: x.phrase, outlets: outlets(x.who) })),
            gripes: res.gripes.map(x => ({ phrase: x.phrase, outlets: outlets(x.who) })),
            split: res.split.map(t => ({ topic: t.topic, praised: outlets(t.praised), panned: outlets(t.panned) })),
            reviewCount: crit.length, minSupport: res.min, good, model: SHOW_TAKES_MODEL, rulesVersion: T.RULES_VERSION, generatedAt: now.toISOString(), inputKey: critKey,
          };
          made++;
          if (res.dropped.length) console.log(`  dropped: ${res.dropped.map(d => `${d.phrase} (${d.why})`).join('; ')}`);
        } catch (e) { failed++; console.error(`  FAILED critic ${show.id}: ${e.message.slice(0, 200)}`); }
      }
    }

    const { items: aud, total: audTotal } = textDir ? audienceItems(show.id, textDir) : { items: [], total: 0 };
    const b = buzz[show.id];
    if (aud.length >= AUDIENCE_MIN_REVIEWS && b && b.combinedScore != null && (opts.force || T.isDue('audience', entry.audience, { count: audTotal }, now))) {
      const good = b.combinedScore >= 70;
      console.log(`audience ${show.id}: ${aud.length} reviews`);
      if (!opts.dryRun) {
        try {
          const res = await generate('audience', { title: show.title, good, items: aud, names: showNames(show) });
          entry.audience = {
            loved: res.loved.map(x => ({ phrase: x.phrase, count: x.support })),
            gripes: res.gripes.map(x => ({ phrase: x.phrase, count: x.support })),
            reviewCount: aud.length, totalReviews: audTotal, minSupport: res.min, good, model: SHOW_TAKES_MODEL, rulesVersion: T.RULES_VERSION, generatedAt: now.toISOString(),
          };
          made++;
        } catch (e) { failed++; console.error(`  FAILED audience ${show.id}: ${e.message.slice(0, 200)}`); }
      }
    }

    if (entry.critic || entry.audience) out.shows[show.id] = entry;
    if (!opts.dryRun && made >= lastSave + 10) { lastSave = made; fs.writeFileSync(OUT, JSON.stringify(out, null, 1) + '\n'); } // checkpoint
  }
  out._meta = { description: 'Loved / gripes / split lists per open show (BRO-9266). Written by scripts/generate-show-takes.js.', lastGenerated: now.toISOString(), model: SHOW_TAKES_MODEL };
  if (!opts.dryRun) fs.writeFileSync(OUT, JSON.stringify(out, null, 1) + '\n');
  console.log(`Usage: ${usage.calls} calls, ${usage.inTok} input / ${usage.outTok} output tokens (${SHOW_TAKES_MODEL}).`);
  console.log(`Done: ${made} lists made, ${failed} failed (lists whose reviews haven't moved are kept as they are). Wrote ${opts.dryRun ? '(dry run, nothing)' : OUT}`);
  if (failed && !made) process.exit(1);
}

if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
module.exports = { criticItems, audienceItems };
