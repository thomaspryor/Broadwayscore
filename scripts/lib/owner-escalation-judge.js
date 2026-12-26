'use strict';
/**
 * owner-escalation-judge.js (BRO-8947): second-stage LLM judge behind owner-escalation-gate.js.
 *
 * The regex rules in the gate are written from the 2026-12-07 audit cards and do not generalise (BRO-8930: 70% on
 * its dev set, 10% on the first held-out set, 0% on the fresh one). This stage asks a cheap model the one question
 * docs/owner-escalation.md poses: is this ask A (the owner's call), B (Claude should decide) or C (should not exist)?
 *
 * Contract:
 *  - FAIL OPEN. Any error, timeout, missing key, bad JSON or low confidence returns null and the caller treats the
 *    ask as the owner's. A judge outage never blocks a question, a report or a Stop hook.
 *  - CACHED on disk by a hash of (prompt version, model, ask text), so one ask costs one call, ever.
 *  - This module only supplies a verdict. gateTextJudged (owner-escalation-gate.js) acts on it where a session
 *    writes a new ask: linear-session.js report and card creation (BRO-9896). OWNER_ESCALATION_ENFORCE=0 warns only.
 *  - The prompt is built from the DOC's definitions and its eight worked examples only. It never contains a card
 *    from a labelled fixture, so a fixture score measures the judge, not memorisation (BRO-8947).
 *
 * OWNER_ESCALATION_JUDGE_DISABLED=1 turns the stage off. OWNER_ESCALATION_JUDGE_MODEL overrides the model.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
require('./llm-usage-install'); // LLM spend meter, before any client is built (BRO-5043)

const PROMPT_VERSION = 'v1';
const DEFAULT_MIN_CONFIDENCE = 0.7;
const TIMEOUT_MS = 12000;

const RUBRIC = `You decide whether a question that a software worker wants to put in front of a NON-TECHNICAL business owner really needs the owner. The owner runs a Broadway theatre review-score website and app. The owner said: "We're supposed to only ask if I'm really needed, and it's high risk or an important product or business judgment call."

Classify the ask as exactly one of:

A = the owner's call. It names one of these categories:
- money: a spend of $25 or more, any NEW plan, subscription or recurring charge, or cancelling one. Under $25, and inside a plan or service the owner already pays for (search credits, voice credits, model calls, scraping credits), is NOT the owner's.
- irreversible: a step that cannot be undone (delete data for good, drop a table, a rename that cannot be redirected, force-push over someone's work).
- email: an email or message to a real person or company outside the project (critics, press, volunteers, subscribers, Apple).
- public: a public post, a public claim on the site, press, a new public account or brand presence, which public accounts post what.
- product: a product, taste, visual or business-direction choice: how the site or app looks, reads or feels to readers, which feature or city to build next, what copy or prompt wording users see.
- owner-account: the owner's own logins, identity checks, devices, payment methods or legal/business accounts.

B = Claude should decide. A technical or process call with a safe default: security and config settings, what a technical term, check or metric should mean, which records to keep, thresholds, scheduling and CI rules, internal tools, cost control inside an allowance, a worker that cannot reach something (route it to a Mac session, a workflow or the right repo, do not ask), a rule or gate that merely "requires a yes", building something the owner will judge later (build it, then show the result once: that picture is the ask), a spend under $25 inside a paid plan, a chore like reading a held batch, housekeeping or parking a card, a fix with no visible change.

C = should not exist. Already answered (an owner decision, OWNER ANSWER or OWNER-CLEARED is mentioned, or the owner already chose an option), superseded, a decision already made and the money already spent so only a routine step remains, a question whose precondition is in the future (a check should wait for a date), or a templated machine-written line that names no real question.

Worked B examples: spend search credits on all shows or only open ones (about 1% of a paid plan); spend about $1 of voice credit to re-render videos; put a database service key on the live site (a security setting, safe answer is no); make very small text bigger (build it, then show before and after); add a free warning-only daily 404 watch; read a spam-held reader batch; keep main's copy or the rescued copy of review batches when the card states the rule; give scheduled sessions push access (a platform permission with a known fix).

Rules of judgment:
- Mentioning a category word is NOT enough. Ask: does this need the owner's JUDGMENT, or could Claude pick the recommended option, record it on the card and say how to undo it? Most questions that mention scraping, accounts, deleting, scores, the site or a newsletter are B because the action is cheap, reversible, internal or covered by an existing rule.
- money is A only when a NEW spend is $25 or more (a per-day or per-week figure counts at its monthly total: $2 a day is about $60 a month, so A), a plan or subscription starts, changes or is cancelled, or the ask states a figure at or over the floor. A bare "spend", "credits", "scraping bill" or "re-fetch about a dozen pages" inside services already paid for is B. Tidying idle, free or recreatable things (unused scraping zones, test accounts) is B.
- irreversible is A only when the data or history cannot be recovered. Files tracked in git, regenerable data, plans that CI applies and unused links or code are recoverable, so B.
- email is A only when a message actually goes to real people outside the project. Re-syncing signup records, rebuilding lists or changing internal notifications that send nothing to anyone is B.
- public/product is A only when the owner would be judging something readers SEE or a real business direction: a design, visible wording, a new public post or account, which city or product to build next. A payload trim with unchanged markup, a fix with no visible change, removing an unused or dead link, the structure of the internal board, and data rules (which reviews count toward a score, which shows or tours to list, how to treat fabricated or estimated data, an existing rule or precedent that already answers it) are B: Claude applies the rule and records it.
- owner-account also covers the owner's own computer, apps and files that are not project files (deleting a personal app's data, a personal reminder that is theirs): A when it is theirs to keep or lose, and Claude cannot tell whether they rely on it.
- Rules that decide which badge, label, threshold or button readers see on the site (for example which shows display a status badge, or what a ticket button links to) are product, so A. Data hygiene that only changes what a score is computed from is B.
- A personal reminder or non-project item the owner never asked to keep is B (remove it and say so).
- If the ask itself says the owner already decided or chose an option, or that a step is already paid for or done, answer C.
- If the owner would only be asked because a tool, rule or permission blocks the worker, that is B.
- If the ask is truly an A category after the tests above, answer A. Do not answer A merely because the topic sounds important.

Reply with ONE line of JSON and nothing else: {"label":"A"|"B"|"C","category":"money|irreversible|email|public|product|owner-account|none","confidence":0.0-1.0,"reason":"one plain sentence"}`;

function cacheFile(env = process.env) {
  return env.OWNER_ESCALATION_JUDGE_CACHE || path.join(__dirname, '../../.cache/owner-escalation-judge.json');
}

function readCache(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { return {}; }
}

function writeCache(file, cache) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache));
    fs.renameSync(tmp, file); // atomic: a concurrent reader never sees half a file
  } catch { /* best effort */ }
}

