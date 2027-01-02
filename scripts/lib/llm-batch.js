/**
 * Pure batch-assembly / result-merge / resume logic for the nightly ensemble
 * scorer's --batch mode (task #505). No network calls, no filesystem, no
 * Date.now() — every timestamp/status is injected so this stays fully
 * unit-testable and safe to require() from both scripts/llm-scoring/*.ts
 * (via ts-node's CommonJS interop) and tests/*.mjs.
 *
 * Vendor batch endpoints (Anthropic Message Batches, OpenAI Batches, Gemini
 * batch mode) are NOT called here — that lives in
 * scripts/llm-scoring/batch-clients.ts. This module only knows how to shape
 * a request envelope and unwrap a result envelope per vendor, and how to
 * merge three vendors' results back into one array keyed by request index.
 *
 * custom_id scheme: opaque `req-<index>` strings, not showId/outletId —
 * Anthropic's custom_id has a 64-char pattern-constrained format and real
 * showId/outletId slugs (e.g. "trainspotting-the-musical-west-end-2026")
 * can exceed that combined. The real identity (showId/outletId/filePath)
 * lives in the caller's manifest array at the same index, persisted
 * alongside batch IDs in scoring-progress.json for resume.
 */

'use strict';

const REQUEST_ID_PREFIX = 'req-';

function buildCustomId(index) {
  if (!Number.isInteger(index) || index < 0) {
    throw new Error(`buildCustomId: index must be a non-negative integer, got ${index}`);
  }
  return `${REQUEST_ID_PREFIX}${index}`;
}

function parseCustomIdIndex(customId) {
  if (typeof customId !== 'string' || !customId.startsWith(REQUEST_ID_PREFIX)) return null;
  const n = Number(customId.slice(REQUEST_ID_PREFIX.length));
  return Number.isInteger(n) && n >= 0 ? n : null;
}

// ========================================
// ANTHROPIC (Message Batches API)
// ========================================

/**
 * Shape matches the live sync call at scripts/llm-scoring/scorer.ts
 * scoreReviewV5 (max_tokens: 500, temperature: 0.3, system cache_control
 * breakpoint) so batch and sync produce byte-identical requests.
 */
// Per-model sampling/thinking params (BRO-7537). Shared by the sync scorer and
// the batch builder so a pinned model never gets params its API 400s on:
// claude-sonnet-5-5 rejects temperature and disabled thinking.
// BRO-7527: claude-haiku-5-5 rejects temperature too and thinks by default;
// disabled thinking keeps its short classifier answers in the first text block
// and inside the 4.5-era max_tokens caps (scripts/lib/anthropic-request.js).
/**
 * Gemini "thinking off" config, per model (BRO-7511). Gemini 2.x takes
 * thinkingBudget:0; gemini-3.5-flash-lite REJECTS it (HTTP 400 "Request
 * contains an invalid argument", every call, smoke A/B 2026-11-21) and takes
 * thinkingLevel:'minimal' instead (near-off; 0 thinking tokens on a short
 * JSON reply). Google routes gemini-2.5-flash to 3.5-flash-lite on 2026-12-01.
 */
