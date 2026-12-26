'use strict';
require('./llm-usage-install');
const { isCalendarDate } = require('./commercial-lifecycle');
const { isSelfUrl } = require('./commercial-self-cite');
const { GEMINI_PRO } = require('./models');
const { extractUsage, estimateCostUsd } = require('./gemini-usage-ledger');
const { carryHumanReviewHold } = require('./commercial-apply-gate');
const { lastJsonBlock, isRedirectUrl } = require('./commercial-gemini-gap-research');

function lifecyclePendingRow(analysis, show, trigger, prior, at) {
  return carryHumanReviewHold(prior, { ...analysis, slug: show.slug || show.id, title: show.title,
    openingDate: show.openingDate, status: show.status, researchTrigger: trigger,
    // person-hold-ok: research rows held until the verified pass confirms a public source (BRO-9400); no person releases them
    researchedAt: at, model: GEMINI_PRO, requiresHumanReview: true,
    researchAttempts: (prior?.researchAttempts || 0) + 1 });
}

// Raw pending-row writer, not a cost-model consumer: preserve cited dollars.
// Only keep explicitly cited figures tied to a source returned by grounding.
// No uncited estimates, self-citations, or model-written approval fields survive.
// A figure's URL counts as grounded when it is one of the grounding chunk URIs, or when the call searched: Gemini
// returns chunk URIs as vertexaisearch redirect links, so requiring an exact match dropped every real figure and
// every call ended "invalid" (BRO-9171, 2026-12-14). The held row is page-checked before release.
function citedAnalysis(answer, groundedUrls, { searched = false } = {}) {
  // person-hold-ok: research rows held until the verified pass confirms a public source (BRO-9400); no person releases them
  const out = { designation: 'TBD', confidence: 'low', sources: [], requiresHumanReview: true };
  for (const field of ['capitalization', 'weeklyRunningCost']) {
    const figure = answer?.[field];
    if (!figure || !Number.isFinite(figure.amount) || figure.amount <= 0
      || !['trade', 'sec', 'producer'].includes(figure.sourceType)
      || typeof figure.quote !== 'string' || !figure.quote.trim()
      || typeof figure.title !== 'string' || !figure.title.trim()
      || typeof figure.url !== 'string' || !/^https?:\/\//.test(figure.url)
      || !(groundedUrls.has(figure.url) || searched) || isSelfUrl(figure.url) || isRedirectUrl(figure.url)) continue;
    if (field === 'weeklyRunningCost' && (figure.amount < 100000 || figure.amount > 5000000)) continue;
    out[field] = figure.amount;
    out[`${field}Source`] = `${figure.title}: "${figure.quote.slice(0, 500)}" ${figure.url}`;
    if (field === 'weeklyRunningCost') {
      out.costMethodology = { trade: 'trade-reported', sec: 'sec-filing', producer: 'producer-confirmed' }[figure.sourceType];
    }
    if (!out.sources.some(s => s.url === figure.url)) {
      out.sources.push({ url: figure.url, type: figure.sourceType === 'producer' ? 'trade' : figure.sourceType,
        date: isCalendarDate(figure.date) ? figure.date : null });
    }
  }
  out.noData = out.sources.length === 0;
  return out;
}

async function researchLifecycle(show, { fetchImpl = fetch, apiKey = process.env.GEMINI_API_KEY } = {}) {
  if (!apiKey) throw new Error('GEMINI_API_KEY is required for lifecycle research');
  // Question first, JSON block last: a prompt that opened with "Return JSON only" made the model answer from memory
  // with no search, so every call failed the grounding check (BRO-9171).
  const prompt = `Search the web: what were the capitalization and the weekly running cost of the Broadway production ${JSON.stringify({ title: show.title, openingDate: show.openingDate, theater: show.venue, closingDate: show.closingDate })}, as reported around its closing announcement or its first 90 days? Check producer interviews, trade reporting and SEC filings, verify the production and dates, and cite the source page for each figure. Never infer a number. Do not use Broadway Scorecard or Reddit. Distinguish running costs (the nut) from break-even grosses or costs including royalties.

After your answer, end with one fenced json block: {"capitalization":null,"weeklyRunningCost":null}. Replace null only with {"amount":dollars,"url":"exact source URL","title":"source title","quote":"short supporting quotation","date":"YYYY-MM-DD or null","sourceType":"producer|trade|sec"}.`;
  const response = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_PRO}:generateContent`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], tools: [{ google_search: {} }],
      generationConfig: { temperature: 0, maxOutputTokens: 8192 } }),
    signal: AbortSignal.timeout(180000),
  });
  if (!response.ok) throw new Error(`Gemini lifecycle research HTTP ${response.status}`);
  const body = await response.json();
  const candidate = body.candidates?.[0];
  const text = (candidate?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
  const usage = extractUsage(body);
  const cost = estimateCostUsd(GEMINI_PRO, usage?.inputTokens || 0, usage?.outputTokens || 0, { groundedCalls: 1 });
  if (cost == null) throw new Error('Missing Gemini pricing for lifecycle research');
  const invalid = () => Object.assign(new Error('Gemini lifecycle research returned invalid or incomplete JSON; retry required'), { cost });
  const grounding = candidate?.groundingMetadata;
  if (!(grounding?.webSearchQueries?.length || grounding?.groundingChunks?.length)
    || (candidate.finishReason && candidate.finishReason !== 'STOP')) throw invalid();
  let answer;
  try { answer = lastJsonBlock(text); } catch { throw invalid(); }
  if (!answer || !Object.hasOwn(answer, 'capitalization') || !Object.hasOwn(answer, 'weeklyRunningCost')) throw invalid();
  const urls = new Set((candidate?.groundingMetadata?.groundingChunks || []).map(c => c.web?.uri).filter(u => /^https?:\/\//.test(u)));
  const analysis = citedAnalysis(answer, urls, { searched: (grounding?.webSearchQueries?.length || 0) > 0 });
  for (const field of ['capitalization', 'weeklyRunningCost']) {
    if (answer[field] !== null && analysis[field] === undefined) throw invalid();
  }
  return { analysis, usage: { input_tokens: usage?.inputTokens || 0, output_tokens: usage?.outputTokens || 0 },
    cost, searchCount: candidate?.groundingMetadata?.webSearchQueries?.length || 0, status: 'completed', model: GEMINI_PRO };
}

module.exports = { lifecyclePendingRow, citedAnalysis, researchLifecycle };
