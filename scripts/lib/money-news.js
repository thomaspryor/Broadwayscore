/**
 * Money-news watch (BRO-9171). Widens the hourly trade-press poller from
 * "did it recoup" to every money topic: capitalization, running costs, losses,
 * investor returns, extensions and closings, Form D filings.
 *
 * Pure helpers, no I/O except the injectable LLM call. Used by
 * scripts/poll-trade-press-rss.js. The poller used to need the show title in
 * the HEADLINE; a story headed "Why one Tony winner keeps losing money" never
 * named its show there. Here the show is matched against the article BODY.
 *
 * A claim found here never reaches the site directly. It becomes a pending row
 * (detectedBy 'money-news-watch', not on the auto-apply allowlist) that the
 * daily verified pass confirms against the cited page, and it queues a
 * 'news-hit' research trigger for the show.
 */

const https = require('https');
require('./llm-usage-install'); // LLM spend meter: before any client is built (BRO-5043)
const MODELS = require('./models');
const { titleMatchesShow } = require('./rss-discovery');
const { extractArticleText } = require('./recoupment-classify');

// One regex per topic so the log says why an item passed the prefilter.
const MONEY_TOPICS = Object.freeze({
  recoupment: /recoup(ed|ment|s)?|earned back|paid back (its|their) investors/i,
  capitalization: /capitali[sz]ation|capitali[sz]ed at|raised \$?[\d.,]+\s?(m|million)|budget of \$?[\d.,]+|\$[\d.,]+\s?(m|million)\s+(budget|raise|musical|play)|investors?\b.{0,40}\$[\d.,]+/i,
  runningCosts: /(weekly|running|operating) (costs?|expenses|nut)\b|break[- ]?even|\bnut\b/i,
  losses: /\b(losing money|lost \$?[\d.,]+|net loss|in the red|unrecouped|never recoup|failed to recoup|will not recoup|won't recoup)\b/i,
  investorReturns: /investors? (got|received|were paid|get back|saw)|return(ed)? to investors|(\d+)\s?%\s+(return|of (their|its) (investment|capitali[sz]ation))|distribut(ed|ion) to investors/i,
  closingsExtensions: /\bextend(s|ed|ing)?\b.{0,30}\b(through|until|to)\b|\bposts? (a )?closing\b|\bwill close\b|\bset to close\b|\bfinal (performance|week)\b|extends for/i,
  formD: /form d\b|sec filing|filed with the sec/i,
});

/** Names of the money topics a piece of text trips (empty array = not money news). */
function moneyTopicsIn(text) {
  const s = String(text || '');
  return Object.entries(MONEY_TOPICS).filter(([, re]) => re.test(s)).map(([k]) => k);
}

function isMoneyText(text) { return moneyTopicsIn(text).length > 0; }

/**
 * Which candidate shows does this article body name? Billed title only
 * (pressNames:false), same rule the title matcher uses, but run against the
 * body so a headline that never names the show still matches. Capped so a
 * roundup that names 20 shows cannot fan out 20 LLM calls.
 */
function mentionCount(text, title) {
  const esc = String(title).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return (String(text).match(new RegExp(`(?<![A-Za-z0-9])${esc}(?![A-Za-z0-9])`, 'gi')) || []).length;
}

/**
 * Candidates are ranked by how often the body names them and must be named at
 * least `minMentions` times: a sidebar link to another show ("The Last Five
 * Years") must not become the subject of a Mincemeat story.
 */
function showsNamedInText(text, candidates, { max = 3, minMentions = 2 } = {}) {
  const hay = String(text || '');
  const hits = [];
  for (const show of candidates) {
    if (!show || !show.title) continue;
    if (!titleMatchesShow(hay, show.title, { pressNames: false })) continue;
    const n = mentionCount(hay, show.title);
    if (n >= minMentions) hits.push({ show, n });
  }
  return hits.sort((a, b) => b.n - a.n).slice(0, max).map(h => h.show);
}

/**
 * Google News RSS search URL for one show. Used as an extra per-show feed
 * (running and upcoming shows). Items link to news.google.com redirects, so the
 * poller classifies these from title and snippet and treats a money hit as a
 * research trigger instead of fetching the page.
 */
function googleNewsFeedUrl(show, { when = '2d' } = {}) {
  const q = `"${show.title}" Broadway (capitalization OR recoup OR "weekly costs" OR losses OR investors OR extends OR closing) when:${when}`;
  return `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`;
}

/** Strip a trailing " - Outlet" Google News appends to titles. */
function splitGoogleNewsTitle(title) {
  const m = String(title || '').match(/^(.*) - ([^-]{2,60})$/);
  return m ? { headline: m[1].trim(), outlet: m[2].trim() } : { headline: String(title || '').trim(), outlet: null };
}

const FIELDS = ['capitalization', 'weeklyRunningCost', 'netLoss', 'investorReturnPct', 'closingDate', 'recouped'];
// Plausibility floors for a Broadway run. A ticket price ("must average about $146") is not a weekly cost.
const FLOORS = Object.freeze({ capitalization: 500_000, weeklyRunningCost: 100_000, netLoss: 100_000 });

function buildMoneyPrompt(showTitle, url, text, show) {
  const prod = show && show.venue ? ` (Broadway, ${show.venue}${show.openingDate ? `, opened ${show.openingDate}` : ''})` : '';
  return `You extract money facts about ONE Broadway production from a trade-press article.

Show: "${showTitle}"${prod}
Article URL: ${url}
Article text (truncated):
"""
${text}
"""

Return only facts the article states about THIS production's Broadway run (not a tour, West End, Off-Broadway, or an earlier revival).
Topics: capitalization (amount raised / budget), weekly running cost, net loss or profit, investor return (percent of capital paid back, or recouped), closing date or extension, SEC Form D.
Never infer. A projection ("expects to recoup") is a claim with kind "projection", not a fact.

Respond with one JSON object:
{
  "claims": [
    { "topic": "capitalization|runningCosts|losses|investorReturns|closingsExtensions|formD|recoupment",
      "field": "capitalization|weeklyRunningCost|netLoss|investorReturnPct|closingDate|recouped",
      "value": number | "YYYY-MM-DD" | true | null,
      "kind": "fact" | "projection",
      "evidence": "short exact quote" }
  ],
  "articleDate": "YYYY-MM-DD" | null,
  "productionMatch": "exact" | "different-production" | "unclear",
  "confidence": "high" | "medium" | "low"
}
If there is no such fact, return {"claims": [], "productionMatch": "unclear", "confidence": "low", "articleDate": null}.`;
}

function callOpenAI(prompt, apiKey, model = MODELS.GPT4O) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      model, temperature: 0, max_tokens: 700,
      messages: [{ role: 'user', content: prompt }],
      response_format: { type: 'json_object' },
    });
    const req = https.request({
      hostname: 'api.openai.com', path: '/v1/chat/completions', method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('error', reject);
      res.on('end', () => {
        try {
          const j = JSON.parse(data);
          if (j.error) return reject(new Error(j.error.message));
          resolve(j.choices[0].message.content);
        } catch (e) { reject(e); }
      });
    });
    req.setTimeout(120000, () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.write(body); req.end();
  });
}