function geminiThinkingOff(model) {
  const id = String(model).replace(/^models\//, '');
  return /^gemini-([3-9]|[1-9]\d)/.test(id) ? { thinkingLevel: 'minimal' } : { thinkingBudget: 0 };
}

/**
 * BRO-10486: from 2027-01-12 Gemini 4 bills cache WRITES at 1.25x input unless the request opts out.
 * Our calls are one-shot (1% of reviewer input was ever read from cache), so they would only pay more.
 * Spread into the top level of every generateContent body that can carry a Gemini 4 model. Reads stay
 * allowed. Gemini 3 and older have no such charge, and the batch API rejects the field: {} there.
 */
function gemini4CacheOff(model) {
  return /^gemini-4/.test(String(model || '').replace(/^models\//, '')) ? { cacheControl: { mode: 'OFF' } } : {};
}

/**
 * Text of a Gemini generateContent reply (BRO-7511): every non-thought text part of
 * the first candidate, joined. 3.x models can split a reply across parts and add
 * thought parts, so reading parts[0] alone can return a fragment or a thought.
 */
function geminiReplyText(body) {
  const parts = (body && body.candidates && body.candidates[0] && body.candidates[0].content && body.candidates[0].content.parts) || [];
  if (!Array.isArray(parts)) return '';
  return parts.filter((p) => p && !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
}

function claudeSamplingParams(model, temperature = 0.3) {
  // BRO-9792: Sonnet/Opus 5.6 reject temperature, 'disabled' and 'between_tools' alike (400); thinking stays on.
  if (/^claude-(sonnet|opus)-5-6/.test(String(model))) return {};
  if (/^claude-sonnet-5/.test(String(model))) return { thinking: { type: 'between_tools' } };
  if (/^claude-haiku-5/.test(String(model))) return { thinking: { type: 'disabled' } };
  return temperature === null ? {} : { temperature }; // null = legacy caller that never set temperature
}

function buildAnthropicBatchRequest({ customId, model, systemPrompt, userPrompt, maxTokens = 500, temperature = 0.3 }) {
  if (!customId || !model || !systemPrompt || !userPrompt) {
    throw new Error('buildAnthropicBatchRequest: customId, model, systemPrompt, userPrompt are required');
  }
  return {
    custom_id: customId,
    params: {
      model,
      max_tokens: maxTokens,
      ...claudeSamplingParams(model, temperature),
      system: [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: userPrompt }],
    },
  };
}

/**
 * Unwrap one line of the Anthropic batch results .jsonl
 * (MessageBatchIndividualResponse: { custom_id, result: {type, message|error} }).
 */
function parseAnthropicBatchResult(entry) {
  const customId = entry && entry.custom_id;
  const result = (entry && entry.result) || {};
  if (result.type === 'succeeded') {
    const message = result.message || {};
    const textBlock = (message.content || []).find((c) => c.type === 'text');
    const usage = message.usage || {};
    return {
      customId,
      success: true,
      text: textBlock ? textBlock.text : '',
      usage: {
        input: usage.input_tokens || 0,
        output: usage.output_tokens || 0,
        cacheWrite: usage.cache_creation_input_tokens || 0,
        cacheRead: usage.cache_read_input_tokens || 0,
      },
    };
  }
  if (result.type === 'errored') {
    const err = result.error || {};
    return { customId, success: false, error: err.message || err.type || 'anthropic_batch_errored' };
  }
  if (result.type === 'canceled') return { customId, success: false, error: 'anthropic_batch_canceled' };
  if (result.type === 'expired') return { customId, success: false, error: 'anthropic_batch_expired' };
  return { customId, success: false, error: `anthropic_batch_unknown_result_type:${result.type}` };
}

// ========================================
// OPENAI (Batch API)
// ========================================

// Per-model request quirks for the OpenAI models the scoring pipeline may use.
// ONE place for them (owner asked 2026-11-09 to move the ensemble's OpenAI leg
// off gpt-4o, which OpenAI retires 2027-01-14): the sync scorer
// (openai-scorer.ts), the Batch API lines below and comparative-rescore.ts all
// build their body through openaiChatBody(), so a model swap cannot leave one
// path sending a field the new model rejects.
//   reasoning_effort: gpt-5.x models are reasoning models. Sent explicitly as
//   'none' so a change of OpenAI's default can never add billed reasoning
//   tokens, or eat the completion cap and return empty content. gpt-4o bodies
//   carry no such field.
const OPENAI_REQUEST_PROFILES = Object.freeze({
  'gpt-4o': Object.freeze({}),
  'gpt-4o-mini': Object.freeze({}),
  'gpt-5.4-mini': Object.freeze({ reasoning_effort: 'none' }),
  // BRO-7341 candidates (ids confirmed live via GET /v1/models 2026-11-10).
  // gpt-6-luna is OpenAI's named replacement for gpt-4o. All accept reasoning_effort none.
  'gpt-6-luna': Object.freeze({ reasoning_effort: 'none' }),
  'gpt-5.6-luna': Object.freeze({ reasoning_effort: 'none' }),
  'gpt-5.6-sol': Object.freeze({ reasoning_effort: 'none' }),
});

/** The OpenAI model ids the scoring pipeline knows how to call. */
function openaiScoringModels() {
  return Object.keys(OPENAI_REQUEST_PROFILES);
}

/**
 * Chat Completions request body for a scoring call. Always
 * max_completion_tokens: gpt-5.x rejects max_tokens (HTTP 400), and gpt-4o
 * accepts either. Throws on a model with no profile, so a typo'd or new model
 * fails at the first request instead of scoring with untested parameters.
 */
function openaiChatBody({ model, messages, maxTokens = 500, temperature = 0.3 }) {
  const profile = OPENAI_REQUEST_PROFILES[model];
  if (!profile) {
    throw new Error(`openaiChatBody: no request profile for OpenAI model "${model}" (known: ${openaiScoringModels().join(', ')}). Add it to OPENAI_REQUEST_PROFILES in scripts/lib/llm-batch.js after an A/B (CLAUDE.md rule 13).`);
  }
  if (!Array.isArray(messages) || messages.length === 0) throw new Error('openaiChatBody: messages are required');
  // null = leave the field out (API default), for utility callers that never set it (BRO-7341).
  const body = { model, messages };
  if (maxTokens !== null) body.max_completion_tokens = maxTokens;
  if (temperature !== null) body.temperature = temperature;
  if (profile.reasoning_effort) body.reasoning_effort = profile.reasoning_effort;
  return body;
}

/** One line of the JSONL file uploaded to POST /v1/files (purpose=batch). */
function buildOpenAIBatchLine({ customId, model, systemPrompt, userPrompt, maxTokens = 500, temperature = 0.3 }) {
  if (!customId || !model || !systemPrompt || !userPrompt) {
    throw new Error('buildOpenAIBatchLine: customId, model, systemPrompt, userPrompt are required');
  }
  return {
    custom_id: customId,
    method: 'POST',
    url: '/v1/chat/completions',
    body: openaiChatBody({
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      maxTokens,
      temperature,
    }),
  };
}

/** Unwrap one line of the OpenAI batch output file. */
function parseOpenAIBatchResult(line) {
  const customId = line && line.custom_id;
  if (line && line.error) {
    return { customId, success: false, error: line.error.message || String(line.error) };
  }
  const response = (line && line.response) || {};
  if (response.status_code && response.status_code >= 300) {
    const bodyErr = response.body && response.body.error;
    return { customId, success: false, error: (bodyErr && bodyErr.message) || `openai_batch_http_${response.status_code}` };
  }
  const body = response.body || {};
  const choice = (body.choices || [])[0] || {};
  const content = choice.message && choice.message.content;
  const usage = body.usage || {};
  return {
    customId,
    success: !!content,
    text: content || '',
    error: content ? undefined : 'no_content_in_response',
    usage: { input: usage.prompt_tokens || 0, output: usage.completion_tokens || 0 },
  };
}

// ========================================
// GEMINI (batch mode)
// ========================================
// NOTE: Google's Gemini Developer API batch mode is newer and its exact wire
// format is less battle-tested in this codebase than Anthropic's/OpenAI's
// (no prior call sites existed for any of the three before this task). The
// shapes below match the documented batchGenerateContent contract as of
// 2026-07-26 but have NOT been verified against a live submit+poll+fetch
// round trip. Confirm against a real small batch before enabling in the
// nightly cron.

/**
 * Gemini has no separate system role for inline batch requests — mirror
 * gemini-scorer.ts:85-87's `systemPrompt + '\n\n' + userPrompt` concatenation
 * exactly, or the batch leg would score on a different prompt than sync.
 */
// `temperature` defaults to 0.3 to match GeminiScorer's own constructor
// default (gemini-scorer.ts) — but unlike Claude/OpenAI, where the sync path
// hardcodes `temperature: 0.3` as a literal (so this default can never
// drift), Gemini's sync temperature IS configurable via GeminiScorer
// constructor options. A future caller that builds a GeminiScorer with a
// non-default temperature MUST pass that same value here explicitly, or
// batch mode will silently score at a different temperature than sync.
function buildGeminiBatchRequest({ customId, systemPrompt, userPrompt, temperature = 0.3, maxOutputTokens = 500, model }) {
  // model is required: the line's thinking config must match the batch job's model, or a
  // Gemini 3.x job gets 2.x lines and every item 400s (BRO-7511 ship-check).
  if (!customId || !systemPrompt || !userPrompt || !model) {
    throw new Error('buildGeminiBatchRequest: customId, systemPrompt, userPrompt, model are required');
  }
  const fullPrompt = `${systemPrompt}\n\n${userPrompt}`;
  return {
    metadata: { key: customId },
    request: {
      contents: [{ role: 'user', parts: [{ text: fullPrompt }] }],
      generationConfig: {
        temperature,
        topP: 0.8,
        maxOutputTokens,
        thinkingConfig: geminiThinkingOff(model), // the model is on the batch job, not the line; must match it (BRO-7511)
      },
    },
  };
}

/** Unwrap one entry of the Gemini batch results (inlinedResponses[]). */
function parseGeminiBatchResult(entry) {
  const customId = (entry && entry.key) || (entry && entry.metadata && entry.metadata.key);
  if (entry && entry.error) {
    return { customId, success: false, error: entry.error.message || String(entry.error) };
  }
  const response = (entry && entry.response) || {};
  const candidate = (response.candidates || [])[0] || {};
  const parts = (candidate.content && candidate.content.parts) || [];
  const text = parts.map((p) => p.text || '').join('');
  const usage = response.usageMetadata || {};
  return {
    customId,
    success: !!text,
    text,
    error: text ? undefined : 'empty_response',
    usage: { input: usage.promptTokenCount || 0, output: usage.candidatesTokenCount || 0 },
  };
}

// ========================================
// MERGE
// ========================================

function resultsToMap(results) {
  const map = new Map();
  for (const r of results || []) {
    if (r && r.customId) map.set(r.customId, r);
  }
  return map;
}

/**
 * For each of the `itemCount` submitted requests, pair up whatever each
 * vendor returned (or null if that vendor's batch failed/expired/never
 * returned this custom_id — same "missing outcome" shape the sync path's
 * Promise.all().catch(() => null) produces).
 */
function mergeVendorResults({ claude, openai, gemini }, itemCount) {
  const merged = [];
  for (let i = 0; i < itemCount; i++) {
    const customId = buildCustomId(i);
    merged.push({
      index: i,
      customId,
      claude: (claude && claude.get(customId)) || null,
      openai: (openai && openai.get(customId)) || null,
      gemini: (gemini && gemini.get(customId)) || null,
    });
  }
  return merged;
}

// ========================================
// RESUME / STATE MACHINE
// ========================================

const TERMINAL_STATUSES = new Set(['ended', 'completed', 'failed', 'expired']);

/**
 * Pure decision function for what the next scheduled run should do with a
 * (possibly in-flight) batch. `now` (ms epoch) and `vendorStatuses` are
 * injected — the caller is responsible for fetching live statuses first.
 *
 * batchState shape (persisted under scoring-progress.json's `batch` key):
 *   { submittedAt: ISO string, claudeBatchId?, openaiBatchId?, geminiBatchId? }
 * vendorStatuses shape: { claude?: string, openai?: string, gemini?: string }
 *   — vendor-native status strings (Anthropic: in_progress/canceling/ended;
 *   OpenAI: validating/in_progress/finalizing/completed/failed/expired/
 *   cancelled; Gemini: an operation's done:true/false mapped by the caller
 *   to 'ended'/'in_progress' before calling this function).
 */
function decideNextAction({ batchState, vendorStatuses, now }) {
  if (!batchState || !batchState.submittedAt) {
    return { action: 'submit' };
  }
  const vendors = ['claude', 'openai', 'gemini'];
  const allTerminal = vendors.every((v) => {
    const hasVendor = !!batchState[`${v}BatchId`];
    if (!hasVendor) return true; // vendor wasn't submitted (e.g. no API key) — not blocking
    const status = vendorStatuses && vendorStatuses[v];
    return !!status && TERMINAL_STATUSES.has(status);
  });
  if (allTerminal) {
    return { action: 'fetch_and_merge' };
  }
  const submittedMs = Date.parse(batchState.submittedAt);
  const ageMs = Number.isFinite(submittedMs) ? now - submittedMs : 0;
  // Vendors auto-expire batches at 24h; give a 1h grace margin for clock
  // skew / late status propagation before forcing a merge on whatever
  // vendors DID finish (missing vendors fall back to null in the ensemble,
  // same as a live rate-limit-exhausted model in sync mode).
  const FORCE_MERGE_AFTER_MS = 25 * 60 * 60 * 1000;
  if (ageMs > FORCE_MERGE_AFTER_MS) {
    return { action: 'fetch_and_merge', forced: true, reason: 'batch age exceeded 25h grace window' };
  }
  return { action: 'poll' };
}

module.exports = {
  geminiThinkingOff, gemini4CacheOff, geminiReplyText,
  OPENAI_REQUEST_PROFILES,
  openaiScoringModels,
  openaiChatBody,
  buildCustomId,
  parseCustomIdIndex,
  buildAnthropicBatchRequest,
  claudeSamplingParams,
  parseAnthropicBatchResult,
  buildOpenAIBatchLine,
  parseOpenAIBatchResult,
  buildGeminiBatchRequest,
  parseGeminiBatchResult,
  resultsToMap,
  mergeVendorResults,
  decideNextAction,
  TERMINAL_STATUSES,
};
