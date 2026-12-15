'use strict';
// Second researcher for gap shows (BRO-9171, owner 2026-12-14: "get data from as many sources as possible, even if
// there are some incorrect ones that you can catch"). After the OpenAI pass, Gemini with Google Search looks for the
// capitalization and weekly running cost the first pass did not find. Its figures carry their source URL and quote
// into the pending row, where the daily verified-only apply checks each one against the cited page before it can be
// published, so a wrong figure is thrown out there, not here.
//
// Unlike the lifecycle researcher (commercial-lifecycle-research.js), a figure is NOT required to cite one of the
// grounding chunk URLs: Gemini returns those as vertexaisearch redirect links (often none at all with a JSON answer),
// so that check dropped every figure and the call always ended "invalid" (3 of 3 live shows, 2026-12-14).
require('./llm-usage-install');
const { isSelfUrl } = require('./commercial-self-cite');
const { GEMINI_PRO } = require('./models');
const { extractUsage, estimateCostUsd } = require('./gemini-usage-ledger');

const FIELDS = ['capitalization', 'weeklyRunningCost'];
const SOURCE_TYPES = { trade: 'trade', sec: 'sec', producer: 'trade' };
// Grounding redirect links expire and name no publisher: never a citable source (the model sometimes copies one).
const isRedirectUrl = (url) => /^https?:\/\/vertexaisearch\.cloud\.google\.com\//i.test(url || '');

// Asked as a plain question, with the JSON block at the END. A prompt that opens with "return JSON only" makes the
// model answer from memory without searching (0 searches on 3 of 3 shows, 2026-12-14); this form searched 2-9
// times on each of the same shows.
function gapPrompt(show) {
  const where = [show.openingDate ? `opening ${show.openingDate}` : (show.previewsStartDate ? `previews from ${show.previewsStartDate}` : null), show.venue].filter(Boolean).join(', ');
  return `Search the web: what are the capitalization (total budget to mount it) and the weekly running cost of the Broadway production "${show.title}"${where ? ` (${where})` : ''}? Check trade press (Broadway Journal, Variety, Deadline, The New York Times, the New York Post, Playbill, Broadway News, Crain's, Forbes), producer and investor interviews and SEC Form D filings, and cite the source page for each figure. A Form D usually names a company, not the show (an LLC such as "Make Way Broadway LLC" for Wanted): find the producing company's name from an Equity audition notice, a producer announcement, or the legal pages of the show's official website (terms of use, privacy or cookie notice, contest rules, the copyright line in the footer); search EDGAR full-text search (efts.sec.gov) and Form D listing sites such as equityfiling.com for that name and for the lead producers' and general manager's names (cite the sec.gov filing itself for the figure: a listing site only helps find it), and give the page naming the company with the show as companyUrl. Code names are common (Celebrity Autobiography filed as "Can't Make This Stuff Up LLC", The Heart as "Mend The Living LLC"). Make sure it is this Broadway production, not a tour, the West End or an earlier run. Distinguish the running cost from break-even grosses. Columnists often report a weekly cost on insiders' word ("costs at least $1 million per week to run"): that counts as a stated figure; quote the sentence. Do not use Broadway Scorecard or Reddit as a source.

After your answer, end with one fenced json block: {"capitalization":null,"weeklyRunningCost":null}, replacing null with {"amount":dollars,"url":"source URL","title":"source title","quote":"short quotation from that source","date":"YYYY-MM-DD or null","sourceType":"producer|trade|sec","companyUrl":"for an SEC filing whose company name is not the show's: a page that names that company together with the show, else null"} only for a figure a source states.`;
}

function lastJsonBlock(text) {
  const blocks = [...String(text || '').matchAll(/```json\s*([\s\S]*?)```/gi)];
  return blocks.length ? JSON.parse(blocks[blocks.length - 1][1]) : JSON.parse(String(text || '').trim());
}

