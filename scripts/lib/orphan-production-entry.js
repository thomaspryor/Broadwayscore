'use strict';
/**
 * The shows.json row scripts/apply-orphan-production.js --add writes for an orphan-production spec (BRO-7929).
 * Moved out of the CLI (BRO-9657) so tests require the real function (CLAUDE.md 15).
 */
const { sanitizeVenueForWrite } = require('./venue-classification');
const { setSynopsis } = require('./synopsis-source');

/**
 * @param {object} s spec ({id,title,venue,openingDate,closingDate,type,isRevival,category,market,season,...})
 * @param {Set<string>} takenSlugs slugs already in shows.json
 * @param {Date} [now]
 */
function entryFrom(s, takenSlugs = new Set(), now = new Date()) {
  const west = s.market === 'west-end';
  return {
    id: s.id,
    title: s.title,
    // BRO-7959: a sibling run can already own the year-stripped slug (alice-in-wonderland-west-end); validate-data fails on dupes.
    slug: takenSlugs.has(s.id.replace(/-\d{4}$/, '')) ? s.id : s.id.replace(/-\d{4}$/, ''),
    venue: sanitizeVenueForWrite(s.venue),
    openingDate: s.openingDate,
    closingDate: s.closingDate || null,
    status: s.closingDate && s.closingDate < now.toISOString().slice(0, 10) ? 'closed' : 'open',
    type: s.type,
    isRevival: !!s.isRevival,
    runtime: null,
    intermissions: null,
    images: { thumbnail: null, poster: null, hero: null },
    ...setSynopsis({}, s.synopsis || null, 'manual'),
    ageRecommendation: null,
    previewsStartDate: s.previewsStartDate || null,
    tags: s.isRevival ? ['revival'] : [],
    theaterAddress: null,
    ticketLinks: [],
    cast: [],
    creativeTeam: [],
    category: west ? (s.category || 'off-west-end') : (s.category || 'off-broadway'),
    // BRO-9657: a regional or touring return engagement keeps its own market (was forced to broadway).
    market: west ? 'west-end' : (s.market === 'regional' || s.market === 'tour' ? s.market : 'broadway'),
    season: s.season || null,
    openingDateSource: s.openingDateSource || 'orphan-cluster-bro-7929',
    discoverySource: 'orphan-cluster-bro-7929',
    discoveredAt: now.toISOString(),
    evidenceUrls: s.evidenceUrls || [],
    provisional: true,
    // BRO-7959: a transfer of the same title (new venue, later dates) trips the duplicate-row guard; name the sibling run.
    ...(s.distinctFrom && s.distinctFrom.length ? { distinctFrom: s.distinctFrom } : {}),
    // BRO-9657: a return engagement names its earlier run (validate-data's duplicate-row guard reads it).
    ...(s.priorRunOf ? { priorRunOf: s.priorRunOf } : {}),
    ...(s.discoverySource ? { discoverySource: s.discoverySource } : {}),
  };
}

module.exports = { entryFrom };
