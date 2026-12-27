#!/usr/bin/env node
'use strict';
/**
 * BRO-9885: old vs new Claude model on the two copy pins (SOCIAL_WRITER, REDDIT_SONNET).
 * Three shows, one draft per model per pin, same prompts and checks the real writers use.
 * Prints only: posts nothing, emails nothing, writes no file.
 * Run: node scripts/cloud-run-script.js scripts/evals/social-reddit-model-check.js [show-id,show-id,show-id]
 */
const fs = require('fs');
const path = require('path');
require('../lib/llm-usage-install');
const { NEWSLETTER_WRITER, REDDIT_SONNET, DISPATCH_OPUS, DISPATCH_SONNET } = require('../lib/models.js');
const { finalResponseText, firstJsonObject } = require('../lib/anthropic-response-text.js');
const { loadContext } = require('../social-autopost/run');
const { buildFactPool, factSheet } = require('../social-autopost/facts');
const ai = require('../social-autopost/ai-captions');
const reddit = require('../lib/reddit-opening-post');

async function claude(model, user, { system, maxTokens = 6000, timeoutMs = 120000 } = {}) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: maxTokens, ...(system ? { system } : {}), messages: [{ role: 'user', content: user }] }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`${model} HTTP ${res.status}`);
  const j = await res.json();
  const json = firstJsonObject(finalResponseText(j.content));
  if (!json) throw new Error(`${model}: no JSON (stop ${j.stop_reason})`);
  return JSON.parse(json);
}

function defaultShows(ctx) {
  const since = new Date(Date.now() - 150 * 86400000).toISOString().slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);
  return ctx.shows
    .filter(s => s.openingDate >= since && s.openingDate <= today && ['broadway', 'west-end'].includes(s.category || 'broadway'))
    .filter(s => ctx.slim[s.id] && Number.isFinite(ctx.slim[s.id].cs))
    .sort((a, b) => ctx.slim[b.id].rc - ctx.slim[a.id].rc)
    .slice(0, 3);
}

async function caption(model, show, ctx) {
  const pool = buildFactPool(show, ctx, Date.now());
  const sheet = factSheet(pool);
  const draft = await claude(model, ai.writerPrompt(sheet, null));
  const problems = ai.checkDraft(draft, pool, show.title);
  if (!problems.length) {
    try {
      const v = await ai._internals.gptChecker(ai.checkerPrompt(sheet, draft));
      if (!v.supported || v.problems.length) problems.push(...(v.problems.length ? v.problems.map(p => `fact check: ${p}`) : ['fact check: unsupported']));
    } catch (e) { problems.push(`fact check not run: ${e.message}`); }
  }
  return { problems, text: `${draft.post}\n--- X ---\n${draft.x}` };
}

async function redditPost(model, show, ctx, peers, seenLookup) {
  // Same facts and limits as draft-reddit-opening-posts.js (4000 tokens, 60s); voice examples come from Reddit and are left out for both models alike.
  const facts = reddit.buildFacts(show, ctx.slim[show.id], peers[reddit.marketOf(show)] || [], { seen: seenLookup(show.title) });
  if (!facts) throw new Error(`${show.id}: no Reddit facts`);
  const res = reddit.lintDraft(await claude(model, reddit.buildUserPrompt(facts), { system: reddit.STYLE_GUIDE, maxTokens: 4000, timeoutMs: 60000 }), facts);
  const problems = res.ok ? [...reddit.voiceProblems(res.draft), ...reddit.toneProblems(res.draft)] : res.problems;
  return { problems, text: res.draft ? `${res.draft.title}\n${res.draft.body}` : '' };
}

async function main() {
  const ctx = loadContext();
  const ids = (process.argv[2] || '').split(',').filter(Boolean);
  const shows = ids.length ? ids.map(id => ctx.shows.find(s => s.id === id)).filter(Boolean) : defaultShows(ctx);
  const slims = new Map(ctx.shows.filter(s => reddit.marketOf(s) && ctx.slim[s.id]).map(s => [s.id, ctx.slim[s.id]]));
  const peers = reddit.buildPeers(ctx.shows, slims);
  let seen = { shows: [] };
  try { seen = JSON.parse(fs.readFileSync(path.join(__dirname, '../../data/shows-seen.json'), 'utf8')); } catch { /* none here */ }
  const seenLookup = reddit.makeSeenLookup(seen, { sinceYear: new Date().getFullYear() - 1 });
  const pins = [
    ['SOCIAL_WRITER', caption, NEWSLETTER_WRITER, DISPATCH_OPUS], // NEWSLETTER_WRITER still holds the 5.5 the caption pin moved from
    ['REDDIT_SONNET', redditPost, REDDIT_SONNET, DISPATCH_SONNET],
  ];
  const tally = {};
  let drafted = 0;
  for (const [pin, fn, oldModel, newModel] of pins) {
    for (const show of shows) {
      for (const model of [oldModel, newModel]) {
        let out;
        try { out = await fn(model, show, ctx, peers, seenLookup); } catch (e) { out = { problems: [`call failed: ${e.message}`], text: '' }; }
        const t = (tally[`${pin} ${model}`] = tally[`${pin} ${model}`] || { clean: 0, problems: 0, of: 0 });
        t.of++; if (out.text) drafted++; t.problems += out.problems.length; if (!out.problems.length) t.clean++;
        console.log(`\n=== ${pin} | ${model} | ${show.id} | ${out.problems.length ? out.problems.join(' ; ') : 'clean'}\n${out.text}`);
      }
    }
  }
  console.log(`\nTALLY ${JSON.stringify(tally, null, 1)}`);
  if (!drafted) throw new Error('no draft was produced');
}

if (require.main === module) main().catch(e => { console.error(e.stack || e.message); process.exit(1); });