// Shape checks only: the URL is checked against the page later (verified-only apply).
function figuresFromAnswer(answer) {
  const out = { sources: [] };
  for (const field of FIELDS) {
    const raw = answer && answer[field];
    const f = raw && typeof raw === 'object' ? { ...raw, url: typeof raw.url === 'string' ? raw.url.trim() : raw.url } : raw;
    if (!f || !Number.isFinite(f.amount) || f.amount <= 0) continue;
    if (!Object.hasOwn(SOURCE_TYPES, f.sourceType)) continue;
    if (typeof f.quote !== 'string' || !f.quote.trim() || typeof f.title !== 'string' || !f.title.trim()) continue;
    if (typeof f.url !== 'string' || !/^https?:\/\//.test(f.url) || isSelfUrl(f.url) || isRedirectUrl(f.url)) continue;
    if (field === 'weeklyRunningCost' && (f.amount < 100000 || f.amount > 5000000)) continue;
    if (field === 'capitalization' && (f.amount < 500000 || f.amount > 100000000)) continue;
    out[field] = f.amount;
    out[`${field}Source`] = `${f.title}: "${f.quote.slice(0, 500)}" ${f.url}`;
    if (!out.sources.some(s => s.url === f.url)) {
      out.sources.push({ url: f.url, type: SOURCE_TYPES[f.sourceType], date: /^\d{4}-\d{2}-\d{2}$/.test(f.date || '') ? f.date : null });
    }
    // The page tying a Form D's company to the show (commercial-source-verify reads it as the link, BRO-9171).
    const company = typeof f.companyUrl === 'string' ? f.companyUrl.trim() : '';
    if (f.sourceType === 'sec' && /^https:\/\//.test(company) && !isSelfUrl(company) && !isRedirectUrl(company) && !out.sources.some(s => s.url === company)) {
      out.sources.push({ url: company, type: 'trade', date: null, linksFor: field });
    }
  }
  return out;
}

async function researchGapGemini(show, { fetchImpl = fetch, apiKey = process.env.GEMINI_API_KEY } = {}) {
  if (!apiKey) throw new Error('GEMINI_API_KEY is required for the second researcher');
  const response = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_PRO}:generateContent`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({ contents: [{ parts: [{ text: gapPrompt(show) }] }], tools: [{ google_search: {} }],
      generationConfig: { temperature: 0, maxOutputTokens: 8192 } }),
    signal: AbortSignal.timeout(180000),
  });
  if (!response.ok) throw new Error(`Gemini gap research HTTP ${response.status}`);
  const body = await response.json();
  const candidate = body.candidates?.[0];
  const usage = extractUsage(body);
  const cost = estimateCostUsd(GEMINI_PRO, usage?.inputTokens || 0, usage?.outputTokens || 0, { groundedCalls: 1 });
  if (cost == null) throw new Error('Missing Gemini pricing for gap research');
  const text = (candidate?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
  let answer;
  try { answer = lastJsonBlock(text); }
  catch { throw Object.assign(new Error('Gemini gap research returned no JSON'), { cost }); }
  const searchCount = candidate?.groundingMetadata?.webSearchQueries?.length || 0;
  if (!searchCount) throw Object.assign(new Error('Gemini gap research did not search'), { cost });
  return { figures: figuresFromAnswer(answer), cost, searchCount, model: GEMINI_PRO };
}

// Fills only what the first pass left empty; never overwrites a figure. Returns the merged analysis and the fields
// it filled. A null first pass with Gemini figures becomes a low-confidence TBD row: the verified-only apply ignores
// confidence and checks each figure against its page.
function mergeSecondResearcher(primary, figures, model) {
  const filled = FIELDS.filter(f => figures[f] != null && !(primary && primary[f] > 0));
  if (!filled.length) return { analysis: primary, filled };
  const base = primary ? { ...primary } : { designation: 'TBD', confidence: 'low', sources: [], notes: '' };
  const sources = Array.isArray(base.sources) ? [...base.sources] : [];
  for (const f of filled) {
    base[f] = figures[f];
    base[`${f}Source`] = figures[`${f}Source`];
    const url = (figures[`${f}Source`].match(/(https?:\/\/\S+)$/) || [])[1];
    for (const src of figures.sources.filter(s => s.url === url || s.linksFor === f)) {
      if (!sources.some(s => s && s.url === src.url)) sources.push(src);
    }
  }
  base.sources = sources;
  // A figure from the second researcher has no confidence of its own: the row drops to low so only the page-checked
  // (verified-only) apply can publish it, never a confidence-only pass such as --min-confidence=high.
  base.confidence = 'low';
  base.secondResearcher = { model, filled };
  return { analysis: base, filled };
}

function needsSecondResearcher(analysis) {
  return !analysis || FIELDS.some(f => !(analysis[f] > 0));
}

module.exports = { isRedirectUrl, researchGapGemini, mergeSecondResearcher, needsSecondResearcher, figuresFromAnswer, gapPrompt, lastJsonBlock };
