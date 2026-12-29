'use strict';
/**
 * Olivier Awards: read Wikipedia's category pages and decide which show page each
 * honor belongs to (BRO-10106).
 *
 * The old collector matched "contains the title, within 3 to 6 years" and took the
 * first hit, so Hairspray's eight 2008 nominations sat on Hair, James McArdle's
 * Hamlet honors on Bernhardt/Hamlet, and most London pages had none. Here a London
 * page needs the same title and an opening inside the ceremony's eligibility year,
 * and a New York page needs evidence that it is the same production.
 */

const { JSDOM } = require('jsdom');
const { normalizeTitle } = require('./title-match');
const { canonicalizeAwardCategory } = require('./award-category-canonical');
const { NOT_THE_NAMESAKE } = require('./precursor-attribution');

const DAY = 864e5;
// "Sunset Blvd." is how one page spells the show the source writes out.
const titleKey = (s) => normalizeTitle(s).replace(/\bblvd\b/, 'boulevard');
const text = (el) => (el.textContent || '').replace(/\[[^\]]*\]/g, '').replace(/\s+/g, ' ').trim();
const showName = (s) => s.replace(/\s*\((?:musical|play|opera|ballet)\)\s*$/i, '').replace(/^["“]|["”]$/g, '').trim();

/**
 * One entry per named show: a row reads [person or show][show or credits...],
 * the show in italics and the winner's row shaded. The year is a rowspan'd cell.
 * @returns {Array<{year:number, entries:Array<{show:string, people?:string, won:boolean}>}>}
 */
function parseOlivierPage(html) {
  const byYear = new Map();
  for (const table of new JSDOM(html).window.document.querySelectorAll('table.wikitable')) {
    const rows = Array.from(table.querySelectorAll('tr'));
    if (!rows.length || !/^year$/i.test(text(rows[0].children[0] || rows[0]))) continue;
    let year = null;
    // A shaded cell can span rows when one person won for several shows.
    let spanning = null;
    // So can the show, when two of its cast were up against each other.
    let showSpan = null;
    for (const row of rows.slice(1)) {
      let cells = Array.from(row.children);
      const m = cells[0] && text(cells[0]).match(/^((?:19|20)\d{2})\b/);
      if (m && !cells[0].querySelector('i')) {
        year = Number(m[1]);
        spanning = null;
        showSpan = null;
        cells = cells.slice(1);
      }
      if (!year || !cells.length) continue;
      const shaded = (el) => /background[^;]*#b0c4de/i.test(el.getAttribute('style') || '');
      let people = cells[0].querySelector('i') ? null : text(cells[0]);
      let won = shaded(row) || cells.some(shaded);
      if (spanning && spanning.left > 0) {
        if (cells[0].querySelector('i')) people = spanning.people;
        won = won || spanning.won;
        spanning.left--;
      }
      const span = parseInt(cells[0].getAttribute('rowspan') || '1', 10);
      if (span > 1 && people) spanning = { people, won, left: span - 1 };
      const list = byYear.get(year) || byYear.set(year, []).get(year);
      const italics = Array.from(row.querySelectorAll('i'));
      const named = italics.filter((i) => !i.parentElement.closest('i')).map((i) => showName(text(i)));
      const showCell = cells.find((c) => c.querySelector('i') && parseInt(c.getAttribute('rowspan') || '1', 10) > 1);
      if (!italics.length && people && showSpan && showSpan.left > 0) named.push(...showSpan.shows);
      if (showCell) {
        const shows = Array.from(showCell.querySelectorAll('i')).filter((i) => !i.parentElement.closest('i')).map((i) => showName(text(i)));
        showSpan = { shows, left: parseInt(showCell.getAttribute('rowspan'), 10) - 1 };
      } else if (showSpan) showSpan.left--;
      for (const show of named) {
        if (show.length < 2 || /^no award/i.test(show)) continue;
        if (!list.some((e) => e.show === show && e.people === (people || undefined))) {
          list.push({ show, ...(people ? { people } : {}), won });
        }
      }
    }
  }
  return [...byYear].map(([year, entries]) => ({ year, entries })).filter((y) => y.entries.length).sort((a, b) => a.year - b.year);
}

/**
 * One ceremony's own page: a grid of category headings, each above a list whose
 * first line is the winner. The category pages can lag it by months.
 * @returns {Record<string, Array<{show:string, people?:string, won:boolean}>>}
 */
