'use strict';
/**
 * Art check for CLOSED shows (BRO-10530). The weekly sweep only looked at live shows, so 358 closed
 * shows kept another show's or another staging's picture for months. Each week checks a fixed
 * share of them, so every closed show is looked at once a quarter inside the job's 75 minutes.
 *
 * The question differs from the live sweep's. An old title has many stagings, and the usual fault is a
 * later revival's poster on an older run, which the live prompt accepts on purpose. So this asks
 * "which staging is this?" and says what counts as the same one.
 */
const crypto = require('crypto');
const { confirmVerdict } = require('./live-art-audit');
const { foldDiacritics } = require('./title-match');
const { GEMINI_FLASH, GEMINI_PRO } = require('./models');

const CLOSED_SHARE_WEEKS = 13;
const WEEK_MS = 7 * 86400000;

/** Whole weeks since 1970-01-05, a Monday, so the share changes with the Monday run. */
function weekNumber(nowMs = Date.now()) {
  return Math.floor((nowMs - Date.UTC(1970, 0, 5)) / WEEK_MS);
}

/** The week (0 to weeks-1) a show is checked in. Fixed per id, so adding shows moves nobody. */
function shareOf(id, weeks = CLOSED_SHARE_WEEKS) {
  return parseInt(crypto.createHash('md5').update(String(id)).digest('hex').slice(0, 8), 16) % weeks;
}

/** Ids of the closed shows to check this week. */
function closedIdsForWeek(shows, { nowMs = Date.now(), weeks = CLOSED_SHARE_WEEKS } = {}) {
  const share = weekNumber(nowMs) % weeks;
  return new Set((shows || []).filter((s) => s && s.status === 'closed' && shareOf(s.id, weeks) === share).map((s) => s.id));
}

const names = (list, n) => (Array.isArray(list) ? list : []).map((c) => (typeof c === 'string' ? c : c && c.name)).filter(Boolean).slice(0, n).join(', ');
const titleKey = (t) => foldDiacritics(String(t || '')).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Other runs of the same title, as "Venue 1998-11" lines for the prompt. */
function otherRuns(show, shows) {
  const key = titleKey(show.title);
  return (shows || []).filter((o) => o && o.id !== show.id && titleKey(o.title) === key)
    .slice(0, 8).map((o) => `${o.venue || '?'} ${String(o.openingDate || '').slice(0, 7)}`.trim());
}

function buildStagingPrompt(show, runs = []) {
  const cast = names(show.cast, 8);
  const team = names(show.creativeTeam, 6);
  return `A theatre site files this picture as the art for "${show.title}", ${show.venue || 'venue unknown'}, ${show.openingDate || '?'} to ${show.closingDate || '?'}.${cast ? ` Cast: ${cast}.` : ''}${team ? ` Creatives: ${team}.` : ''}${runs.length ? ` Other runs of this title: ${runs.join('; ')}.` : ''}
Art from a later or earlier staging, a book cover, or another show is often filed by mistake. Judge from printed names, dates and theatres, recognisable actors, and design style (glossy digital compositing points to after 2000).
Theatres get renamed (the 46th Street is now the Richard Rodgers, the Cort is the James Earl Jones). Tours, tryouts, transfers and returns of the same staging share art, a cast list may be incomplete, and a Playbill cover, title page or production photo of this staging is fine. All of those are "right".
"wrong-staging": clearly a different company's or director's staging of the work. "wrong-work": a different show, film, book or script cover, stock picture, venue picture or event. "unsure" when nothing settles it.
JSON only: {"verdict":"right|wrong-staging|wrong-work|unsure","why":"short"}`;
}

// A cheap model screens every file, a stronger one settles what it flags. On the 568 wrong files replaced in
// BRO-10530 and their 568 replacements: screen 350 caught / 18 false, both 317 (238 of 357 shows) / 7 false.
const LOOK_MODELS = [GEMINI_FLASH, GEMINI_PRO];

const VERDICT_KINDS = { 'wrong-work': 'wrong_show', 'wrong-staging': 'other_production', right: null, unsure: 'unsure' };

/** Model answer to an audit row kind: null only when the art is right, 'unsure' when unsettled, an error when unreadable. */
function classifyStaging(text) {
  let o;
  try { o = JSON.parse(String(text || '').replace(/```(?:json)?/g, '').trim()); } catch { o = null; }
  if (!o || !Object.prototype.hasOwnProperty.call(VERDICT_KINDS, o.verdict)) return { kind: 'error', errored: true, why: 'unreadable answer' };
  const kind = VERDICT_KINDS[o.verdict];
  return kind ? { kind, errored: false, why: String(o.why || '') } : null;
}

const clients = new Map();
/** One look at one picture. Never throws: a failed call is an errored row, not a flag. */
async function lookAtStaging(bytes, mimeType, show, runs, { rateLimiter = null, attempts = 3, look = 1 } = {}) {
  const name = LOOK_MODELS[look - 1];
  if (!clients.has(name)) {
    require('./llm-usage-install'); // spend meter, before the client is built (BRO-5043)
    const { GoogleGenerativeAI } = require('@google/generative-ai');
    clients.set(name, new GoogleGenerativeAI(process.env.GEMINI_API_KEY).getGenerativeModel({
      model: name,
      generationConfig: { temperature: 0, maxOutputTokens: 3000, responseMimeType: 'application/json', thinkingConfig: { thinkingLevel: 'low' } },
    }));
  }
  let why = '';
  for (let k = 0; k < attempts; k++) {
    try {
      if (rateLimiter) await rateLimiter.wait();
      const r = await clients.get(name).generateContent([{ text: buildStagingPrompt(show, runs) }, { inlineData: { mimeType, data: bytes.toString('base64') } }]);
      const got = classifyStaging(r.response.text());
      if (!got || !got.errored) return got;
      why = got.why;
    } catch (e) { why = e.message; }
    await new Promise((r) => setTimeout(r, 1500 * 2 ** k));
  }
  return { kind: 'error', errored: true, why };
}

/**
 * Both looks at one picture, as { row, unconfirmed }. `ask(n)` resolves to a classifyStaging() value.
 * A flag needs both models, and a failed second look is an error, never a flag. A show the open alert names
 * (`open`) is cleared only by the stronger model saying "right": the screen misses about 4 wrong files in 10,
 * so its silence proves nothing about a show already reported.
 */
async function judgeStaging(ask, { open = false } = {}) {
  const flagged = (v) => Boolean(v) && !v.errored && v.kind !== 'unsure';
  const first = await ask(1);
  if (first && first.errored) return { row: first, unconfirmed: false };
  if (!flagged(first) && !open) return { row: null, unconfirmed: false };
  const second = await ask(2);
  if (second && second.errored) return { row: second, unconfirmed: false };
  if (!flagged(second)) return { row: null, unconfirmed: flagged(first) || Boolean(second) };
  return { row: flagged(first) ? confirmVerdict(first, second) : second, unconfirmed: false };
}

module.exports = { judgeStaging, LOOK_MODELS, CLOSED_SHARE_WEEKS, weekNumber, shareOf, closedIdsForWeek, otherRuns, buildStagingPrompt, classifyStaging, lookAtStaging };
