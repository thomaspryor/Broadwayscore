'use strict';

// BRO-9966. LTD can encode the plus on the Product script while leaving a
// literal plus on FAQPage. Keep the markup parser out of the JSON payload.
const { parseJsonLd, hasJsonLdType } = require('./jsonld');
const { decodeHtmlEntities } = require('./text-cleaning');
const { foldDiacritics } = require('./title-match');
const { unambiguousVenueNames } = require('./venue-aliases');

function words(text) {
  if (typeof text !== 'string') return '';
  return foldDiacritics(decodeHtmlEntities(text)).toLowerCase()
    .replace(/&/g, ' and ').replace(/[.‘’']/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function matchingStage(ours, theirs) {
  if (!words(ours) || !words(theirs)) return false;
  const clean = v => v.trim().replace(/\s*\(Over 18s Only\)$/i, '');
  const a = clean(ours), b = clean(theirs);
  // Match the full stage, including any room. A general building match
  // collapses e.g. Royal Court Upstairs and Royal Court Downstairs.
  // Only the specific Old Vic spelling is interchangeable here. Alexandra
  // Palace and Alexandra Palace Theatre are separate performance spaces.
  const label = v => words(v).replace(/^the /, '').replace(/^old vic theatre$/, 'old vic');
  if (label(a) && label(a) === label(b)) return true;
  // Historical names can be reused by other theatres (e.g. the Globe).
  return unambiguousVenueNames(a, 'west-end').some(v => label(v) === label(b));
}

function matchingTitle(show, name) {
  const ours = words(show.title);
  const theirs = words(name);
  if (!ours || !theirs) return false;
  const matches = title => ours === title || (show.type === 'musical'
    && (ours + ' the musical' === title || title + ' the musical' === ours));
  if (matches(theirs)) return true;
  // A venue can be appended to the Product name. No arbitrary subtitle,
  // parenthetical or substring match (family and adult editions can share a stage).
  const suffix = name.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  return !!suffix && matches(words(suffix[1])) && matchingStage(show.venue, suffix[2]);
}

function day(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d(?:T|$)/.test(value)
      || !Number.isFinite(Date.parse(value))) return null;
  const date = value.slice(0, 10);
  const ms = Date.parse(date);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date ? date : null;
}

function eventConflict(event, show, productName) {
  const start = day(show.previewsStartDate || show.openingDate);
  const end = day(show.closingDate);
  const date = day(event.startDate);
  if (!date || !start || date < start || ((show.status === 'closed' || show.closingDate) && !end)
      || (end && date > end)) return 'run-mismatch';
  const places = [event.location].flat();
  if (!places.length) return 'venue-unverified';
  for (const place of places) {
    if (!words(place?.name)) return 'venue-unverified';
    const stage = place.name.replace(/,\s*London\s*$/i, '').trim();
    if (!matchingStage(show.venue, stage)) return 'venue-mismatch';
    const title = words(event.name);
    if (title !== words(productName) && title !== words(productName + ', ' + place.name)) return 'event-mismatch';
  }
  return null;
}

function readLtdListing(html, show) {
  // The scheduled job has no npm install. Match the quoted type attribute
  // without consuming a similar string inside some other attribute's value.
  // Keep the encoded marker so it cannot take the legacy no-event path.
  const scripts = /<!--[\s\S]*?-->|<script(?=[\s>])([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  const attrs = /"[^"]*"|'[^']*'|\s+type\s*=\s*(["'])application\/ld(\+|&#x0*2b;|&#0*43;)json\1/gi;
  let found;
  for (const [, attributes, text] of html.matchAll(scripts)) {
    if (!attributes) continue;
    const match = Array.from(attributes.matchAll(attrs)).find(m => m[2]);
    if (!match) continue;
    const nodes = parseJsonLd(text);
    for (const node of nodes) {
      if (!hasJsonLdType(node, 'Product')) continue;
      if (found) return { reason: 'ambiguous-product' };
      found = { product: node, encoded: match[2] !== '+', nodes };
    }
  }
  if (!found) return { reason: 'no-rating' };
  const { product, encoded, nodes } = found;
  const { ratingValue, reviewCount, bestRating = 5, worstRating = 1 } = product.aggregateRating || {};
  if (![ratingValue, bestRating, worstRating].every(Number.isFinite)
      || bestRating <= worstRating || ratingValue < worstRating || ratingValue > bestRating
      || !Number.isSafeInteger(reviewCount) || reviewCount <= 0) return { reason: 'no-rating' };
  if (!matchingTitle(show, product.name)) return { reason: 'title-mismatch' };

  // Use events associated with this Product, never a theatre mentioned in
  // a separate script. Ordinary historical listings may have no events.
  const events = nodes.filter(n => hasJsonLdType(n, 'TheaterEvent'));
  if (encoded && !events.length) return { reason: 'venue-unverified' };
  for (const event of events) {
    const reason = eventConflict(event, show, product.name);
    if (reason) return { reason };
  }
  return { data: { showName: product.name, ratingValue, reviewCount, bestRating, worstRating } };
}

function selectLtdShows(eligible, { showFilter, budgetEnabled, anchorNames = [] }) {
  if (showFilter) return eligible.filter(s => s.id === showFilter || s.slug === showFilter);
  if (!budgetEnabled) return eligible;

  // BRO-9970. A weekly run can exhaust its budget before reaching a new show.
  // Keep catalog order within each group and let longer runs reach both.
  const playing = [];
  const rest = [];
  for (const show of eligible) {
    if (show.status === 'open' || show.status === 'previews') playing.push(show);
    else rest.push(show);
  }
  // Writes and slug discovery are keyed by ID. Conflicting statuses for
  // one ID could reverse its writes or change which listing gets a lookup.
  const playingIds = new Set(playing.map(show => show.id));
  if (rest.some(show => playingIds.has(show.id))) return eligible;
  // Anchor validation uses the last score per lowercase title, even across IDs.
  for (const name of anchorNames) {
    const matches = show => show.title?.toLowerCase() === name;
    if (playing.some(matches) && rest.some(matches)) return eligible;
  }
  return playing.concat(rest);
}

module.exports = { readLtdListing, selectLtdShows };
