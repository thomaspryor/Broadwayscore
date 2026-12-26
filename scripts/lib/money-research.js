'use strict';
/**
 * BRO-9171: event-triggered money research (free Codex first pass, OpenAI API on triggers).
 * Pure helpers: prompt, output parsing, pending-row building. scripts/money-research-codex.js runs `codex exec`.
 * Everything lands in data/commercial-pending-review.json, never straight on the site.
 */
const { sanitizeClaims } = require('./money-news');

// Triggers that justify spending the paid API on a show; everything else gets the free Codex pass only.
const API_TRIGGERS = new Set(['first-preview', 'month-after-opening', 'news-hit', 'quarterly']);
const isApiTrigger = (t) => API_TRIGGERS.has(String(t || '').replace(/:.*/, ''));

function buildResearchPrompt(show, entry) {
  const known = entry ? ['capitalization', 'weeklyRunningCost', 'recoupedWeeks'].filter(k => entry[k] != null).map(k => `${k}=${entry[k]}`).join(', ') : '';
  return `Research the money facts for the Broadway production "${show.title}"${show.venue ? ` at the ${show.venue}` : ''}${show.openingDate ? ` (opened ${show.openingDate})` : ''}.
Search the web (trade press, SEC EDGAR Form D filings, Broadway Journal, Playbill, NYT, Variety, Deadline).
Report only facts a named source states about THIS Broadway production: capitalization, weekly running cost, net loss, percent of investment returned, recoupment, closing date or extension, Form D totals.
Never infer. A projection ("expects to recoup") is kind "projection". ${known ? `Already on file: ${known}.` : ''}
Reply with ONLY one JSON object, no prose:
{"claims":[{"topic":"capitalization|runningCosts|losses|investorReturns|closingsExtensions|formD|recoupment","field":"capitalization|weeklyRunningCost|netLoss|investorReturnPct|closingDate|recouped","value":number|"YYYY-MM-DD"|true,"kind":"fact|projection","evidence":"short exact quote","sourceUrl":"https://...","sourceDate":"YYYY-MM-DD"}]}`;
}

/** Pull the JSON object out of a model's last message (it may wrap it in a code fence). */
function parseResearchOutput(text) {
  const s = String(text || '');
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1] : s;
  const a = body.indexOf('{'); const b = body.lastIndexOf('}');
  if (a < 0 || b <= a) return { claims: [] };
  try { const j = JSON.parse(body.slice(a, b + 1)); return { claims: Array.isArray(j.claims) ? j.claims : [] }; }
  catch { return { claims: [] }; }
}

/** Facts only, each with a real http(s) source, as one pending row (detectedBy keeps it off auto-apply). */
function buildResearchRow(rawClaims, { now, detectedBy = 'money-codex-research' } = {}) {
  const withUrl = (rawClaims || []).filter(c => c && /^https?:\/\//.test(String(c.sourceUrl || '')));
  const clean = sanitizeClaims(withUrl).filter(c => c.kind === 'fact');
  if (clean.length === 0) return null;
  const urlOf = (field, value) => {
    const raw = withUrl.find(c => c.field === field && c.value === value);
    return raw ? String(raw.sourceUrl) : null;
  };
  const claims = clean.map(c => ({ ...c, sourceUrl: urlOf(c.field, c.value) }));
  const row = { detectedBy, detectedAt: now, researchedAt: now, confidence: 'medium', moneyClaims: claims,
    sourceUrl: claims[0].sourceUrl, sourceHost: (() => { try { return new URL(claims[0].sourceUrl).hostname; } catch { return null; } })() };
  for (const c of claims) {
    if (c.field === 'capitalization' && row.capitalization == null) { row.capitalization = c.value; row.capitalizationSource = c.sourceUrl; }
    if (c.field === 'weeklyRunningCost' && row.weeklyRunningCost == null) { row.weeklyRunningCost = c.value; row.weeklyRunningCostSource = c.sourceUrl; }
  }
  return row;
}

module.exports = { buildResearchPrompt, parseResearchOutput, buildResearchRow, isApiTrigger, API_TRIGGERS };
