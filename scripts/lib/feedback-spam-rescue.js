'use strict';
/**
 * Formshield spam-flagged feedback, settled by a model (BRO-9550; owner rule 2026-12-15: nothing waits
 * for a person). These used to open a "Feedback Digest" GitHub issue asking the owner to rescue real
 * messages by hand in Formspree. Now Claude (the provider the categorizer already sends feedback to, so
 * no new party sees reader text) reads each one:
 *   - "real" with high confidence -> rescued into the normal pipeline (categorized, routed; any reply is
 *     a draft to the owner, BRO-7693, so a wrong rescue never emails a spammer);
 *   - anything else -> treated as spam and marked processed;
 *   - no readable answer (API down) -> left unprocessed, so the next run asks again. Never a digest.
 * The prompt carries the message and the page it came from, never the submitter's email.
 * Nothing here prints the message text (CI logs are public to the repo).
 */

const MAX_PER_RUN = 10;
const MESSAGE_CHARS = 2000;

function buildPrompt(sub) {
  const message = String((sub && sub.message) || '').slice(0, MESSAGE_CHARS);
  const page = String((sub && (sub.show || sub.page || sub.pageUrl || sub.showName)) || '').slice(0, 200);
  const category = String((sub && sub.category) || '').slice(0, 60);
  return [
    'A theatre review site (Broadway Scorecard) has a reader feedback form. Its spam filter flagged the message below.',
    'Decide whether it is REAL feedback from a reader (a bug report, a correction, a missing show or review, praise, a',
    'feature idea, a question about the site or a show) or SPAM (ads, SEO or marketing pitches, link drops, crypto,',
    'gibberish, bot text, or anything unrelated to the site).',
    '',
    page ? `Page or show it was sent from: ${page}` : 'Page: unknown',
    category ? `Form category the sender picked: ${category}` : 'Form category: none',
    '--- message ---',
    message,
    '--- end ---',
    '',
    'Reply with JSON only: {"verdict":"real"|"spam","confidence":"high"|"medium"|"low","reason":"<10 words>"}',
  ].join('\n');
}

function parseReply(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    const verdict = String(j.verdict || '').toLowerCase();
    const confidence = String(j.confidence || '').toLowerCase();
    if (!['real', 'spam'].includes(verdict)) return null;
    return { verdict, confidence: ['high', 'medium', 'low'].includes(confidence) ? confidence : 'low', reason: String(j.reason || '').slice(0, 120) };
  } catch {
    return null;
  }
}

/** Rescue only on a confident "real"; an unreadable answer is not a verdict. */
function decide(parsed) {
  if (!parsed) return 'unsettled';
  return parsed.verdict === 'real' && parsed.confidence === 'high' ? 'rescue' : 'spam';
}

/**
 * @param {object[]} spamFlagged  Formspree submissions with _isSpam
 * @param {(prompt: string) => Promise<string>} ask  returns the model's text (throws on API failure)
 * @returns {Promise<{rescued: object[], spam: object[], unsettled: object[], log: string[]}>}
 */
async function settleSpamFlagged(spamFlagged, ask, { max = MAX_PER_RUN } = {}) {
  const rescued = [], spam = [], unsettled = [], log = [];
  const list = spamFlagged || [];
  for (let i = 0; i < list.length; i++) {
    const sub = list[i];
    if (i >= max) { unsettled.push(sub); continue; }
    let parsed = null;
    try { parsed = parseReply(await ask(buildPrompt(sub))); } catch (e) { log.push(`model call failed: ${e.message}`); }
    const outcome = decide(parsed);
    const id = (sub && (sub._id || sub.id || sub._date || sub.createdAt)) || `#${i + 1}`;
    log.push(`${id}: ${outcome}${parsed ? ` (${parsed.verdict}, ${parsed.confidence})` : ''}`);
    if (outcome === 'rescue') rescued.push({ ...sub, _isSpam: false, _rescuedFromSpam: true });
    else if (outcome === 'spam') spam.push(sub);
    else unsettled.push(sub);
  }
  return { rescued, spam, unsettled, log };
}

module.exports = { MAX_PER_RUN, buildPrompt, parseReply, decide, settleSpamFlagged };
