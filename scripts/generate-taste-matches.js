#!/usr/bin/env node
/**
 * Fills data/taste-matches.json for "Picked for you" (BRO-10298): for each show
 * running in New York or London, older shows it shares a clear quality with.
 *
 *   node scripts/generate-taste-matches.js             # shows with no entry yet
 *   node scripts/generate-taste-matches.js --all       # ask again about every show
 *   node scripts/generate-taste-matches.js --limit=10  # at most 10 shows
 *   node scripts/generate-taste-matches.js --dry-run   # count only, no model call
 */
require('./lib/llm-usage-install'); // LLM spend meter: before any client is built (BRO-5043)
const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { GPT4O } = require('./lib/models');
const { openaiChatBody } = require('./lib/llm-batch');
const { chooseAnchors, showsToMatch, buildMessages, parseMatches, buildCheck, dropBad, mergeMatches } = require('./lib/taste-matches');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'data', 'taste-matches.json');
const BATCH = 5;
const PARALLEL = 6;
const TIMEOUT_MS = 120000;

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

async function chat(messages) {
  const body = openaiChatBody({ model: GPT4O, messages, maxTokens: null, temperature: null });
  // Default reasoning on purpose: judging what two shows share needs it, and the volume is a few shows a week.
  delete body.reasoning_effort;
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    body: JSON.stringify({ ...body, response_format: { type: 'json_object' } }),
  });
  if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j = await res.json();
  return { content: j.choices[0].message.content, usage: j.usage || {} };
}

/** Ask for matches, then have every claim checked: the first pass alone let through lines that were untrue of one of the two. */
async function ask(batch, anchors) {
  const first = await chat(buildMessages(batch, anchors));
  const found = parseMatches(first.content, batch, anchors);
  const { rows, messages } = buildCheck(found, Object.fromEntries(batch.map((s) => [s.id, s.synopsis])));
  if (rows.length === 0) return { found, dropped: 0, usage: first.usage };
  const second = await chat(messages);
  const checked = dropBad(found, rows, second.content);
  const sum = (k) => (first.usage[k] || 0) + (second.usage[k] || 0);
  return {
    found: checked,
    dropped: rows.length - Object.values(checked).reduce((n, e) => n + e.m.length, 0),
    usage: { prompt_tokens: sum('prompt_tokens'), completion_tokens: sum('completion_tokens') },
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (hasHelpFlag(args)) {
    console.log('Usage: node scripts/generate-taste-matches.js [--all] [--limit=N] [--dry-run]  (see header comment)');
    return;
  }
  const limit = Number((args.find((a) => a.startsWith('--limit=')) || '').split('=')[1]) || Infinity;
  const { shows } = readJson(path.join(ROOT, 'data', 'shows.json'));
  const buzz = readJson(path.join(ROOT, 'data', 'audience-buzz.json')).shows;
  const existing = fs.existsSync(OUT) ? readJson(OUT).shows || {} : {};
  const all = args.includes('--all');
  const anchors = chooseAnchors(shows, buzz);
  const todo = showsToMatch(shows, existing, { all }).slice(0, limit);
  console.log(`${anchors.length} past titles; ${Object.keys(existing).length} shows already matched; ${todo.length} to ask about`);
  if (args.includes('--dry-run')) return;

  const batches = [];
  for (let i = 0; i < todo.length; i += BATCH) batches.push(todo.slice(i, i + BATCH));
  const fresh = {};
  const used = { in: 0, out: 0 };
  let dropped = 0;
  let failed = 0;
  // Saved after every batch: a run that is cut short keeps what it has.
  let saved = JSON.stringify(existing);
  const save = () => {
    const next = mergeMatches(existing, fresh, shows);
    if (JSON.stringify(next) === saved) return next;
    fs.writeFileSync(OUT, `${JSON.stringify({ _meta: { about: 'Picked for you: what running shows share with older ones. Written by scripts/generate-taste-matches.js.' }, shows: next }, null, 1)}\n`);
    saved = JSON.stringify(next);
    return next;
  };
  const worker = async () => {
    for (let b = batches.shift(); b; b = batches.shift()) {
      try {
        const { found, usage, dropped: d } = await ask(b, anchors);
        Object.assign(fresh, found);
        save();
        dropped += d;
        used.in += usage.prompt_tokens || 0;
        used.out += usage.completion_tokens || 0;
      } catch (e) {
        failed++;
        // With --all the entry a show already has stays, so a bad run never empties the file.
        console.error(`batch failed, ${all ? 'kept what was there' : 'will retry next run'} (${b.map((s) => s.id).join(', ')}): ${e.message}`);
      }
    }
  };
  const total = batches.length;
  await Promise.all(Array.from({ length: PARALLEL }, worker));

  const next = save(); // also drops shows that stopped running
  const none = Object.values(fresh).filter((x) => x.m.length === 0).length;
  console.log(`matched ${Object.keys(fresh).length} of ${todo.length} (${none} with nothing in common, ${dropped} untrue or vague lines dropped); file now ${Object.keys(next).length} shows; tokens ${used.in} in, ${used.out} out`);
  if (total > 0 && failed === total) throw new Error('every batch failed');
}

main().catch((e) => { console.error(e); process.exit(1); });