function parseCeremonyPage(html) {
  const out = {};
  for (const th of new JSDOM(html).window.document.querySelectorAll('table th')) {
    const link = th.querySelector('a[href*="Laurence_Olivier_Award_for_"]');
    const cell = link && th.parentElement.nextElementSibling?.children[th.cellIndex];
    if (!cell) continue;
    const category = decodeURIComponent(link.getAttribute('href').split('Laurence_Olivier_Award_for_')[1].replace(/[?#].*/, '')).replace(/_/g, ' ');
    out[category] = Array.from(cell.querySelectorAll('li')).flatMap((li) => {
      const line = li.cloneNode(true);
      line.querySelectorAll('ul').forEach((ul) => ul.remove());
      // Before the ceremony the list is flat: nominees only, nobody has won yet.
      const won = Boolean(cell.querySelector('li li')) && !li.parentElement.closest('li');
      const at = text(line).search(/\s(?:as|for)\s|\s[–—-]\s/);
      const name = at > 0 ? text(line).slice(0, at).replace(/^[^\p{L}]+/u, '') : '';
      return Array.from(line.querySelectorAll('i')).filter((i) => !i.parentElement.closest('i') && text(i).length > 1).map((i) => {
        const show = showName(text(i));
        return { show, ...(name && !name.includes(show) ? { people: name } : {}), won };
      });
    });
  }
  return out;
}

/**
 * Let a ceremony's own page speak for its year: it is complete sooner, and names
 * shows the category pages break in two ("Guess" / "How Much I Love You?").
 * Only fills categories we collect. Changes `source`.
 */
function preferCeremonyPage(source, year, ceremony) {
  const added = [];
  let read = 0;
  for (const [category, entries] of Object.entries(ceremony)) {
    if (!source[category] || entries.length < 3) continue;
    const known = source[category].find((y) => y.year === year);
    if (known?.entries.some((e) => e.won) && !entries.some((e) => e.won)) continue;
    read++;
    if (known) known.entries = entries;
    else {
      source[category].push({ year, entries });
      added.push(category);
    }
  }
  return { read, added };
}

/** Same title, or one is the other plus a subtitle ("Oliver!" / "Oliver! The Musical"). */
function sameTitle(a, b) {
  if (a === b || SHORT_TITLES[a] === b || SHORT_TITLES[b] === a) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  if (!long.startsWith(`${short} `)) return false;
  const rest = long.slice(short.length + 1);
  // "A Doll's House, Part 2" is another show, not a longer way to write the title.
  if (/^(?:part|goes wrong|ii|iii|\d)\b/.test(rest)) return false;
  // One word is too little to go on, except "Tina" / "Tina: The Tina Turner Musical".
  return short.split(' ').length >= 2 || / musical$/.test(` ${rest}`);
}

/** One-word titles the source uses for a longer page title. */
const SHORT_TITLES = { cabaret: 'cabaret at the kit kat club', buddy: 'buddy the buddy holly story', cinderella: 'bad cinderella', tommy: 'whos tommy' };

const openDate = (show) => Date.parse(show.openingDate || show.previewsStartDate || '') || null;

/** Through 1988 the ceremony was held in December; the "1989/90" one was in April 1990. */
const ceremonyDate = (year) => (year <= 1988 ? Date.UTC(year, 11, 10) : Date.UTC(year === 1989 ? 1990 : year, 3, 10));

/**
 * Did this London run open inside the year a ceremony honors? It covers openings up
 * to about a month before; 2020's closed theatres pushed two years of openings into
 * the 2022 ceremony (none was held in 2021).
 */
function londonWindowFits(show, year) {
  const opened = openDate(show);
  if (!opened) return false;
  const days = (ceremonyDate(year) - opened) / DAY;
  return days >= 25 && days <= (year === 2022 ? 800 : 430);
}

const people = (s) => String(s || '').split(/\s*(?:,|&|\band\b|\bwith\b|\/)\s*/).map(normalizeTitle).filter((n) => n.includes(' '));
const linkedIds = (show) => new Set([show.transferOf, show.transferredTo, ...(show.priorRuns || []).map((r) => r && r.id)].filter(Boolean));

/**
 * A new work has one staging in its first years, so a London run that opens within
 * about two years of the ceremony is the honored production moving or coming back.
 * The page may carry that later date ("Giant" at the Harold Pinter), or the date of
 * the move itself ("Les Misérables" at the Palace, six days before the ceremony).
 */
const isNewWork = (g) => g.honors.some((h) => /New (?:Play|Musical)|Comedy Play/.test(h.category));
function londonReturnFits(show, g) {
  const opened = openDate(show);
  const days = opened && (opened - ceremonyDate(g.year)) / DAY;
  return Boolean(opened) && /west-end$/.test(show.category || '') && isNewWork(g) && days > -25 && days <= 800;
}

/** Did someone the Oliviers named also work on this page's production? */
function sharesCompany(show, names) {
  return [...(show.cast || []), ...(show.creativeTeam || [])].some((p) => people(p && p.name).some((n) => names.has(n)));
}

/** Do the two pages say they are one production? */
function linked(a, b) {
  return linkedIds(a).has(b.id) || linkedIds(b).has(a.id);
}

/**
 * Productions staged separately from the one the Oliviers honored: another director
 * and company, only the script (or one returning star) in common. Mostly first New
 * York productions. Newer shows get this from `distinctFrom`.
 */
const OTHER_STAGING = new Set([
  'glengarry-glen-ross-1984', 'our-countrys-good-1991', 'a-walk-in-the-woods-1988', 'the-cherry-orchard-1977',
  'vieux-carre-1977', 'duet-for-one-1981', 'the-secret-rapture-1989', 'the-elephant-man-1979',
  'angels-in-america-perestroika-1993', 'broken-glass-1994', 'clydes-2021', 'torch-song-trilogy-1982',
  'the-invention-of-love-2001', 'the-goat-or-who-is-sylvia-2002', 'elling-2010', 'three-days-of-rain-2006',
  'the-father-2016', 'charlie-and-algernon-1980', 'chicago-1975', 'chess-1988',
  'sunday-in-the-park-with-george-1994', 'into-the-woods-1987', 'into-the-woods-1997', 'company-1993',
  'the-rise-and-fall-of-little-voice-1994', 'death-and-the-maiden-1992', 'frozen-2004', 'proof-2000',
  'the-mountaintop-2011', 'clybourne-park-2012', 'good-people-2011', 'stepping-out-1987', 'lost-in-yonkers-1991',
  'on-the-twentieth-century-1978', 'song-and-dance-1985', 'marilyn-1983', 'singin-in-the-rain-1985',
  'passion-1994', 'the-coast-of-utopia-2006', 'sextet-1974', 'ghetto-1989', 'lend-me-a-tenor-1989',
  'laughter-on-the-23rd-floor-1993', 'a-christmas-carol-2019', 'anything-goes-2002', 'sweat-2017',
  'accidental-death-of-an-anarchist-1984', 'the-real-thing-1984', 'english-2025',
  'king-lear-2019', 'burn-this-1987', 'macbeth-dock-x-off-west-end-2024', 'a-number-off-west-end-2020',
  'a-christmas-carol-west-end-2017',
]);

/** Revivals that moved, or came back, with their director, but with nobody on the page to show it: id -> ceremony. */
const SAME_STAGING = new Map([
  ['anything-goes-1987', 1989], ['jesus-christ-superstar-2000', 1997], ['skylight-2015', 2015],
  ['cyrano-de-bergerac-west-end-2022', 2020], ['follies-west-end-2019', 2018], ['a-streetcar-named-desire-west-end-2023', 2023],
  ['joseph-and-the-amazing-technicolor-dreamcoat-west-end-2021', 2020], ['anything-goes-off-west-end-2022', 2022],
  ['a-dolls-house-west-end-2013', 2013], ['the-importance-of-being-earnest-west-end-2025', 2025], ['the-crucible-west-end-2023', 2023],
  ['fiddler-on-the-roof-off-west-end-2025', 2025], ['sister-act-west-end-2024', 2023], ['cats-west-end-2015', 2015],
]);

/** Longest gap between a ceremony and the other city's run of the same production. */
const MAX_GAP_YEARS = 4;

/**
 * Is `show` (a page that did not open inside the window) the honored production?
 * Yes when the pages are linked, when someone the Oliviers named also worked on it,
 * when a new work comes back to London, or when it is the title's first New York production, never a later revival.
 */
function isSameProduction(show, group, londonPages) {
  const { year, title, names } = group;
  if (OTHER_STAGING.has(show.id)) return false;
  if ((show.distinctFrom || []).some((id) => londonPages.some((l) => l.id === id))) return false;
  if (londonPages.some((l) => linked(show, l))) return true;
  const opened = openDate(show);
  if (!opened || Math.abs(new Date(opened).getUTCFullYear() - year) > MAX_GAP_YEARS) return false;
  if (SAME_STAGING.get(show.id) === year || sharesCompany(show, names) || londonReturnFits(show, group)) return true;
  if (show.category !== 'broadway' || show.isRevival !== false) return false;
  const own = titleKey(show.title);
  return own === title || SHORT_TITLES[title] === own || / musical$/.test(own);
}

/** Broadway revivals that were the London staging, with no Olivier honors to show it. */
const SAME_STAGING_ON_BROADWAY = new Set(['betrayal-2019', 'boeingboeing-2008', 'the-winslow-boy-2013']);

/**
 * May a Broadway page keep London honors stored on it? Yes when its production also
 * carries Olivier honors, which are matched run by run, or when it was the title's
 * first Broadway production and not one we know was staged separately.
 */
function cameFromLondon(show, honors) {
  if (!show) return false;
  return Boolean(honors.olivier) || SAME_STAGING_ON_BROADWAY.has(show.id) || (show.isRevival === false && !OTHER_STAGING.has(show.id));
}

/**
 * @param {Record<string, Array<{year:number, entries:Array}>>} source category -> years
 * @returns {Map<string, {year:number, nominatedFor:string[], wins:string[]}>} by show id
 */
function attributeOliviers(source, shows) {
  const groups = new Map(); // "year|title" -> what one production was up for
  for (const [page, years] of Object.entries(source)) {
    const category = canonicalizeAwardCategory('olivier', page);
    for (const { year, entries } of years) {
      for (const e of entries) {
        const title = titleKey(e.show);
        if (!title) continue;
        const key = `${year}|${title}`;
        const g = groups.get(key) || groups.set(key, { year, title, names: new Set(), honors: [] }).get(key);
        people(e.people).forEach((n) => g.names.add(n));
        g.honors.push({ category, won: e.won, page, names: people(e.people) });
      }
    }
  }
  const pages = shows.filter((s) => s && s.id && s.title && !NOT_THE_NAMESAKE.has(s.id) && s.category !== 'regional' && s.category !== 'tour')
    .map((s) => ({ show: s, title: titleKey(s.title), london: /west-end$/.test(s.category || '') }));
  const claims = new Map(); // show id -> [{group, strength}]
  const claim = (id, group) => (claims.get(id) || claims.set(id, []).get(id)).push(group);
  for (const g of groups.values()) {
    const named = pages.filter((p) => sameTitle(p.title, g.title));
    const london = named.filter((p) => p.london && londonWindowFits(p.show, g.year) && !OTHER_STAGING.has(p.show.id)).map((p) => p.show);
    // Two stagings of a classic in one year: the one whose company was named, if we can
    // tell, and pages that say they are its earlier or later run. A new work has only one.
    const byCompany = isNewWork(g) ? [] : london.filter((s) => sharesCompany(s, g.names));
    const honored = byCompany.length ? london.filter((s) => byCompany.includes(s) || byCompany.some((l) => linked(s, l))) : london;
    honored.forEach((s) => claim(s.id, g));
    for (const { show } of named) {
      if (!london.includes(show) && isSameProduction(show, g, honored)) claim(show.id, g);
    }
  }
  const out = new Map();
  for (const [id, groupsForShow] of claims) {
    // One production, one ceremony: with several, keep the one with most honors.
    const best = Math.max(...groupsForShow.map((g) => g.honors.length));
    const year = groupsForShow.find((g) => g.honors.length === best).year;
    const node = { year, nominatedFor: [], wins: [], nominationCount: 0 };
    const honorsThatYear = groupsForShow.filter((g) => g.year === year).flatMap((g) => g.honors);
    honorsThatYear.forEach((h, i) => {
      node.nominatedFor.push(h.category);
      if (h.won) node.wins.push(h.category);
      // One per nominee, so two Best Actor nominees count twice, but not one nominee
      // printed on two pages of the same award ("Best Set Design", "Best Set Designer").
      const twin = honorsThatYear.slice(0, i).some((o) => o.category === h.category && o.page !== h.page
        && (h.names.length === 0 || o.names.some((n) => h.names.includes(n))));
      if (!twin) node.nominationCount++;
    });
    const uniq = (a) => [...new Set(a)].sort();
    node.nominatedFor = uniq(node.nominatedFor);
    node.wins = uniq(node.wins);
    out.set(id, node);
  }
  return out;
}

/**
 * Make each show's stored Olivier node exactly what the source supports. Changes `stored`.
 * @returns {{added:string[], changed:string[], removed:string[], before:number, after:number}}
 */
function applyOliviers(stored, honors) {
  const count = () => Object.values(stored).reduce((n, e) => n + (e.olivier?.nominatedFor?.length || 0), 0);
  const result = { added: [], changed: [], removed: [], before: count(), after: 0 };
  for (const [id, entry] of Object.entries(stored)) {
    if (!entry.olivier || honors.has(id)) continue;
    delete entry.olivier;
    result.removed.push(id);
    if (!Object.keys(entry).length) delete stored[id];
  }
  for (const [id, { year, nominatedFor, wins, nominationCount }] of honors) {
    const node = { season: `${year - 1}-${String(year).slice(2)}`, nominations: nominatedFor.length, ...(nominationCount && { nominationCount }), nominatedFor, wins };
    const old = stored[id]?.olivier;
    if (!old) result.added.push(id);
    else if (JSON.stringify(old) !== JSON.stringify(node)) result.changed.push(id);
    (stored[id] ||= {}).olivier = node;
  }
  result.after = count();
  return result;
}

module.exports = { parseOlivierPage, parseCeremonyPage, preferCeremonyPage, applyOliviers, sameTitle, londonWindowFits, isSameProduction, cameFromLondon, attributeOliviers };
