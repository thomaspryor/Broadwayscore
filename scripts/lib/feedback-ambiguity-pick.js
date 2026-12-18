'use strict';
/**
 * A reader's show request whose title matches several productions, settled by a model (BRO-9550; owner
 * rule 2026-12-15: nothing waits for a person). The pure router (content-request-routing.js) never
 * guesses between same-title productions: owner-recorded cases (#1190, the two Lears) show a guess
 * closes the wrong ask. Those rows used to park as needs-review for a person. Now Claude (the provider
 * the categorizer already sends feedback to, so no new party sees reader text) reads the message and the
 * candidate list (title, market, city, venue, dates, status) and names the one the reader means, or none.
 *   - a confident pick that is one of the candidates -> the router runs again with the other candidates
 *     left out, so its venue, other-production and already-live checks still apply to the pick;
 *   - "none", low confidence, or no readable answer -> the router's own result stands (the ask goes to
 *     the automatic proposal run and the reader reply draft, as before).
 * Nothing here prints the message text (CI logs are public to the repo).
 */

const MESSAGE_CHARS = 2000;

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
    'Reply with JSON only: {"pick":"<id>"|null,"confidence":"high"|"medium"|"low","reason":"<12 words>"}',
  ].join('\n');
}

function parsePick(text, candidateIds) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    const pick = j.pick == null ? null : String(j.pick);
    const confidence = String(j.confidence || '').toLowerCase();
    if (pick !== null && !candidateIds.includes(pick)) return null; // an id we did not offer is no answer
    return { pick, confidence: ['high', 'medium', 'low'].includes(confidence) ? confidence : 'low', reason: String(j.reason || '').slice(0, 120) };
  } catch {
    return null;
  }
}

/** The ambiguous unroutable action, if the router produced one. */
function ambiguousAction(actions) {
  return (actions || []).find((a) => a && a.kind === 'unroutable' && Array.isArray(a.candidateIds) && a.candidateIds.length > 1) || null;
}

/**
 * @param {object} p
 * @param {object[]} p.actions   the router's first result
 * @param {string} p.message
 * @param {string} p.show
 * @param {object[]} p.shows     the catalog the router used
 * @param {(shows: object[]) => object[]} p.replan  runs the router again over a catalog
 * @param {(prompt: string) => Promise<string>} p.ask  the model's text (throws on API failure)
 * @returns {Promise<{actions: object[], outcome: 'none'|'picked'|'kept', pick?: string, note: string}>}
 */
async function settleAmbiguousRequest({ actions, message, show, shows, replan, ask }) {
  const amb = ambiguousAction(actions);
  if (!amb) return { actions, outcome: 'none', note: '' };
  const ids = amb.candidateIds;
  const candidates = ids.map((id) => (shows || []).find((s) => s && s.id === id)).filter(Boolean);
  if (candidates.length < 2) return { actions, outcome: 'kept', note: 'candidates not in catalog' };
  let parsed = null;
  try { parsed = parsePick(await ask(buildPickPrompt({ message, show, candidates })), ids); } catch (e) {
    return { actions, outcome: 'kept', note: `model call failed: ${e.message}` };
  }
  if (!parsed) return { actions, outcome: 'kept', note: 'unreadable answer' };
  if (!parsed.pick || parsed.confidence !== 'high') return { actions, outcome: 'kept', note: `model: ${parsed.pick ? `${parsed.pick}, ${parsed.confidence}` : 'none of these'}` };
  const others = new Set(ids.filter((id) => id !== parsed.pick));
  const narrowed = (shows || []).filter((s) => !(s && others.has(s.id)));
  const again = replan(narrowed).map((a) => ({ ...a, pickedBy: 'model' }));
  if (ambiguousAction(again)) return { actions, outcome: 'kept', note: 'still ambiguous after the pick' };
  return { actions: again, outcome: 'picked', pick: parsed.pick, note: `model picked ${parsed.pick}` };
}

module.exports = { buildPickPrompt, parsePick, ambiguousAction, settleAmbiguousRequest };
