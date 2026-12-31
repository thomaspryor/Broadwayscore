'use strict';
/**
 * Outer Critics Circle results from the lists the Circle and Playbill publish.
 *
 * Wikipedia deleted its pages for each year's awards, and all but one of its category
 * pages, during 2026 (BRO-10106). Before that we had only 17 categories for the years
 * before 2022: design, solo and Off-Broadway production awards had no page to read.
 *
 * Every list has one shape: a heading ("OUTSTANDING SET DESIGN"), then one line per
 * nominee, "Person, Show" with the show in italics, the winner in bold or starred.
 */

const { JSDOM } = require('jsdom');
const { normalizeTitle, foldDiacritics } = require('./title-match');

const HEADING = /^(?:outstanding|john gassner|special achievement)\b/i;
/** The names our stored data uses for the headings that differ. */
const CATEGORY_NAMES = [
  [/^outstanding (?:set|scenic) design/i, 'Outstanding Scenic Design'],
  [/^outstanding (costume|lighting|sound) design/i, (m) => `Outstanding ${m[1][0].toUpperCase()}${m[1].slice(1).toLowerCase()} Design`],
  [/^outstanding (?:video)?(?:\/| or )?projection design/i, 'Outstanding Projection Design'],
  [/^outstanding choreograph/i, 'Outstanding Choreography'],
  [/^outstanding direct(?:or|ion) of a (play|musical)/i, (m) => `Outstanding Direction of a ${cap(m[1])}`],
  [/^outstanding orchestrations?/i, 'Outstanding Orchestrations'],
  [/^outstanding solo performance/i, 'Outstanding Solo Performance'],
  [/^outstanding (?:new )?book of a musical/i, 'Outstanding Book of a Musical'],
  [/^outstanding (?:new )?score/i, 'Outstanding New Score'],
  [/^outstanding revival of a (play|musical)/i, (m) => `Outstanding Revival of a ${cap(m[1])}`],
  [/^outstanding new (off-)?broadway (play|musical)/i, (m) => `Outstanding New ${m[1] ? 'Off-' : ''}Broadway ${cap(m[2])}`],
  [/^outstanding (featured )?(actor|actress) in a (play|musical)/i, (m) => `Outstanding ${m[1] ? 'Featured ' : ''}${cap(m[2])} in a ${cap(m[3])}`],
  [/^outstanding (lead|featured) performer in an? (off-)?broadway (play|musical)/i, (m) => `Outstanding ${cap(m[1])} Performer in a${m[2] ? 'n Off-' : ' '}Broadway ${cap(m[3])}`],
  [/^john gassner/i, 'John Gassner Award'],
];
const cap = (s) => s[0].toUpperCase() + s.slice(1).toLowerCase();

function occCategory(heading) {
  for (const [re, name] of CATEGORY_NAMES) {
    const m = heading.match(re);
    if (m) return typeof name === 'function' ? name(m) : name;
  }
  return null;
}

/** Lines of an article as { text, italic, bold }: the italic and bold parts of each. */
function lines(root) {
  const out = [];
  let line = null;
  const end = () => { if (line && line.text.trim()) out.push(line); line = { text: '', italic: '', bold: '' }; };
  const walk = (node, italic, bold) => {
    if (node.nodeType === 3) {
      const t = node.textContent.replace(/\s+/g, ' ');
      line.text += t;
      if (italic) line.italic += t;
      if (bold) line.bold += t;
      return;
    }
    if (node.nodeType !== 1 || /^(SCRIPT|STYLE|FIGURE)$/.test(node.tagName)) return;
    const block = /^(P|DIV|LI|BR|H[1-6]|UL|OL|SECTION|ARTICLE)$/.test(node.tagName);
    if (block) end();
    for (const c of node.childNodes) walk(c, italic || /^(I|EM)$/.test(node.tagName), bold || /^(B|STRONG)$/.test(node.tagName));
    if (block) end();
  };
  end();
  walk(root, false, false);
  end();
  return out;
}

const tidy = (s) => s.replace(/[*\u200b]/g, '').replace(/\bMotherfc?ker\b/, 'Motherfucker').replace(/\s+/g, ' ').trim().replace(/[\s,.;:–—-]+$/, '').replace(/^[\s,;:–—-]+/, '').replace(/^\[([^\]]*)\]?$|^([^[]*)\]$/, '$1$2');

/** Two award names share a line when the source forgot a break ("Stick Fly OUTSTANDING NEW BROADWAY MUSICAL"). */
const splitHeading = (l) => {
  const at = l.text.length > 120 ? -1 : l.text.search(/(?<=\S)\s*\b(?:Outstanding|OUTSTANDING) (?:New|NEW)\b/);
  if (at < 0) return [l];
  const heading = l.text.slice(at);
  return [{ text: l.text.slice(0, at), italic: l.italic.replace(heading, ''), bold: l.bold.replace(heading.trim(), '') }, { text: heading, italic: '', bold: heading }];
};

