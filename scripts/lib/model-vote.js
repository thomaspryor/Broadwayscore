'use strict';
/**
 * model-vote.js (BRO-9070, shared since BRO-9281): the cross-model voters the review-dispute settlers use
 * (settle-coverage-holes.js, settle-held-out-reviews.js). Claude, OpenAI and Gemini each answer the same prompt;
 * a missing key drops that voter. One spend cap covers all three.
 *
 * The spend meter is required here too (idempotent), so no caller can build these clients unmetered.
 */
require('./llm-usage-install'); // LLM spend meter before any client is built (BRO-5043)
// Room to reason before the JSON. At 300, a second-round reply that weighed the other models' reasons was cut off before
// its verdict, the same way every time (temperature 0), and the row failed three votes running (BRO-9988). Only tokens
// actually written are billed.
const CLAUDE_MAX_TOKENS = 1000;
const CLAUDE_PRICE = { in: 3e-6, out: 15e-6 }; // Sonnet-class list price, for the spend cap only

/**
 * The voters this run can use, each { model, ask: (prompt) => Promise<string> }.
 * @param {{maxUsd:number, env?:object}} opts
 * @returns {{voters:Array, totalUsd:() => number}}
 */
function buildVoters({ maxUsd, env = process.env, claudeMaxTokens = CLAUDE_MAX_TOKENS } = {}) {
  const spend = { claude: 0 };
  const voters = [];
  const dual = (env.OPENAI_API_KEY || env.GEMINI_API_KEY) ? require('./dual-model-client') : null;
  if (dual) dual.spend.maxUsd = maxUsd;
  if (env.ANTHROPIC_API_KEY) {
    const Anthropic = require('@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
    const model = require('./models').ADJUDICATE_SONNET;
    voters.push({ model: 'claude', ask: async (prompt) => {
      if (spend.claude + (dual ? dual.spend.usd : 0) >= maxUsd) throw new Error('spend cap reached');
      const r = await client.messages.create({ model, max_tokens: claudeMaxTokens, temperature: 0, messages: [{ role: 'user', content: prompt }] });
      const u = r.usage || {};
      spend.claude += (u.input_tokens || 0) * CLAUDE_PRICE.in + (u.output_tokens || 0) * CLAUDE_PRICE.out;
      return (r.content || []).map((c) => c.text || '').join('');
    } });
  }
  if (env.OPENAI_API_KEY) voters.push({ model: 'openai', ask: (p) => dual.askOpenAI(p) });
  if (env.GEMINI_API_KEY) voters.push({ model: 'gemini', ask: (p) => dual.askGemini(p) });
  return { voters, totalUsd: () => spend.claude + (dual ? dual.spend.usd : 0) };
}

/**
 * Ask every voter the same prompt. A voter that throws or answers nonsense casts verdict null.
 * @param {Array<{model:string, ask:Function}>} voters
 * @param {string} prompt
 * @param {(text:string) => (string|null)} parse
 */
async function castVote(voters, prompt, parse) {
  return Promise.all(voters.map(async (v) => {
    try {
      const text = await v.ask(prompt);
      const verdict = parse(text);
      // A reply with no readable verdict names itself in the run log (2026-12-14: Claude's second-round reply on one
      // row read as "err" twice with no cause on record).
      return { model: v.model, verdict, why: whyOf(text), ...(verdict === null ? { error: `unreadable reply (${String(text || '').length} chars)` } : {}) };
    } catch (err) { return { model: v.model, verdict: null, error: String(err.message || err).slice(0, 120) }; }
  }));
}

/**
 * The model's one-line reason ("why" in its JSON reply), for a second round only: it is handed to the other models,
 * never logged or stored (it may echo the page). '' when the reply has none.
 */
function whyOf(text) {
  const m = String(text || '').match(/\{[^{}]*\}/);
  if (!m) return '';
  try { const w = JSON.parse(m[0]).why; return typeof w === 'string' ? w.replace(/\s+/g, ' ').trim().slice(0, 200) : ''; } catch { return ''; }
}

module.exports = { buildVoters, castVote, whyOf, CLAUDE_PRICE, CLAUDE_MAX_TOKENS };
