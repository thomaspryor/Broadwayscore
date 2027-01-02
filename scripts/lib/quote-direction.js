'use strict';
// BRO-10473: does a pull quote say the opposite of the review's score?
// elf-2012 / New York Post (80): "The sluggish, saccharine-sweet adaptation ... didn't make you wish for a return
// ticket" was about the earlier staging; the review's point was the next sentence.
//
// Word lists only, tuned for precision: a quote is flagged only when it holds a clear verdict word of the wrong
// direction and NOTHING pointing the right way. A mixed or descriptive quote is never flagged, so most real
// mismatches with subtler wording pass. That is the intended trade.

// Scores in between are mixed reviews: either kind of sentence is a fair quote for them.
const POSITIVE_MIN = 75;
const NEGATIVE_MAX = 40;

// Verdicts on the work itself. Words that often describe a plot or a character (miserable, grim, bleak, awful,
// terrible, painful, tired, flat, weak, thin, bad) are left out on purpose.
const NEGATIVE_VERDICT = [
  'sluggish', 'tedious(?:ly)?', 'dull(?:ness)?', 'boring', 'lifeless', 'lackl?ust(?:er|re)', 'uninspired', 'unfunny',
  'witless', 'charmless', 'insufferabl[ey]', 'interminabl[ey]', 'turgid', 'leaden', 'dreary', 'clunky',
  'half[- ]baked', 'misfires?',
  'plodding', 'lumbering', 'stillborn', 'misses the mark', 'fizzles', '(?:is|are|was|feels|proves)(?: \\w+ly)? disappointing', 'disappoints', 'falls? flat', 'forgettable', 'mediocre',
  'underwhelm(?:s|ed|ing)', 'ham[- ]fisted', 'muddled', 'shapeless', 'dud', 'snoozefest',
  'fails? to (?:catch fire|take off|come to life|ignite|deliver|engage|convince|persuade|satisfy)',
  'never (?:quite |really )?(?:catches fire|takes off|comes to life|gels|ignites)',
  "(?:didn['’]t|doesn['’]t) make (?:you|me|us) wish",
];

// Anything that could be praise. Deliberately broad: one of these keeps a quote from being flagged as negative.
const ANY_PRAISE = [
  'good', 'great', 'best', 'better', 'fine(?:st|ly)?', 'well', 'brilliant\\w*', 'superb\\w*', 'terrific\\w*',
  'excellent', 'wonderful\\w*', 'marvel(?:l)?ous\\w*', 'magnificent\\w*', 'glorious\\w*', 'delight\\w*', 'thrill\\w*',
  'triumph\\w*', 'dazzl\\w*', 'stun(?:s|ned|ning|ningly)?', 'master\\w*', 'exhilarat\\w*', 'irresistibl[ey]',
  'sensational\\w*', 'sublime\\w*', 'breathtaking\\w*', 'beaut\\w*', 'charm(?:s|ed|ing|ingly|er)?', 'powerhouse\\w*', 'fun', 'funny',
  'funnier', 'hilari\\w*', 'joy\\w*', 'love\\w*', 'enjoy\\w*', 'entertain\\w*', 'compelling\\w*', 'gorgeous\\w*',
  'impress\\w*', 'engag(?:ed|ing|es)', 'captivat\\w*', 'enchant\\w*', 'treat', 'improve\\w*', 'powerful\\w*', 'moving',
  'moved', 'rich\\w*', 'vivid\\w*', 'smart\\w*', 'clever\\w*', 'witty', 'wit', 'fresh\\w*', 'vibrant\\w*',
  'electri\\w*', 'riveting\\w*', 'gripping\\w*', 'mesmer\\w*', 'spellbind\\w*', 'remarkabl[ey]', 'extraordinar\\w*',
  'exquisite\\w*', 'splendid\\w*', 'outstanding', 'perfect\\w*', 'amazing\\w*', 'astonish\\w*', 'pleas\\w*',
  'rewarding', 'worth\\w*', 'recommend\\w*', 'rare(?:ly)?', 'fascinat\\w*', 'unforgettabl[ey]', 'inspir(?:ed|ing|es)',
  'ravishing\\w*', 'overwhelming\\w*', 'radian\\w*', 'galvani\\w*', 'celebrat\\w*', 'alive', 'lively', 'energ\\w*', 'strong\\w*', 'stellar', 'superior', 'winning', 'wow', 'bravo', 'gem', 'magic\\w*',
  'spectacular\\w*', 'incandescent', 'luminous', 'tender\\w*', 'touching', 'heart\\w*', 'profound\\w*', 'deft\\w*',
  'confident\\w*', 'crisp\\w*', 'sharp\\w*', 'nimbl[ey]', 'elegant\\w*', 'affecting', 'haunting', 'unmissable',
  'must[- ]see', 'success\\w*', 'soar\\w*', 'shin(?:e|es|ing)', 'sparkl\\w*', 'glow\\w*', 'top[- ]notch', 'first[- ]rate',
];

// What the verdict word has to be about. Without one of these in the sentence, "boring" or "dreary" is usually a
// character, a theme or the reader's own day.
const WORK = '(?:show|production|musical|play|revival|adaptation|staging|evening|script|score|pac(?:e|ing)|plotting|piece|drama|comedy|version|act)';

