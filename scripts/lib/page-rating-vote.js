'use strict';
/**
 * page-rating-vote.js (BRO-10182): which rating does this review page itself print for this show?
 *
 * Each model reads the cleaned page view (page-rating-view.js) and answers the same question. A rating is accepted
 * only when at least two models answered, every one of them names the same value, and the words or markup they point
 * to really are in the view. Anything else stores nothing: a missing star is cheap, a borrowed one is what readers see.
 */
const PROMPT_VERSION = 1;

function buildPrompt({ title, outlet, critic, view }) {
  return `You are reading one web page that carries a theatre review. Decide which rating, if any, THIS review itself prints for "${title}".

Outlet: ${outlet}${critic ? `\nCritic: ${critic}` : ''}

⟦...⟧ marks page markup that may draw a rating: an icon, an image, a bar filled to a percentage, a screen-reader label. Count filled icons only (names like "empty", "star-o", "grey", "open", "outline" are unfilled; "half" is a half).

Counts such as "(4 filled, 1 empty)" or "(×3)" were added by us and are correct; use them. Everything else is the page.

Report the critic's own rating for this show: stars (★★★, ****, icons), "4 out of 5", a letter grade, a score such as 8/10 or 80%, or a verdict line like "three stars". Report null when:
- the page prints no such rating;
- the rating belongs to another show, another article, a reader or audience rating, a venue, a film or an aggregate;
- it is a recommendation without a number ("Highly recommended", "Critic's Pick"), or a figure of speech ("a five-star cast", "if I gave stars");
- the page reviews several shows and you cannot tell which rating is this show's.

"scale" is what the rating is out of, ONLY if the page shows it (words, unfilled icons, "best 4"); otherwise null. ★★★ with no unfilled star has scale null.
"evidence" is copied exactly from the page below: the shortest run of characters that shows the rating.

Answer with JSON only: {"rating": <number, letter grade string, or null>, "scale": <number or null>, "evidence": "<verbatim>"}

${view}`;
}

const GRADE_RE = /^[A-F][+-]?$/;

/** @returns {{rating:(number|string|null), scale:(number|null), evidence:string}|null} null when unreadable */
function parseReply(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  let j;
  try { j = JSON.parse(m[0]); } catch { return null; }
  const evidence = typeof j.evidence === 'string' ? j.evidence : '';
  if (j.rating === null) return { rating: null, scale: null, evidence };
  let rating = j.rating;
  if (typeof rating === 'string') {
    const t = rating.trim().toUpperCase().replace(/[–−]/g, '-');
    if (GRADE_RE.test(t)) return { rating: t, scale: null, evidence };
    // "3 out of 5", "4/5": the number asked for, with its scale attached.
    const pair = t.match(/^(\d+(?:\.\d+)?)\s*(?:\/|OUT OF)\s*(\d+)(?:\s*STARS?)?$/);
    if (pair) return parseReply(JSON.stringify({ rating: Number(pair[1]), scale: Number(pair[2]), evidence }));
    rating = Number(t.replace(/%$/, ''));
  }
  if (typeof rating !== 'number' || !Number.isFinite(rating) || rating < 0) return null;
  const scale = Number.isFinite(Number(j.scale)) && Number(j.scale) > 0 ? Number(j.scale) : null;
  if (scale !== null && rating > scale) return null;
  return { rating, scale, evidence };
}

const flat = (s) => String(s || '').normalize('NFKC').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[\s\uFE0F]+/g, '').toLowerCase();

/** Is the quoted evidence really on the page? Whitespace and emoji variation marks are ignored. */
function evidenceOnPage(evidence, view) {
  const e = flat(evidence);
  // "A" is also the commonest first word of a sentence: it counts only alone on its line or after a label.
  if (e === 'a') return /(?:^|\n|⟧|\b(?:grade|rating|score|verdict)\W{0,4})[ \t]*A[ \t]*(?:\n|$|[.,;)|⟦])/i.test(String(view)) && /(?:^|[^A-Za-z])A(?![A-Za-z+-])/.test(String(view));
  if (/^[a-f][+-]?$/i.test(e)) return new RegExp(`(?:^|[^A-Za-z])${String(evidence).trim().replace('+', '\\+')}(?![A-Za-z+-])`).test(String(view)); // a letter grade, standing alone and in capitals
  return e.length >= 1 && flat(view).includes(e);
}

const WORDS = { 1: 'one', 2: 'two', 3: 'three', 4: 'four', 5: 'five', 6: 'six', 7: 'seven', 8: 'eight', 9: 'nine', 10: 'ten' };

/** Do the quoted characters themselves show this rating: its number, the number as a word, drawn marks, or the grade? */
function evidenceShows(rating, evidence, outletId) {
  const e = String(evidence || '').normalize('NFKC');
  if (typeof rating === 'string') {
    const { gradeIsPraise, gradesInLetters } = require('./star-reliability');
    if (!gradesInLetters(outletId) && gradeIsPraise(e, rating)) return false; // "A+ Revival" praises the show; at an outlet that grades in letters, "B+ Cabaret" is a mark
    const g = rating.replace(/[+-]/g, (c) => (c === '+' ? '\\+' : '[-–−]'));
    // A lone letter proves nothing ("a brilliant evening"); a bare grade must be the whole quote or follow a label.
    return new RegExp(`(?:^|[^A-Za-z])${g}(?![A-Za-z+–−-]${rating === 'A' ? '|\\s+[a-z]' : ''})`).test(e);
  }
  if (/⟦|\(×\d|[*●•]|\p{So}|(.)\1{2}/u.test(e)) return true; // drawn marks: stars, hearts, NNNN
  if (new RegExp(`(?<![\\d.])${String(rating).replace('.', '\\.')}(?:\\.0)?(?!\\d)`).test(e)) return /[a-z/%.]/i.test(e); // a bare "4" could be any number on the page
  const whole = WORDS[Math.floor(rating)];
  return !!whole && new RegExp(`\\b${whole}\\b`, 'i').test(e) || (rating % 1 === 0.5 && /½|half/i.test(e));
}

/**
 * @param {Array<object|null>} replies  parseReply() results; null = the model failed
 * @param {string} view
 * @param {string} [outletId]
 * @returns {{result:'rating'|'none'|'split'|'failed', rating?:(number|string), scale?:(number|null), evidence?:string}}
 *   none = every model says the page prints no rating (worth remembering); split = no agreement
 */
function decide(replies, view, outletId) {
  const ok = replies.filter(Boolean);
  if (ok.length < 2) return { result: 'failed' };
  if (ok.every((r) => r.rating === null)) return { result: 'none' };
  if (ok.some((r) => r.rating === null)) return { result: 'split' };
  if (new Set(ok.map((r) => String(r.rating))).size !== 1) return { result: 'split' };
  const scales = [...new Set(ok.map((r) => r.scale).filter((s) => s !== null))];
  if (scales.length > 1) return { result: 'split' };
  const seen = ok.find((r) => evidenceShows(r.rating, r.evidence, outletId) && evidenceOnPage(r.evidence, view));
  if (!seen) return { result: 'split' };
  return { result: 'rating', rating: ok[0].rating, scale: scales.length ? scales[0] : null, evidence: seen.evidence.slice(0, 160) };
}

module.exports = { PROMPT_VERSION, buildPrompt, parseReply, evidenceOnPage, evidenceShows, decide };
