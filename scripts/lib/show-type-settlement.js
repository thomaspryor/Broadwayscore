'use strict';
/**
 * show-type-settlement.js (BRO-10182): is a show filed as a play really one? Pure rules for settle-show-types.js.
 *
 * Why: a type is guessed once at discovery ("play" when nothing says otherwise) and nothing compared it with a source
 * again. In Dec 2026, of 1,083 recent New York and London shows, two models reading our own synopsis and a web search
 * all agreed that 55 carried the wrong label: Martin Guerre and Texas in Paris filed as plays, stand-up sets, magic
 * shows and operas too. Two models alone disagreed with the web on a third of their picks, hence the third check.
 */
const KINDS = ['play', 'musical', 'opera', 'dance', 'standup', 'magic', 'concert', 'event', 'unsure'];
const SETTLED_CATEGORIES = new Set(['off-broadway', 'west-end', 'off-west-end']); // Broadway's type is IBDB's
const MIN_SYNOPSIS = 60;
// London files these under a genre pill; New York has only the EVENT type (scripts/lib/genre-classification.js).
const LONDON_GENRE = { dance: 'dance', magic: 'magic', standup: 'comedy', concert: 'concert' };
const RECENT_FROM = '2024-01-01';

function isTypeCandidate(show, mismatch = null) {
  // A source-backed sibling check is independent of the old synopsis-only eligibility rules (BRO-10466).
  // A person's data edit is final: no model vote reopens it (BRO-10182).
  if (show && mismatch?.show === show && mismatch.key && show.typeCheck?.result !== 'set by a data edit'
    && (mismatch.key !== show.typeCheck?.siblingKey || show.typeCheck?.siblingKind !== show.type)) return true;
  return !!show && SETTLED_CATEGORIES.has(show.category) && (show.type === 'play' || show.type === 'musical')
    && !show.genre && (!show.typeCheck || show.typeCheck.result === 'sibling check unresolved')
    && String(show.synopsis || '').length > MIN_SYNOPSIS
    && (show.status !== 'closed' || String(show.openingDate || '') >= RECENT_FROM);
}

const DEFINITIONS = 'play (scripted drama or comedy; solo plays, pantomimes and plays with some songs included), musical (songs tell the story; '
  + 'includes musical revues), opera, dance, standup (a comedian\'s stand-up set), magic, concert (gig, cabaret), '
  + 'event (immersive experience, circus, game, talk), unsure';

/** One prompt for a batch of shows, judged from the synopsis we hold. */
function buildTextPrompt(shows) {
  return `For each theatre listing choose what it is: ${DEFINITIONS}.\nJudge from the text only; if it does not clearly say, answer "unsure".\n`
    + shows.map((s, i) => `${i}. ${s.title} at ${s.venue || 'an unnamed venue'}. ${String(s.synopsis).slice(0, 500)}`).join('\n')
    + '\nReply ONLY with JSON: {"0":"play","1":"musical",...}';
}

function buildWebPrompt(show) {
  return `What kind of show is this one production: "${show.title}" at ${show.venue || 'an unnamed venue'}, ${String(show.openingDate || show.previewsStartDate || '').slice(0, 7)}? `
    + `How do the theatre, the producers and critics describe it? Choose one: ${DEFINITIONS}. Reply ONLY with JSON {"kind":"...","source":"url"}`;
}

const jsonIn = (text) => { const m = /\{[\s\S]*\}/.exec(String(text || '')); try { return m ? JSON.parse(m[0]) : null; } catch { return null; } };

/** Batch reply -> { index: kind } with unknown kinds dropped, or null. */
function parseTextReply(text) {
  const j = jsonIn(text);
  if (!j || typeof j !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(j)) if (KINDS.includes(v)) out[k] = v;
  return Object.keys(out).length ? out : null;
}

function parseWebReply(text) {
  const j = jsonIn(text);
  return j && KINDS.includes(j.kind) ? { kind: j.kind, source: typeof j.source === 'string' ? j.source.slice(0, 300) : null } : null;
}

/** What the models that answered all said (2+ of them), or null. */
function unanimous(kinds) {
  const said = kinds.filter(Boolean);
  return said.length >= 2 && said.every((k) => k === said[0]) ? said[0] : null;
}

/** Is moving a show of this type to this kind one we make at all? A musical only ever becomes a play: "rock opera",
 *  "dance musical" and concert revues are what the models get wrong (The Who's Tommy, Illinoise). */
const isMove = (type, kind) => !!kind && kind !== 'unsure' && kind !== type && (type === 'play' || kind === 'play');

/** @returns {{type?:string, genre?:string}} the fields to set for a confirmed kind */
function fieldsFor(show, kind) {
  if (kind === 'play' || kind === 'musical' || kind === 'opera') return { type: kind };
  const genre = /west-end$/.test(show.category || '') ? LONDON_GENRE[kind] : null;
  return genre ? { genre } : { type: 'special' };
}

module.exports = { isTypeCandidate, buildTextPrompt, buildWebPrompt, parseTextReply, parseWebReply, unanimous, isMove, fieldsFor };