// One of these makes a single criticism a caveat or a conditional rather than a pan ("occasionally sluggish",
// "could have been forgettable", "sluggish moments, but..."). Two separate criticisms still count.
const CAVEAT = [
  'but', 'though', 'although', 'yet', 'however', 'despite', 'while', 'whether', 'if', 'even', 'until', 'unless',
  'could', 'would', 'might', 'may', 'can', 'a little', 'a bit', 'slightly', 'somewhat', 'sometimes', 'occasional\\w*',
  'at times', 'only', 'except', 'quibbles?', 'forgiv\\w*',
];

// Strong praise said of the work itself: "a glorious production", "the show is superb". Praise for one part, or
// praise turned inside out ("an exquisite snooze", "spectacularly misfired", "Mamet's masterpiece"), does not match.
const PRAISE_ADJ = '(?:brilliant|superb|terrific|wonderful|marvel(?:l)?ous|magnificent|glorious|delightful|thrilling|triumphant|dazzling|stunning|masterful|exhilarating|irresistible|sensational|sublime|breathtaking|unmissable|unforgettable)';
const WORK_PRAISED = '(?:show|production|musical|play|revival|staging|evening)';
const PAN_PRAISE_RE = new RegExp(
  `\\b(?:an?|this is an?) (?:truly |utterly |absolutely )?${PRAISE_ADJ} (?:new )?${WORK_PRAISED}\\b(?! of)`
  + `|\\b(?:this|the) ${WORK_PRAISED} is (?:truly |utterly |absolutely |simply )?${PRAISE_ADJ}\\b`, 'i');

const words = (list, flags) => new RegExp(`(?<![\\w-])(?:${list.join('|')})(?![\\w-])`, flags);
const NEGATIVE_RE = words(NEGATIVE_VERDICT, 'gi');
const ANY_PRAISE_RE = words(ANY_PRAISE, 'i');
const CAVEAT_RE = words(CAVEAT, 'i');
const WORK_RE = new RegExp(`\\b${WORK}s?\\b`, 'i');
// Anything earlier in the sentence that turns the verdict word around or points it elsewhere: "never accuse him of
// being boring", "the least boring", "few will be disappointed", "lift you out of your dreary day".
const TURNED_AROUND_RE = /(?:\b(?:not|never|no|nor|nobody|nothing|hardly|rarely|seldom|few|least|less|previously|too|avoid\w*|refus\w*|gone|rescu\w*|without|doubt|anything but|far from|escape\w*|out of|(?<!didn['’]t make )your)\b|n['’]t\b(?! (?:bad enough|make)))/i;
const ANY_DOUBT_RE = /\b(?:but|though|although|yet|however|unfortunately|sadly|alas|if|should|could|would|not|never|no)\b|n['’]t\b/i;

// Praise by contrast: the criticism is aimed at an earlier staging, or at the material this one turns around.
const CONTRAST_RE = /\b(?:previous|earlier|prior|(?:19|20)\d\d) (?:productions?|revivals?|stagings?|versions?)\b|\btransforms?\b|\b(?:turn(?:s|ed|ing)?)\b[^.!?]*\binto\b/i;

// Praise words inside a pan: "a magnificent play, badly served", "somewhere inside this mess is a brilliant play".
const PAN_CONTEXT_RE = /\b(?:badly|dismal\w*|mess|disappoint\w*|expect\w*|somewhere|inside|wasted|here|poor\w*|deserv\w*|served)\b/i;

const sentences = (text) => text.split(/(?<=[.!?]["”’']?)\s+(?=["“‘']?[A-Z])/);

// Distinct pieces of criticism that survive the turned-around and about-the-work checks.
function criticisms(quote) {
  const found = [];
  for (const sentence of sentences(quote)) {
    if (!WORK_RE.test(sentence) || CONTRAST_RE.test(sentence)) continue;
    for (const m of sentence.matchAll(NEGATIVE_RE)) {
      if (!TURNED_AROUND_RE.test(sentence.slice(0, m.index))) found.push(m[0]);
    }
  }
  return found;
}

/**
 * @param {string} quote the quote as it would be displayed
 * @param {number} score the review's 0-100 score
 * @returns {null | {direction: 'negative-quote-on-positive-review'|'positive-quote-on-negative-review', word: string}}
 */
function quoteContradictsVerdict(quote, score) {
  if (typeof quote !== 'string' || typeof score !== 'number' || !Number.isFinite(score)) return null;
  if (score >= POSITIVE_MIN) {
    if (ANY_PRAISE_RE.test(quote)) return null;
    const found = criticisms(quote);
    if (!found.length || (found.length < 2 && CAVEAT_RE.test(quote))) return null;
    return { direction: 'negative-quote-on-positive-review', word: found[0] };
  }
  if (score <= NEGATIVE_MAX && !ANY_DOUBT_RE.test(quote) && !PAN_CONTEXT_RE.test(quote) && !quote.match(NEGATIVE_RE)) {
    const m = quote.match(PAN_PRAISE_RE);
    if (m) return { direction: 'positive-quote-on-negative-review', word: m[0] };
  }
  return null;
}

module.exports = { quoteContradictsVerdict, POSITIVE_MIN, NEGATIVE_MAX };
