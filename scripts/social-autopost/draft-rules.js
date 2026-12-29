// Wording rules every AI-written social line must pass (ai-captions.js, about-line.js).

const BANNED = [
  [/[–—]|\s-\s|--/, 'a dash used as punctuation'],
  [/https?:|www\.|[#@]/i, 'a link, hashtag or handle'],
  [/\p{Extended_Pictographic}/u, 'an emoji'],
  [/["“”]/, 'a quotation mark (no quotes from reviews)'],
  [/\b(?:delve|robust|leverage|unlock|tapestry|realm|journey|landscape|navigate|deep dive|not just|moreover|furthermore|additionally|truly|genuinely|buckle up|game[- ]changer)\b/i, 'an AI-sounding word'],
  [/\bit'?s not\b[^.]{0,60}\bit'?s\b/i, 'the "it\'s not X, it\'s Y" construction'],
  [/\b(?:reviews|verdict|votes|results) (?:are|is) in\b/i, 'a stock opener ("the reviews are in")'],
  [/\bcritics we weight\b/i, '"critics we weight" (say top-tier critics)'],
  [/\bpapers?\b/i, '"paper" (not every top-tier outlet is a newspaper)'],
  [/\bperfect\b/i, '"perfect"'],
];

const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const ORDINALS = { dozen: 12, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10 };
const WORD_RE = new RegExp(`\\b(?:(${Object.keys(TENS).join('|')})(?:[- ](${ONES.slice(1, 10).join('|')}))?|(${ONES.join('|')})|(hundred)|(${Object.keys(ORDINALS).join('|')}))\\b`, 'gi');

/** Numbers written as words ("twenty-six", "nine", "second"), as digit strings. */
function wordNumbers(text) {
  // Idioms that carry no count.
  const t = String(text).replace(/\b(?:no one|one of|one another|a third|one third|in second place)\b/gi, ' ');
  const out = [];
  for (const m of t.matchAll(WORD_RE)) {
    if (m[1]) out.push(String(TENS[m[1].toLowerCase()] + (m[2] ? ONES.indexOf(m[2].toLowerCase()) : 0)));
    else if (m[3]) out.push(String(ONES.indexOf(m[3].toLowerCase())));
    else if (m[4]) out.push('100');
    else if (m[5]) out.push(String(ORDINALS[m[5].toLowerCase()]));
  }
  return out;
}

module.exports = { BANNED, wordNumbers };
