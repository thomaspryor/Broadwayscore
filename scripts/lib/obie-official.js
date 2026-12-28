/**
 * Parser for obieawards.com, the Obie Awards' own record of every ceremony since 1956.
 *
 * Each year page lists winners as
 *   <li data-award-title="Performance"><h4 class="winner-name">…</h4><h4 class="piece-title">…</h4>
 * Obies are given without nominees, and the piece title is free text: it can carry the
 * theatre in brackets, the craft ("Sound Design, Dana H."), or several shows at once.
 */
const { JSDOM } = require('jsdom');

const yearUrl = (year) => `https://www.obieawards.com/events/${Math.floor(year / 10) * 10}s/year-${String(year % 100).padStart(2, '0')}/`;

/** Our category for an award title, or null for grants, juries and career honors. */
function obieCategory(raw) {
  const c = String(raw || '').toLowerCase().trim();
  if (/grant|commit|judge|host|presenter|performers|wetzsteon|feingold|jenness|lifetime|institutional|sustained|20-year|catagor|workshop|promising/.test(c)) return null;
  if (/special .*citation/.test(c)) return 'Special Citation';
  if (/foreign play/.test(c)) return 'Best Foreign Play';
  if (/musical theat|^best musical/.test(c)) return 'Best New Musical';
  if (/best .*\bplay\b|best new american theat|outstanding new play|best (new )?theat(er|re) piece/.test(c)) return 'Best New American Play';
  if (/playwr|distinguished plays|^author/.test(c)) return 'Best Playwriting';
  if (/fight direction/.test(c)) return 'Best Design';
  if (/choreograph|music|compos|lyrics/.test(c) && !/^design|direct(or|ing), musical/.test(c)) return 'Best Music';
  if (/direct/.test(c)) return 'Best Direction';
  if (/perform|ensemble|act(or|ress)/.test(c)) return 'Best Performance';
  if (/design|\bsets?\b|light|costume|sound|projection|visual/.test(c)) return 'Best Design';
  return null;
}

/** Titles that name several shows with no brackets to tell them apart, since 1975. */
const SEVERAL_SHOWS = new Set([
  'Faust and Some Men', 'Circle Mirror Transformation, The Aliens', 'Circle Mirror Transformation and The Aliens',
  'In the Wake, Go Back to Where You Are', 'THE CHRISTIANS and RED SPEEDO', 'Texts for Nothing and Saved',
  'War of the Worlds, Resident Alien, Race, I Will Bear Witness', 'Mother Courage and Coriolanus',
  'Othello and Split', 'Mother Courage and The Michigan', 'FOB and The Dance and the Railroad',
  'Forty Deuce and Poor Little Lambs', "Chucky's Hunch, Birdbath, and Crossing the Crab Nebula",
  "A Midsummer Night's Dream and Painting Churches", 'The Vampires and All Night Long', 'The Danube, Sarita, Mud',
  'Ohio Impromptu, What Where, Catastrophe, Pocket', 'Through the Leaves, Mensch Meier',
  'Henry V, The Foreigner and Digby', 'Bad Penny, Crowbar, and Terminal Hip',
  'The Loman Family Picnic and When She Danced', 'Mountain Language and The Birthday Party',
  'Merrily We Roll Along & Two Gentlemen Of Verona', 'The Naked Truth, Missing Persons & A Cheever Evening',
  'Troya De America and La Dama Duende', 'Pearls For Pigs and Benita Canova', 'On the Town and From Above',
  'Therese Raquin and Misalliance',
  'On Sugarland, Black No More, Wedding Band, Corsicana, Soft, What to Send Up When It Goes Down',
]);
/** "FOB" + "The Dance and the Railroad": the one whose second title has its own "and". */
const SPLITS = { 'FOB and The Dance and the Railroad': ['FOB', 'The Dance and the Railroad'] };

const CRAFT = /^(?:(?:(?:set|scenic|costume|lighting|sound|puppet|projection|video|score|choreography|direction|playwriting|music)(?: and |\s|, )*)+(?:designs?)?\s*(?:,|for|of)\s+|the (?:acting company|design team|cast) of\s+|for (?:the|his|her|their|directing)\b.*?\b(?:of|for|in)\s+(?:the adaptation of\s+)?)/i;

/** Show titles named by a piece title; empty when it honors a career. */
function pieceTitles(raw) {
  const text = String(raw || '').replace(/[\u200b\u200c\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  if (!text || /sustained (excellence|achievement)|^for (support|advocacy|providing|contribution)/i.test(text)) return [];
  if (SPLITS[text]) return SPLITS[text];
  if (SEVERAL_SHOWS.has(text)) return text.split(/,? and |, | & /).map((s) => s.trim()).filter(Boolean);
  const quoted = [...text.matchAll(/["“]([^"”]+)["”]/g)].map((m) => m[1].replace(/,$/, '').trim());
  if (quoted.length) return quoted;
  // "Title (Theatre), Title (Theatre) and Title (Theatre)": the brackets end each title.
  // Brackets at the start or mid-title ("(sic)", "The (Curious Case of the) Watson…") stay.
  const parts = text.split(/\s*\([^()]*(?:\([^()]*\)[^()]*)*\)\s*(?=$|[,;/]|and\b)/i);
  return parts
    .map((s) => s.replace(/^(?:[,;/]\s*)?(?:and\s+)?/i, '').replace(CRAFT, '').trim())
    .filter((s) => s.length > 1 && !/^(her|his|their) work\b/i.test(s));
}

/** One ceremony page as [{ category, person, show }]; a show repeats per winner. */
function parseObieYear(html) {
  const doc = new JSDOM(html).window.document;
  const out = [];
  for (const li of doc.querySelectorAll('li[data-award-title]')) {
    const category = obieCategory(li.getAttribute('data-award-title'));
    if (!category) continue;
    const person = (li.querySelector('.winner-name')?.textContent || '').replace(/\s+/g, ' ').trim();
    for (const show of pieceTitles(li.querySelector('.piece-title')?.textContent)) out.push({ category, person, show });
  }
  return out;
}

module.exports = { yearUrl, obieCategory, pieceTitles, parseObieYear };
