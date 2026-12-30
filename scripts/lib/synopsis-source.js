/**
 * Provenance stamp for shows.json `synopsis` (BRO-4856). BRO-4853 found 76 bad
 * synopses and could not trace where Fela! and The Great Society's came from
 * because nothing recorded the writer. Every script that writes
 * `show.synopsis` calls setSynopsis() so `synopsisSource` always travels with
 * the text.
 */
const { textHash } = require('./synopsis-identity');
const SYNOPSIS_SOURCES = ['show-score', 'todaytix', 'wikipedia', 'llm', 'manual', 'discovery', 'venue-page', 'listing', 'web-check'];
// 'listing': a regional listing site's own description of the production (theatreinchicago.com
// and its LA/DC sites, BRO-9410). Separate from 'discovery' so a bad batch can be found and rolled back.
// 'web-check': rewritten from the show's own pages after two lookups found the old text was another show's (BRO-10303).

// Markup a source page leaves in otherwise good copy (BRO-10025): "&mdash;",
// TodayTix's __bold__, an emptied pronunciation "()", "The Dog Show , actors".
const ENTITIES = { __proto__: null, mdash: '\u2014', ndash: '\u2013', amp: '&', nbsp: ' ', thinsp: ' ', hellip: '\u2026', quot: '"', apos: "'", lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201C', rdquo: '\u201D' };
function tidySynopsisText(text) {
  if (typeof text !== 'string') return text;
  return text
    .replace(/&([a-z]+);/gi, (m, name) => ENTITIES[name.toLowerCase()] ?? m)
    .replace(/&#0?39;/g, "'")
    .replace(/__/g, '')
    .replace(/[^\S\n]*\(\s*[,;]?\s*\)/g, '')
    .replace(/\(\s*[,;]\s*/g, '(')
    .replace(/(\p{L})[^\S\n]+([,;])(?=\s|$)/gu, '$1$2')
    .replace(/[^\S\n]{2,}/g, ' ')
    .trim();
}

/** Was this text already found to be about something else on this show's page? (settle-synopsis-identity.js) */
function isRejectedSynopsis(show, text) {
  const rejected = show && Array.isArray(show.synopsisRejected) ? show.synopsisRejected : [];
  return rejected.length > 0 && !!text && [text, tidySynopsisText(text)].some((t) => rejected.includes(textHash(t)));
}

function setSynopsis(show, text, source) {
  if (!SYNOPSIS_SOURCES.includes(source)) {
    throw new Error(`setSynopsis: unknown synopsis source "${source}" (expected one of ${SYNOPSIS_SOURCES.join(', ')})`);
  }
  // A text already settled as another show's must not come back from the source that supplied it (BRO-10303).
  // Writers learn of it earlier, from gateScrapedSynopsis; this is the last stop.
  if (source !== 'manual' && isRejectedSynopsis(show, text)) return show;
  show.synopsis = source === 'manual' ? text : tidySynopsisText(text);
  if (show.synopsis) show.synopsisSource = source;
  else delete show.synopsisSource;
  return show;
}

/** Clears the synopsis and its stamp together (never leave an orphan stamp). */
function clearSynopsis(show, value = '') {
  show.synopsis = value;
  delete show.synopsisSource;
  return show;
}

/**
 * Returns a problem string for an invalid stamp, else null. Unstamped rows are
 * allowed (legacy). A free-text note naming a BRO card ("hand-written ... (BRO-4884)")
 * is also allowed: 12 hand-written rows already carry one.
 */
function synopsisSourceProblem(show) {
  if (show.synopsisSource === undefined) return null;
  const v = show.synopsisSource;
  if (!SYNOPSIS_SOURCES.includes(v) && !(typeof v === 'string' && /\bBRO-\d+/.test(v))) {
    return `synopsisSource "${v}" is not one of ${SYNOPSIS_SOURCES.join(', ')} or a note citing a BRO card`;
  }
  if (!show.synopsis) return 'synopsisSource is set but synopsis is empty';
  return null;
}

module.exports = { isRejectedSynopsis, SYNOPSIS_SOURCES, tidySynopsisText, setSynopsis, clearSynopsis, synopsisSourceProblem };
