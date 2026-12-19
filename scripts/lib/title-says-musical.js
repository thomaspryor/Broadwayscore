'use strict';
/**
 * Does a show title name itself a musical? Shared by discover-new-shows.js
 * (new-show type detection) and promote-owe-venue-candidates.js (BRO-4398
 * follow-up, 2026-10-01).
 *
 * The old discovery rule only matched a separator before the suffix
 * ("Dog Man - The Musical", "Show: A New Musical"), so six catalog rows were
 * typed play: "Death Note The Musical", "Trainspotting the musical",
 * "GOD IS A WOMAN THE MUSICAL", "Copperfield! The New Musical",
 * "Shamilton! The Improvised Hip-Hop Musical", "We've Been Here Before: A One
 * Woman Musical". The signal is "musical" as a noun: ending the title, or
 * mid-title before punctuation or a billing word ("Singfeld! A Musical About
 * Nothing", "Friends The Musical Parody"); never as an adjective ("The
 * Musical Comedy Murders of 1940", "Murder at the Musical Society").
 */
function titleSaysMusical(title) {
  const t = String(title || '').trim();
  if (!/(?<![-\w])musical\b/i.test(t)) return false;
  // The original discovery rule, kept whole: "Dog Man - The Musical Live",
  // "Hadestown: A Musical Experience".
  if (/[-–—:]\s*the\s+musical\b|:\s*a\s+(new\s+)?musical\b/i.test(t)) return true;
  // Ends in "musical" / "musical comedy": "Death Note The Musical",
  // "Musical Hell: A New Musical", "Monsters A Killer New Musical Comedy".
  if (/\bmusical(?:\s+comedy)?\W*$/i.test(t)) return true;
  // "Musical" opening the title is an adjective ("The Musical Comedy Murders
  // of 1940", "Musical Chairs").
  if (/^(?:the\s+)?musical\s+\S/i.test(t)) return false;
  // Mid-title, only the noun: "musical" followed by punctuation or by a word
  // that continues a show's own billing ("Friends The Musical Parody",
  // "Singfeld! A Musical About Nothing", "Midnight - A New Original Musical
  // by Todrick Hall", "... The Musical in Concert", "A Musical
  // Celebration"). Not "Musical Society", "Musical Interludes", "Musical
  // Theatre".
  return /\bmusical(?:\s*[:\-–—(,!]|\s+(?:parody|about|by|in|for|from|starring|celebration|revue|journey|adventure|fable|comedy)\b)/i.test(t);
}

/**
 * Show type for an automatically promoted row: the venue's own genre label
 * first (Spektrix "Musicals", "Musical - star casting"), then the title; the
 * default is 'play'. A label that names no type (Drama, Theatre, Children's
 * Show) falls back to the title. "Non-musical" / "non musical" labels do not
 * count. Opera labels are not mapped: arts centres use them for cinema
 * screenings too; discovery checks staged opera separately with venue context.
 */
function showTypeFor(title, listingGenre) {
  const g = String(listingGenre || '').replace(/\bnon[\s-]*musicals?\b/gi, '');
  if (/(?<![-\w])musicals?\b/i.test(g)) return 'musical';
  return titleSaysMusical(title) ? 'musical' : 'play';
}

/**
 * Same, but null when nothing says what the show is (no genre label, no
 * "musical" in the title): for builders that leave an unknown type empty
 * rather than guess 'play'.
 */
function knownShowType(title, listingGenre) {
  const g = String(listingGenre || '').replace(/\bnon[\s-]*musicals?\b/gi, '');
  if (/(?<![-\w])musicals?\b/i.test(g) || titleSaysMusical(title)) return 'musical';
  // Only a label that names a play counts as one. "Opera", "Dance",
  // "Comedy", "Children's Show" leave the type unknown, also when a generic
  // "Theatre" category sits beside them ("Dance; Theatre").
  if (/\b(?:opera|dance|ballet|comedy|stand.?up|cabaret|music|concert|circus|magic|children|family|cinema|film|talk)\b/i.test(g)) return null;
  // A bare "Theatre" category is not one: venues tag musicals with it too.
  if (/\b(?:plays?|drama|new writing)\b/i.test(g)) return 'play';
  return null;
}

// The `type` values shows.json rows carry (validate-market-expansion.js
// requires one on every non-announced row). One list for every stub builder (BRO-7146).
const VALID_SHOW_TYPES = new Set(['play', 'musical', 'opera', 'special']);

/**
 * Does a show's own description (producer copy) call it a musical? BRO-9025:
 * TodayTix listed "The Conversation" (Joshua Henry, Astor Place 2026) under
 * "Plays" while its own copy read "one unflinching musical portrait", so
 * discovery typed it play. Only the noun or a genre compound counts:
 * "a new musical.", "a Canadian musical, written by", "hip-hop musical about",
 * "musical portrait", "musical parody". Adjective uses stay out: "musical
 * partnership", "musical numbers", "musical prowess", "musical theme",
 * "magical, musical quest". "Play with music" / "musical play" are plays.
 */
function descriptionSaysMusical(text) {
  const t = String(text || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  if (!/(?<![-\w])musical\b/i.test(t)) return false;
  if (/\bplay with (?:music|songs)\b|\bmusical play\b/i.test(t)) return false;
  // Genre compounds that name the show itself, or the noun closing a clause
  // or continuing the billing ("musical about", "musical based on").
  const noun = /(?<![-\w])musical(?: (?:portrait|parody|adaptation|comedy|revue|experience|road trip|fable|odyssey)\b|\s*[.,;:!?)\u2014\u2013]|\s*$|\s+(?:about|based|by|from|with|starring|written|featuring|set|packed|inspired|that|which|where|for|celebrating|exploring|following|telling|tells)\b)/gi;
  for (const m of t.matchAll(noun)) {
    // The same sentence, up to the match: it must introduce THIS show with
    // an indefinite or demonstrative ("is a new musical", "this musical
    // adaptation", "one unflinching musical portrait"), and must not negate
    // or point at another show ("not a musical", "unlike a typical musical",
    // "from the creators of the hit musical,").
    const lead = t.slice(0, m.index).split(/[.!?]\s/).pop().slice(-80);
    if (/\b(?:not|never|unlike|creators?|producers?|writers?|team|composer|behind|inspired|adapted)\b/i.test(lead)) continue;
    if (/\b(?:a|an|this|one)\b/i.test(lead)) return true;
  }
  return false;
}

module.exports = { descriptionSaysMusical, titleSaysMusical, showTypeFor, knownShowType, VALID_SHOW_TYPES };