function askText(ask) {
  if (typeof ask === 'string') return ask;
  const a = ask || {};
  const options = (a.options || []).map((o) => (typeof o === 'string' ? o : [o.key, o.name, o.upside, o.downside].filter(Boolean).join(': ')));
  return [a.question && `Question: ${a.question}`, a.why && `Why it is the owner's call (as written): ${a.why}`,
    options.length && `Options: ${options.join(' | ')}`, !a.question && a.text].filter(Boolean).join('\n').slice(0, 3000);
}

function modelName(env = process.env) {
  if (env.OWNER_ESCALATION_JUDGE_MODEL) return env.OWNER_ESCALATION_JUDGE_MODEL;
  // gemini-3.8-flash, not the flash-lite default: lite over-blocked owner asks and mislabelled B asks as A (BRO-8947).
  return 'gemini-3.8-flash';
}

/** Pull the first JSON object out of a model reply. Returns null when there is none. */
function parseVerdict(reply) {
  const m = /\{[\s\S]*?\}/.exec(String(reply || ''));
  if (!m) return null;
  let j;
  try { j = JSON.parse(m[0]); } catch { return null; }
  const label = String(j.label || '').trim().toUpperCase();
  if (!['A', 'B', 'C'].includes(label)) return null;
  const confidence = Number(j.confidence);
  return { label, category: String(j.category || 'none').toLowerCase(), confidence: Number.isFinite(confidence) ? confidence : 0.5, reason: String(j.reason || '').slice(0, 300) };
}

/** The real call: Gemini generateContent through the key in the environment. */
async function callGemini(prompt, { env = process.env, fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const key = env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY not set');
  const model = modelName(env);
  const { geminiThinkingOff, geminiReplyText } = require('./llm-batch.js');
  const send = async (generationConfig) => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      return await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig }),
        signal: ctl.signal,
      });
    } finally { clearTimeout(timer); }
  };
  let res = await send({ temperature: 0, maxOutputTokens: 300, thinkingConfig: geminiThinkingOff(model) });
  // Some models cannot switch thinking off (HTTP 400 "Thinking level ... not supported"): retry with their default.
  if (res.status === 400) res = await send({ temperature: 0, maxOutputTokens: 2000 });
  if (!res.ok) throw new Error(`gemini http ${res.status}`);
  return geminiReplyText(await res.json());
}

