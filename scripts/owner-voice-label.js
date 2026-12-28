#!/usr/bin/env node
'use strict';
/**
 * BRO-9032 step 2: LLM-label owner messages (correction, repeat-ask, frustration, redirect, approval,
 * status-question, other) and give each a short kebab-case theme. Metered through the usage ledger.
 *   node scripts/owner-voice-label.js --in=<private.jsonl> --out=<private-labeled.jsonl>
 * Input rows {sessionId?, at, text}. Output keeps the text (PRIVATE paths only); stdout prints counts, never text.
 */
require('./lib/llm-usage-install'); // before any client is built (BRO-5043)
const fs = require('fs');
const { foldDiacritics } = require('./lib/title-match.js');
require('./lib/cli-help').exitOnHelp(module);
const { exitFlushed } = require('./lib/exit-flushed.js');
const { geminiThinkingOff } = require('./lib/llm-batch.js');
const OV = require('./lib/owner-voice.js');
const { GEMINI_FLASH } = require('./lib/models');

const arg = (n) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : undefined; };

function prompt(batch) {
  return `You label messages a product owner typed to an AI coding agent. For each numbered message return an object {"i":n,"label":L,"theme":T}.
L is one of: ${OV.LABELS.join(', ')}.
 correction = owner says the agent was wrong, skipped a step, or must redo/verify; repeat-ask = owner restates something asked before; frustration = tone of annoyance; redirect = owner changes direction or scope; approval = yes/go ahead; status-question = asks where something stands; other = a normal new request or question.
T is a 2-4 word kebab-case theme naming WHAT went wrong or what the message is about (e.g. "claimed-done-untested", "wrong-device-assumption", "too-much-jargon"), or "none" for approval/other. Never include names of people or companies in T.
Return ONLY a JSON array.
${batch.map((r, i) => `${i + 1}. ${JSON.stringify(String(r.text).slice(0, 600))}`).join('\n')}`;
}

async function labelBatch(batch, apiKey) {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_FLASH}:generateContent?key=${apiKey}`, {
    method: 'POST', signal: AbortSignal.timeout(120000), headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt(batch) }] }], generationConfig: { thinkingConfig: geminiThinkingOff(GEMINI_FLASH), temperature: 0, responseMimeType: 'application/json', maxOutputTokens: 4000 } }),
  });
  if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
  const j = await res.json();
  const arr = JSON.parse(j.candidates?.[0]?.content?.parts?.[0]?.text || '[]');
  return batch.map((r, i) => {
    const o = arr.find((x) => x && x.i === i + 1) || {};
    const label = OV.LABELS.includes(o.label) ? o.label : OV.keywordLabel(r.text);
    const theme = typeof o.theme === 'string' && o.theme !== 'none' ? foldDiacritics(o.theme).toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 40) : null;
    return { ...r, label, theme };
  });
}

async function main() {
  const inP = arg('in'), outP = arg('out');
  if (!inP || !outP) { console.error('usage: --in=<jsonl> --out=<jsonl>'); return 2; }
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) { console.error('GEMINI_API_KEY not set'); return 2; }
  const raw = fs.readFileSync(inP, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const rows = OV.ownerRows(raw); // rows saved before the capture filter include machine-written prompts
  const out = [];
  for (let i = 0; i < rows.length; i += 30) out.push(...await labelBatch(rows.slice(i, i + 30), apiKey));
  fs.writeFileSync(outP, out.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
  const counts = {};
  for (const r of out) counts[r.label] = (counts[r.label] || 0) + 1;
  console.log(JSON.stringify({ labeled: out.length, skippedMachine: raw.length - rows.length, labels: counts }));
  return 0;
}
if (require.main === module) main().then((c) => exitFlushed(c), (e) => { console.error(String(e.message).replace(/key=[^&\s]+/g, 'key=***')); exitFlushed(1); });
module.exports = { labelBatch, prompt };
