'use strict';
/**
 * A reader's show request whose title matches several productions, settled by a model (BRO-9550; owner
 * rule 2026-12-15: nothing waits for a person). The pure router (content-request-routing.js) never
 * guesses between same-title productions: owner-recorded cases (#1190, the two Lears) show a guess
 * closes the wrong ask. Those rows used to park as needs-review for a person. Now Claude (the provider
 * the categorizer already sends feedback to, so no new party sees reader text) reads the message and the
 * candidate list (title, market, city, venue, dates, status) and names the one the reader means, or none.
 *   - a confident pick that is one of the candidates AND quotes words from the message that tell it apart
 *     (not just the shared title) -> the router runs again with that id as a tie-break (pickedShowIds).
 *     The full catalog stays, so its venue, other-production and already-live checks still apply;
 *   - "none", low confidence, no such quote, or no readable answer -> the router's own result stands for
 *     that title (the ask goes to the automatic proposal run and the reader reply draft, as before).
 * Each ambiguous title in a message gets its own question (at most MAX_PICKS).
 * Nothing here prints the message text (CI logs are public to the repo).
 */

const MESSAGE_CHARS = 2000;
const MAX_PICKS = 3;

function describeCandidate(s) {
  const bits = [s.category, s.city, s.venue, s.status];
  if (s.openingDate) bits.push(`opened ${String(s.openingDate).slice(0, 10)}`);
  if (s.closingDate) bits.push(`closed ${String(s.closingDate).slice(0, 10)}`);
  return `- id ${s.id}: "${s.title}" (${bits.filter(Boolean).join(', ')})`;
}

function buildPickPrompt({ message, show, candidates }) {
  return [
    'A reader of a theatre review site (Broadway Scorecard) sent the request below. Its show title matches more',
    'than one production in the site catalog. Decide which ONE production the reader means, using only what the',
    'message and the form field say (a city, venue, year, cast, "the revival", "the new one", "the tour").',
    'If the message does not say enough to tell, or the reader means a production not in this list, answer null.',
    '',
    `Show field on the form: ${String(show || '').slice(0, 200) || 'empty'}`,
    '--- message ---',
    String(message || '').slice(0, MESSAGE_CHARS),
    '--- end ---',
    '',
    'Productions with that title:',
    ...candidates.map(describeCandidate),
    '',
    'If you pick one, "evidence" must be words copied exactly from the message or show field that point to it',
    '(not the show title itself).',
    'Reply with JSON only: {"pick":"<id>"|null,"confidence":"high"|"medium"|"low","evidence":"<exact words>"}',
  ].join('\n');
}

function parsePick(text, candidateIds) {
  // The last JSON object in the reply: a message that embeds its own JSON cannot win by coming first.
  const objs = String(text || '').match(/\{[^{}]*\}/g) || [];
  for (let i = objs.length - 1; i >= 0; i--) {
    let j;
    try { j = JSON.parse(objs[i]); } catch { continue; }
    if (!j || !Object.prototype.hasOwnProperty.call(j, 'pick')) continue;
    const pick = j.pick == null ? null : String(j.pick);
    const confidence = String(j.confidence || '').toLowerCase();
    if (pick !== null && !candidateIds.includes(pick)) return null; // an id we did not offer is no answer
    return { pick, confidence: ['high', 'medium', 'low'].includes(confidence) ? confidence : 'low', evidence: String(j.evidence || '').slice(0, 200) };
  }
  return null;
}

const norm = (t) => String(t || '').toLowerCase().replace(/\s+/g, ' ').trim();

/** The quoted evidence must be in what the reader wrote and say more than the title every candidate shares. */
function evidenceHolds(evidence, { message, show, candidates }) {
  const e = norm(evidence);
  if (e.length < 3) return false;
  if (!norm(`${message || ''} \n ${show || ''}`).includes(e)) return false;
  return !candidates.some((c) => norm(c.title).includes(e));
}

/** The router's ambiguous unroutable actions (one per same-title candidate set). */
function ambiguousActions(actions) {
  return (actions || []).filter((a) => a && a.kind === 'unroutable' && Array.isArray(a.candidateIds) && a.candidateIds.length > 1);
}

/**
 * @param {object} p
 * @param {object[]} p.actions   the router's first result
 * @param {string} p.message
 * @param {string} p.show
 * @param {object[]} p.shows     the catalog the router used
 * @param {(pickedShowIds: string[]) => object[]} p.replan  runs the router again with those tie-breaks
 * @param {(prompt: string) => Promise<string>} p.ask  the model's text (throws on API failure)
 * @returns {Promise<{actions: object[], outcome: 'none'|'picked'|'kept', picks: string[], notes: string[]}>}
 */
async function settleAmbiguousRequest({ actions, message, show, shows, replan, ask }) {
  const ambiguous = ambiguousActions(actions);
  if (!ambiguous.length) return { actions, outcome: 'none', picks: [], notes: [] };
  const picks = [], notes = [];
  for (const amb of ambiguous.slice(0, MAX_PICKS)) {
    const ids = amb.candidateIds;
    const candidates = ids.map((id) => (shows || []).find((s) => s && s.id === id)).filter(Boolean);
    if (candidates.length < 2) { notes.push('candidates not in catalog'); continue; }
    let parsed = null;
    try { parsed = parsePick(await ask(buildPickPrompt({ message, show, candidates })), ids); } catch (e) {
      notes.push(`model call failed: ${e.message}`); continue;
    }
    if (!parsed) { notes.push('unreadable answer'); continue; }
    if (!parsed.pick || parsed.confidence !== 'high') { notes.push(`model: ${parsed.pick ? `${parsed.pick}, ${parsed.confidence}` : 'none of these'}`); continue; }
    if (!evidenceHolds(parsed.evidence, { message, show, candidates })) { notes.push(`model picked ${parsed.pick} without words from the message that tell it apart`); continue; }
    picks.push(parsed.pick);
    notes.push(`model picked ${parsed.pick}`);
  }
  if (!picks.length) return { actions, outcome: 'kept', picks, notes };
  return { actions: replan(picks), outcome: 'picked', picks, notes };
}

module.exports = { MAX_PICKS, buildPickPrompt, parsePick, evidenceHolds, ambiguousActions, settleAmbiguousRequest };
