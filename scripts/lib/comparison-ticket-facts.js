/**
 * Facts the Compare pages state about two shows' markets and ticket offers
 * (BRO-10279). Each value comes from its own production: the page used to quote
 * the first show's lottery price and currency for both, and call London pairs
 * Broadway.
 */

/** @returns {{price:number, label:string}|null} a special price is never called a lottery. */
function lotteryOffer(data) {
  if (data?.lottery) return { price: data.lottery.price, label: 'Lottery' };
  if (data?.specialLottery) return { price: data.specialLottery.price, label: 'Special' };
  return null;
}

/** @returns {{price:number, label:string}|null} */
function rushOffer(data) {
  const rush = data?.rush || data?.digitalRush;
  if (rush) return { price: rush.price, label: 'Rush' };
  if (data?.studentRush) return { price: data.studentRush.price, label: 'Student Rush' };
  return null;
}

/**
 * The "Budget-friendly option" sentence, or null when neither show has a lottery.
 * @param {{title:string, symbol:string, data?:object}} a
 * @param {{title:string, symbol:string, data?:object}} b
 */
function lotterySentence(a, b) {
  const price = (s) => (s.data?.lottery ? `${s.symbol}${s.data.lottery.price}` : null);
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

module.exports = { lotteryOffer, rushOffer, lotterySentence, comparisonCopy };
