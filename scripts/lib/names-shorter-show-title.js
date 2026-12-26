'use strict';
// BRO-9123: the gap audit's slug match tolerates one missing title word for 3+ word titles
// (urlMatchesShow, n-1). "Drunk Christmas Carol NYC" -> [drunk, christmas, carol] then accepted
// Playbill's "what-are-the-reviews-for-andy-karl-in-a-christmas-carol-off-broadway" roundup: the
// one word it dropped ("drunk") is exactly what tells the two shows apart, and the words it kept
// spell the whole title of another show in shows.json ("A Christmas Carol"). The roundup's review
// was then cited as missing from Drunk Christmas Carol forever (it is live under the other show).
//
// The mirror of namesLongerShowTitle (BRO-6640): a slug that matches only some of this show's
// title words, where those words are EXACTLY another show's full title, in order, names that
// other show. A slug that also carries one more of this show's words ("harry-potter-cursed")
// is not caught: the extra word is evidence it is this show.
//
// Only a show running near this one, in the same category, counts (isNearby, within a year): "Encores! La Cage aux Folles"
// (2026) vs the 2010 "La Cage aux Folles", or "The Gershwins' Porgy and Bess" vs the 1976 revival,
// are the same work, and an old production is already dated out by the prior-run checks. Over the
// live corpus the rule without this filter hit 30 of 10,097 own-show review URLs, all such revivals.

/**
 * @param {string[]} slugTokens  titleTokens() of the URL path
 * @param {string[]} tokens      this show's title tokens (one billed variant)
 * @param {{id:string, tokens:string[]}[]} list  every show's title tokens
 * @param {string} selfId
 * @param {(id:string)=>boolean} [isNearby]  true when that show's run is within a year of this one
 * @returns {string|null} id of the shorter-titled show the slug names, else null
 */
function namesShorterShowTitle(slugTokens, tokens, list, selfId, isNearby = () => true) {
  if (!Array.isArray(tokens) || tokens.length < 3) return null; // <=2 tokens must match in full already
  const slug = new Set(slugTokens || []);
  const present = tokens.filter((t) => slug.has(t));
  if (present.length === tokens.length) return null; // full match: the slug names this show
  const inOrder = (want) => {
    for (let i = 0; i + want.length <= slugTokens.length; i++) {
      if (want.every((w, k) => slugTokens[i + k] === w)) return true;
    }
    return false;
  };
  for (const o of list || []) {
    if (!o || o.id === selfId || !Array.isArray(o.tokens) || o.tokens.length < 2) continue;
    if (o.tokens.length >= tokens.length) continue;
    // Same word set as what this show matched, so the slug carries none of our extra words.
    if ([...o.tokens].sort().join(' ') !== [...present].sort().join(' ')) continue;
    if (inOrder(o.tokens) && isNearby(o.id)) return o.id;
  }
  return null;
}

module.exports = { namesShorterShowTitle };