/**
 * @param {string} html
 * @param {{ winnersOnly?: boolean }} opts winnersOnly: the page lists winners without marking them
 * @returns {Record<string, Array<{show: string, person?: string, won: boolean}>>}
 */
function parseOccList(html, { winnersOnly = false } = {}) {
  const lists = [];
  let list = null;
  for (const l of lines(new JSDOM(html).window.document.body).flatMap(splitHeading)) {
    const text = tidy(l.text);
    if (!text) continue;
    if (HEADING.test(text) && text.length < 120) {
      const category = occCategory(text);
      list = category ? { category, rows: [], untitled: 0 } : null;
      if (list) lists.push(list);
      continue;
    }
    if (!list || /^\(/.test(text)) continue;
    let show = tidy(l.italic);
    let person = tidy(l.text.replace(l.italic, ''));
    // Some lines put the whole "Person – Show" in italics.
    const dash = !person && (show.match(/^(.+?) [–—] (.+)$/)
      || (list.category === 'John Gassner Award' && show.match(/^([A-Z][\w’'.-]+(?: [A-Z][\w’'.-]+)+), (.+)$/)));
    if (dash) [, person, show] = dash;
    // One short line without a title is a nominee whose italics were left off; a second,
    // or anything as long as a sentence, is past the end of the list.
    if (!show || person.length > 90 || show.length > 100) {
      list.untitled += 1;
      if (list.rows.length && (list.untitled > 1 || text.length > 60)) list = null;
      continue;
    }
    list.untitled = 0;
    const tie = /\(tie\)/i.test(l.text);
    person = tidy(person.replace(/\(tie\)/i, '')).replace(/^by /, '');
    // Italics broken into pieces leave the title in the person's half of the line.
    const title = person.indexOf(show.slice(0, 12));
    // (A performer can also open the title: Kristina Wong, Sweatshop Overlord.)
    if (title > 0 || (title === 0 && person.length >= show.length)) person = tidy(person.slice(0, title));
    list.rows.push({
      show: FULL_TITLES[show] || show,
      ...(person ? { person } : {}),
      // A star inside a title is a censored letter, so only one at either end marks the winner.
      won: winnersOnly || tie || /^\s*\*|\*\s*$/.test(l.text) || tidy(l.bold).length >= text.length * 0.6,
    });
  }
  // An article's opening paragraphs can name an award too; the full list is the longest one.
  const out = {};
  for (const { category, rows } of lists) if (rows.length > (out[category] || []).length) out[category] = rows;
  return out;
}

/** Titles the lists shorten to a name another production has, or misprint, as we know the show. */
const FULL_TITLES = {
  'Porgy and Bess': "The Gershwins' Porgy and Bess",
  Cinderella: "Rodgers + Hammerstein's Cinderella",
  'The Best Man': "Gore Vidal's The Best Man",
  'In the Next Room, or the vibrator play': 'In the Next Room (or The Vibrator Play)',
  'A Gentleman’s Guide to Love Murder': "A Gentleman's Guide to Love and Murder",
  'Holiday Inn': 'Holiday Inn, The New Irving Berlin Musical',
  Beaches: 'Beaches, A New Musical',
};

/** Some years the winners and the nominees were published separately. */
function markWinners(nominees, winners) {
  const out = {};
  for (const [category, rows] of Object.entries(winners)) {
    const same = (a, b) => normalizeTitle(a.show) === normalizeTitle(b.show) && (!a.person || !b.person || lastName(a.person) === lastName(b.person));
    out[category] = [...rows, ...(nominees[category] || []).filter((n) => !rows.some((w) => same(n, w))).map((n) => ({ ...n, won: false }))];
  }
  return out;
}
const lastName = (p) => foldDiacritics(p).toLowerCase().replace(/[^a-z\s]/g, '').trim().split(/\s+/).pop();

/** One award in the shape enrich-awards-with-precursors.js reads: shows as nominees, the winner's person alongside. */
function toOccEntry(year, rows) {
  const won = rows.filter((r) => r.won);
  const nominees = [...won, ...rows.filter((r) => !r.won)].map((r) => r.show);
  if (!won.length) return null;
  return {
    year,
    winner: won[0].show,
    ...(won[0].person ? { winnerPersonName: won[0].person } : {}),
    ...(won.length > 1 && won.every((w) => w.person) ? { winnerEntries: won.map(({ person, show }) => ({ person, show })) } : {}),
    ...(won.length > 1 && !won.every((w) => w.person) ? { winners: won.map((w) => w.show) } : {}),
    nominees,
  };
}

module.exports = { occCategory, parseOccList, markWinners, toOccEntry };
