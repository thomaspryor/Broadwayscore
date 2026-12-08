'use strict';
require('./llm-usage-install');
const { isCommercialScope } = require('./commercial-scope');
const isCalendarDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const { isSelfUrl } = require('./commercial-self-cite');
const { GEMINI_PRO } = require('./models');
const { extractUsage, estimateCostUsd } = require('./gemini-usage-ledger');
const { carryHumanReviewHold } = require('./commercial-apply-gate');

const isLifecycleTrigger = (trigger) => /^(closing-announcement|day-90):\d{4}-\d{2}-\d{2}$/.test(trigger || '');

// First observation of an announced end date, plus a two-week day-90 window.
// Completion lives in the durable queue, independent of pending-row release.
function lifecycleCandidates(shows, commercial, queue, today) {
  const out = [];
  for (const show of shows) {
    if (!isCommercialScope(show) || !['open', 'previews'].includes(show.status)) continue;
    const slug = show.slug || show.id;
    const entry = commercial.shows?.[slug] || commercial.shows?.[show.id];
    if (entry?.nonprofitOrg || entry?.recouped === true) continue;
    const triggers = [];
    if (isCalendarDate(show.closingDate) && show.closingDate >= today) {
      triggers.push(`closing-announcement:${show.closingDate}`);
    }
    const age = (Date.parse(today) - Date.parse(show.openingDate)) / 864e5;
    if (age >= 90 && age <= 104) triggers.push(`day-90:${show.openingDate}`);
    for (const trigger of triggers) {
      if (!queue.lifecycleCompleted?.[slug]?.[trigger]) {
        out.push({ slug, trigger });
        break; // closing takes priority; the next pass can queue day 90
      }
    }
  }
  return out;
}

function completeLifecycle(queue, slug, trigger, at) {
  if (!isLifecycleTrigger(trigger)) return queue;
  const triggers = { ...queue.triggers };
  delete triggers[slug];
  return { ...queue, updatedAt: at, shows: (queue.shows || []).filter(s => s !== slug), triggers,
    lifecycleCompleted: { ...queue.lifecycleCompleted,
      [slug]: { ...queue.lifecycleCompleted?.[slug], [trigger]: at } } };
}

function lifecyclePendingRow(analysis, show, trigger, prior, at) {
  return carryHumanReviewHold(prior, { ...analysis, slug: show.slug || show.id, title: show.title,
    openingDate: show.openingDate, status: show.status, researchTrigger: trigger,
    researchedAt: at, model: GEMINI_PRO, requiresHumanReview: true,
    researchAttempts: (prior?.researchAttempts || 0) + 1 });
}

// Only keep explicitly cited figures tied to a source returned by grounding.
// No uncited estimates, self-citations, or model-written approval fields survive.
function citedAnalysis(answer, groundedUrls) {
  const out = { designation: 'TBD', confidence: 'low', sources: [], requiresHumanReview: true };
  for (const field of ['capitalization', 'weeklyRunningCost']) {
    const figure = answer?.[field];
    if (!figure || !Number.isFinite(figure.amount) || figure.amount <= 0
      || !['trade', 'sec', 'producer'].includes(figure.sourceType)
      || typeof figure.quote !== 'string' || !figure.quote.trim()
      || typeof figure.title !== 'string' || !figure.title.trim()
      || !groundedUrls.has(figure.url) || isSelfUrl(figure.url)) continue;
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
  const prompt = `Research the Broadway production ${JSON.stringify({ title: show.title, openingDate: show.openingDate, theater: show.venue, closingDate: show.closingDate })}.
Use Google Search to investigate capitalization and weekly running costs at this production's closing announcement or 90-day milestone. Search producer interviews, trade reporting and SEC filings. Verify the production and dates. Cite sources only, never infer a number. Exclude Broadway Scorecard and Reddit. Distinguish running costs (the nut) from break-even grosses or costs including royalties. Return JSON only: {"capitalization":null,"weeklyRunningCost":null}. Replace null only with {"amount":dollars,"url":"exact grounded source URL","title":"source title","quote":"short supporting quotation","date":"YYYY-MM-DD or null","sourceType":"producer|trade|sec"}.`;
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
  try { answer = JSON.parse(text.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '')); } catch { throw invalid(); }
  if (!answer || !Object.hasOwn(answer, 'capitalization') || !Object.hasOwn(answer, 'weeklyRunningCost')) throw invalid();
  const urls = new Set((candidate?.groundingMetadata?.groundingChunks || []).map(c => c.web?.uri).filter(u => /^https?:\/\//.test(u)));
  const analysis = citedAnalysis(answer, urls);
  for (const field of ['capitalization', 'weeklyRunningCost']) {
    if (answer[field] !== null && analysis[field] === undefined) throw invalid();
  }
  return { analysis, usage: { input_tokens: usage?.inputTokens || 0, output_tokens: usage?.outputTokens || 0 },
    cost, searchCount: candidate?.groundingMetadata?.webSearchQueries?.length || 0, status: 'completed', model: GEMINI_PRO };
}

module.exports = { isLifecycleTrigger, lifecycleCandidates, completeLifecycle, lifecyclePendingRow, citedAnalysis, researchLifecycle };
