'use strict';

const { titleSaysMusical, knownShowType, descriptionSaysMusical } = require('./title-says-musical');
const { classifyGenre, isNonTheatricalGenre } = require('./genre-classification');

// The Coliseum and ROH also host ballet and musicals. A house alone is
// insufficient: require opera billing or an exact title already filed as opera.
const billing0 = (show, text) => `${show.title || ''} ${text}`;
function isLondonOpera(show, existingShows) {
  if (!['west-end', 'off-west-end'].includes(show.category)) return false;
  if (!/^(?:london coliseum|royal opera house|english national opera)(?:\s*[,(-]|$)/i.test((show.venue || '').trim())) return false;
  if (isNonTheatricalGenre(classifyGenre(show))) return false;
  if (titleSaysMusical(show.title) || descriptionSaysMusical(show.description)) return false;
  const text = String(show.description || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  // Exclude a play about opera and filmed/streamed presentations.
  if (/\b(?:play about|screening|cinema|broadcast|live stream)\b/i.test(text)) return false;
  // Rock/soap/space opera and similar are not the art form.
  if (/\b(?:rock|soap|space|horse|pop)\s+opera\b/i.test(`${show.title || ''} ${text}`)) return false;
  if (/\b(?:night|evening) at the opera\b/i.test(billing0(show, text))) return false;
  if (show.todayTixCategory === 'Opera') return true;
  const billing = `${show.title || ''} ${text}`;
  // ENO billing only counts as the producer, not a passing mention ("in association with ENO").
  if (/\b(?:presented|produced|performed|sung) by (?:ENO|english national opera)\b|\b(?:ENO|english national opera) (?:presents|production)\b|^(?:ENO|english national opera)\b/i.test(billing.trim())) return true;
  if (/\b(?:an? (?:\w+ )?opera\b(?!\s+(?:singer|star|house|company|fan)\b)|opera by\b|(?:verdi|puccini|mozart|wagner|bizet|handel|britten)(?:['’]s)? opera\b)/i.test(text)) return true;
  // A same-title opera cannot vouch for a ballet or dance listing (Carmen the ballet).
  if (/\b(?:ballet|dance|choreograph)/i.test(`${show.listingGenre || ''} ${show.genre || ''} ${text}`)) return false;
  const title = String(show.title || '').trim().toLowerCase();
  return !!title && existingShows.some(s => s.type === 'opera' && String(s.title || '').trim().toLowerCase() === title);
}

// Shared type decision at discovery, after revival/title cross-reference.
function detectDiscoveryType(show, { detectedType = 'play', confidence = 'low', isPlay = false, existingShows = [] } = {}) {
  // A prior opera with the same title cannot supply the type of a ballet.
  // This only clears the title-cross-reference fallback; source types below win.
  if (['west-end', 'off-west-end'].includes(show.category) && detectedType === 'opera'
      && isNonTheatricalGenre(classifyGenre(show))) {
    detectedType = 'play';
    confidence = 'low';
  }
  // Type detection (independent of revival status)
  if (show.todayTixCategory) {
    // TodayTix category is reliable for OB/WE (no IBDB available)
    if (show.todayTixCategory === 'Musicals') {
      detectedType = 'musical';
      if (confidence === 'low') confidence = 'high';
    } else if (show.todayTixCategory === 'Plays') {
      // BRO-9025: TodayTix files some new musicals under "Plays" (The
      // Conversation, Parcel From America). The show's own copy wins when
      // it names itself a musical, or its title does.
      if (titleSaysMusical(show.title) || descriptionSaysMusical(show.description)) {
        detectedType = 'musical';
        if (confidence === 'low') confidence = 'medium';
      } else {
        detectedType = 'play';
        if (confidence === 'low') confidence = 'high';
      }
    } else if (show.todayTixCategory === 'Opera') {
      // TodayTix also uses Opera for mixed music/storytelling (Tao of Glass).
      // Confirm the house and exclude ballet before overriding special.
      detectedType = isLondonOpera(show, existingShows) ? 'opera' : 'special';
      if (confidence === 'low') confidence = 'high';
    } else if (['Dance', 'Cabaret', 'Immersive Experiences', 'Circus and Magic', 'Concerts'].includes(show.todayTixCategory)) {
      // Non-musical/play categories → 'special' (avoids misclassifying ballet as musical, etc.)
      detectedType = 'special';
      if (confidence === 'low') confidence = 'high';
    }
  } else if (show.ibdbShowType) {
    // IBDB classification is authoritative (from the production page itself)
    detectedType = show.ibdbShowType;
    confidence = 'high';
  } else if (show.listingGenre && knownShowType(show.title, show.listingGenre)) {
    // BRO-6506: the source's own genre label (TheaterMania genre names,
    // venue-listing genre). TM rows carry no TodayTix category, so a musical
    // whose title lacks the word went in as a play (The Apple Boys).
    detectedType = knownShowType(show.title, show.listingGenre);
    if (confidence === 'low') confidence = 'high';
  } else if (detectedType !== 'musical' && isLondonOpera(show, existingShows)) {
    detectedType = 'opera';
    if (confidence === 'low') confidence = 'medium';
  } else if (titleSaysMusical(show.title)) {
    // Title suffix like "Dog Man - The Musical", "Show: A New Musical" or
    // "Death Note The Musical" (lib/title-says-musical.js); avoids false
    // positives like "The Musical Comedy Murders of 1940".
    detectedType = 'musical';
    confidence = 'medium';
  } else if (isPlay) {
    detectedType = 'play';
    confidence = 'medium';
  }
  return { detectedType, confidence };
}

module.exports = { detectDiscoveryType };