/** Keep only well-formed claims whose field is one we know how to store. */
function sanitizeClaims(claims) {
  const out = [];
  for (const c of Array.isArray(claims) ? claims : []) {
    if (!c || !FIELDS.includes(c.field)) continue;
    if (c.field === 'closingDate' && !/^\d{4}-\d{2}-\d{2}$/.test(String(c.value || ''))) continue;
    if (['capitalization', 'weeklyRunningCost', 'netLoss', 'investorReturnPct'].includes(c.field)
      && !(typeof c.value === 'number' && Number.isFinite(c.value) && c.value > 0)) continue;
    if (c.field === 'recouped' && c.value !== true) continue;
    if (FLOORS[c.field] && c.value < FLOORS[c.field]) continue;
    if (c.field === 'investorReturnPct' && c.value > 300) continue;
    out.push({
      topic: String(c.topic || ''), field: c.field, value: c.value,
      kind: c.kind === 'projection' ? 'projection' : 'fact',
      evidence: String(c.evidence || '').slice(0, 300),
    });
  }
  return out;
}

/**
 * Classify one article for money claims about one show.
 * @returns {Promise<{claims, articleDate, productionMatch, confidence, reason?}>}
 */
async function classifyMoneyArticle(showTitle, url, html, opts = {}) {
  const text = extractArticleText(html);
  if (text.length < 200) return { claims: [], confidence: 'low', productionMatch: 'unclear', reason: 'article body too short or unfetched' };
  const prompt = buildMoneyPrompt(showTitle, url, text, opts.show || null);
  const apiKey = opts.apiKey || process.env.OPENAI_API_KEY;
  const openaiFn = opts.openaiFn || ((p) => callOpenAI(p, apiKey));
  let v;
  try { v = JSON.parse(await openaiFn(prompt)); }
  catch (e) { return { claims: [], confidence: 'low', productionMatch: 'unclear', reason: `LLM error: ${e.message}` }; }
  return {
    claims: sanitizeClaims(v.claims),
    articleDate: v.articleDate || null,
    productionMatch: ['exact', 'different-production', 'unclear'].includes(v.productionMatch) ? v.productionMatch : 'unclear',
    confidence: ['high', 'medium', 'low'].includes(v.confidence) ? v.confidence : 'low',
  };
}

/**
 * Build the pending-review row for a verified-shape money verdict, or null.
 * Only 'fact' claims on an exact production at medium+ confidence are kept.
 * Figures go in the existing pending fields (capitalization, weeklyRunningCost)
 * so the daily verified pass (apply-commercial-pending --verified-only) checks
 * them against the cited page. Other topics ride in moneyClaims for the
 * research trigger and the speed report.
 */
function buildMoneyPendingRow(verdict, { url, host, headline, now }) {
  if (!verdict || verdict.productionMatch !== 'exact' || verdict.confidence === 'low') return null;
  const facts = (verdict.claims || []).filter(c => c.kind === 'fact');
  if (facts.length === 0) return null;
  const row = {
    detectedBy: 'money-news-watch',
    detectedAt: now,
    researchedAt: now,
    confidence: verdict.confidence,
    sourceHost: host,
    sourceUrl: url,
    sourceHeadline: headline || null,
    sourceDate: verdict.articleDate || null,
    moneyClaims: facts,
  };
  for (const c of facts) {
    if (c.field === 'capitalization' && row.capitalization == null) { row.capitalization = c.value; row.capitalizationSource = url; }
    if (c.field === 'weeklyRunningCost' && row.weeklyRunningCost == null) { row.weeklyRunningCost = c.value; row.weeklyRunningCostSource = url; }
  }
  return row;
}

module.exports = {
  MONEY_TOPICS, moneyTopicsIn, isMoneyText, showsNamedInText,
  googleNewsFeedUrl, splitGoogleNewsTitle,
  buildMoneyPrompt, sanitizeClaims, classifyMoneyArticle, buildMoneyPendingRow,
};
