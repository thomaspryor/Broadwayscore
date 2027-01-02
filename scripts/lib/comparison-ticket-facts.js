/**
 * Facts the Compare pages state about two shows' markets and ticket offers
 * (BRO-10279). Each value comes from its own production: the page used to quote
 * the first show's lottery price and currency for both, and call London pairs
 * Broadway.
 */

/** @returns {{price?:number, label:string}|null} */
function rushOffer(data) {
  const rush = data?.rush || data?.digitalRush;
  if (rush) return { price: rush.price, label: 'Rush' };
  if (data?.studentRush) return { price: data.studentRush.price, label: 'Student Rush' };
  return null;
}

/**
 * An offer's pill text: "$30 Student Rush", or just "Student Rush" when the
 * source gives no price ("50% off"). Never a bare currency sign (BRO-10287).
 */
function offerText(symbol, price, label) {
  return typeof price === 'number' && !Number.isNaN(price) ? `${symbol}${price} ${label}` : label;
}

/**
 * Label for the closing-date row. A date still ahead "Closes"; one row covers
 * both shows, so one of each reads "Closing".
 * @param {{closingDate?: string|null, today: string}[]} shows `today` is each show's own market date
 */
function closingRowLabel(shows) {
  const dated = shows.filter((s) => s.closingDate);
  const ahead = dated.filter((s) => s.closingDate >= s.today).length;
  if (ahead === 0) return 'Closed';
  return ahead === dated.length ? 'Closes' : 'Closing';
}

// Tags that say something other than genre: format, status (BRO-3208), deals and
// awards (each has its own row), and editorial labels.
const NOT_GENRE = new Set(['musical', 'play', 'new', 'revival', 'limited-run', 'limited run', 'upcoming',
  'lottery', 'rush', 'tony-winner', 'tony winner', 'olivier-winner', 'award-winner', 'accessible', 'iconic', 'short',
  // BRO-10399: market, run-state and catalogue markers are not genres ("west-end" showed in the Genre row).
  'west-end', 'off-west-end', 'off-broadway', 'regional', 'tour', 'uk-tour', 'national-tour', 'west-end-transfer',
  'return-engagement', 'closed', 'historical', 'special', 'tony-nominated', 'jamie-lloyd']);

/** Does this show tag belong in the "Genre" row? */
function isGenreTag(tag) {
  const t = String(tag).toLowerCase();
  return !NOT_GENRE.has(t) && !/-season$/.test(t);
}

// Off-Broadway and Off-West End pairs get their own lists. Two markets keep the Broadway list.
const BEST_LIST = {
  'West End': { href: '/browse/west-end-shows', label: 'West End Shows' },
  'Off-West End': { href: '/browse/best-off-west-end-shows', label: 'Best Off-West End Shows' },
  'Off-Broadway': { href: '/browse/best-off-broadway-shows', label: 'Best Off-Broadway Shows' },
};
const BEST_MUSICALS = {
  'West End': { href: '/browse/best-west-end-musicals', label: 'Best West End Musicals' },
  'Off-West End': { href: '/browse/best-off-west-end-musicals', label: 'Best Off-West End Musicals' },
  'Off-Broadway': { href: '/browse/best-off-broadway-musicals', label: 'Best Off-Broadway Musicals' },
};

/** The "More Comparisons" list links, in the pair's own market. */
function comparisonListLinks(labelA, labelB) {
  const market = labelA === labelB ? labelA : null;
  return [
    BEST_LIST[market] || { href: '/browse/best-recent-shows', label: 'Best Broadway Shows' },
    BEST_MUSICALS[market] || { href: '/guides/best-broadway-musicals', label: 'Best Musicals' },
  ];
}

/**
 * The "Budget-friendly option" sentence, or null when neither show has a lottery.
 * `price` is each show's own openLotteryPrice (src/lib/rush-sellers.ts).
 * @param {{title:string, symbol:string, price?:number}} a
 * @param {{title:string, symbol:string, price?:number}} b
 */
function lotterySentence(a, b) {
  const price = (s) => (s.price ? `${s.symbol}${s.price}` : null);
  const pa = price(a);
  const pb = price(b);
  if (pa && pb) {
    return pa === pb
      ? `Both shows offer ${pa} lottery tickets. Enter both for better chances!`
      : `${a.title} has a ${pa} lottery and ${b.title} has a ${pb} lottery. Enter both for better chances!`;
  }
  if (!pa && !pb) return null;
  return `${pa ? a.title : b.title} has a ${pa || pb} lottery for discounted tickets.`;
}

const PLACE = { Broadway: ' on Broadway', 'Off-Broadway': ' Off-Broadway', 'West End': ' in the West End', 'Off-West End': ' Off-West End' };

/** Page copy from both shows' market labels; neutral wording when they differ. */
function comparisonCopy(titleA, titleB, labelA, labelB) {
  const market = labelA === labelB && PLACE[labelA] ? labelA : null;
  const name = market ? `${market} ` : '';
  return {
    title: `${titleA} vs ${titleB}: Which ${name}Show Is Better?`,
    description: `Compare ${titleA} and ${titleB}${market ? PLACE[market] : ''}. See CriticScore ratings, runtime, ticket prices, and which show is right for you.`,
    headline: `${titleA} vs ${titleB}: ${name}Show Comparison`,
    intro: `Which ${name}show should you see? Compare CriticScore ratings, runtime, prices, and more.`,
  };
}

module.exports = { rushOffer, lotterySentence, comparisonCopy, offerText, closingRowLabel, comparisonListLinks, isGenreTag };