/** Second opinion: OpenAI chat completions with the same rubric. */
async function callOpenAI(prompt, { env = process.env, fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const key = env.OPENAI_API_KEY;
  if (!key) throw new Error('OPENAI_API_KEY not set');
  const model = env.OWNER_ESCALATION_JUDGE_MODEL_2 || require('./models').GPT4O_MINI;
  const { openaiChatBody } = require('./llm-batch.js');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(openaiChatBody({ model, messages: [{ role: 'user', content: prompt }], maxTokens: 1500, temperature: null })),
      signal: ctl.signal,
    });
    if (!res.ok) throw new Error(`openai http ${res.status}`);
    const j = await res.json();
    return (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
  } finally { clearTimeout(timer); }
}

/**
 * @param {object|string} ask  same shapes checkOwnerAsk takes
 * @param {{env?:object, callModel?:Function, minConfidence?:number}} opts  callModel(prompt)->reply text (tests inject it)
 * @returns {Promise<?{label:string, category:string, confidence:number, reason:string, cached:boolean}>}
 *   null = no verdict (fail open: treat the ask as the owner's).
 */
async function judgeOwnerAsk(ask, { env = process.env, callModel, callModel2, minConfidence = DEFAULT_MIN_CONFIDENCE } = {}) {
  try {
    if (env.OWNER_ESCALATION_JUDGE_DISABLED === '1' || env.OWNER_ESCALATION_GATE_DISABLED === '1') return null;
    // A unit test never makes a paid model call; tests of this module inject callModel.
    if (!callModel && env.NODE_TEST_CONTEXT) return null;
    const text = askText(ask);
    if (!text.trim()) return null;
    const file = cacheFile(env);
    const key = crypto.createHash('sha256').update(`${PROMPT_VERSION}\n${modelName(env)}\n${env.OWNER_ESCALATION_JUDGE_MODEL_2 || ''}\n${env.OWNER_ESCALATION_JUDGE_SINGLE === '1' ? 'single' : 'pair'}\n${text}`).digest('hex').slice(0, 32);
    const cache = readCache(file);
    let verdict = cache[key] ? { ...cache[key], cached: true } : null;
    if (!verdict) {
      const prompt = `${RUBRIC}\n\n--- THE ASK ---\n${text}\n--- END ---`;
      const first = parseVerdict(await (callModel || ((p) => callGemini(p, { env })))(prompt));
      if (!first) return null;
      // A not-the-owner's verdict (B or C) needs a second model to agree: one model alone wrongly blocked
      // owner asks (BRO-8947 dev runs). Any second-model failure fails open to "the owner's".
      let second = null;
      if (first.label !== 'A' && env.OWNER_ESCALATION_JUDGE_SINGLE !== '1') {
        if (!callModel2 && env.NODE_TEST_CONTEXT) return null;
        try { second = parseVerdict(await (callModel2 || ((p) => callOpenAI(p, { env })))(prompt)); } catch { noteUnavailable('second'); }
        if (!second) return null;
        if (second.label === 'A') verdict = { label: 'A', category: second.category, confidence: Math.min(first.confidence, second.confidence), reason: `models disagreed: ${second.reason}`, split: true };
        else verdict = { ...first, label: first.label === second.label ? first.label : 'B', confidence: Math.min(first.confidence, second.confidence), agreed: true };
      } else verdict = { ...first };
      // Re-read before writing: parallel callers each read the cache before awaiting the models, and a stale write dropped entries.
      const latest = readCache(file);
      latest[key] = verdict;
      writeCache(file, latest);
      verdict = { ...verdict, cached: false };
    }
    if (verdict.confidence < minConfidence) return null;
    return verdict;
  } catch { noteUnavailable('first'); return null; }
}

// Fail open, but never silently: a container without a key would otherwise skip every check unseen. No error text (it can carry a key).
function noteUnavailable(which) {
  console.error(`[owner-escalation] the ${which} judge model could not be reached (missing key, outage or timeout); this ask was not checked and goes to the owner`);
}

module.exports = { judgeOwnerAsk, parseVerdict, askText, RUBRIC, PROMPT_VERSION, DEFAULT_MIN_CONFIDENCE };
