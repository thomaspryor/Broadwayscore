'use strict';

/**
 * Venues whose own site is the best key-art source for a local production, but that are
 * NOT feeder venues (REGIONAL_FEEDER_VENUES also steers how aggregator candidates are
 * classified, which this must not change). Image sourcing only (BRO-6771).
 */
const { foldDiacritics } = require('./title-match');
const { decodeHtmlEntities } = require('./text-cleaning');
const slug = (t) => foldDiacritics(String(t || '')).toLowerCase().replace(/['\u2019]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

const IMAGE_ONLY_VENUES = [
  {
    re: /\bsignature theat(?:re|er)\b/i, city: 'Arlington, VA', domain: 'sigtheatre.org', sample: 'Signature Theatre, Arlington, VA',
    // Signature files every production under its season (Jul-Jun); a search engine often misses past ones.
    pageUrls: (show) => {
      const d = String(show.openingDate || '');
      const y = Number(d.slice(0, 4)), m = Number(d.slice(5, 7));
      if (!y || !m) return [];
      const start = m >= 7 ? y : y - 1;
      return [`https://www.sigtheatre.org/shows-and-events/all-events/${start}-${start + 1}/${slug(show.title)}`];
    },
    // A missing page still answers with the building photo as og:image: never art for a show.
    genericImage: /Sig_Building/i,
  },
  // Venues behind imageless scored UK/Chicago/DC rows (audit 2026-11-03). Each is a plain
  // "site:<domain> <title>" search: a wrong or dead domain only yields no hit and the generic
  // chain runs as before. Anchored so a bare name cannot capture another venue.
  { re: /^home\b(?:,|\s*$)/i, city: 'Manchester, UK', domain: 'homemcr.org', sample: 'HOME, Manchester' },
  { re: /\boctagon theat(?:re|er)\b/i, city: 'Bolton, UK', domain: 'octagonbolton.co.uk', sample: 'Octagon Theatre, Bolton' },
  { re: /^(?:egg theat(?:re|er)|ustinov)\b/i, city: 'Bath, UK', domain: 'theatreroyal.org.uk', sample: 'Egg Theatre, Bath' },
  { re: /\ba red orchid theat(?:re|er)\b/i, city: 'Chicago, IL', domain: 'aredorchidtheatre.org', sample: 'A Red Orchid Theatre, Chicago, IL' },
  { re: /\bfilament theat(?:re|er)\b/i, city: 'Chicago, IL', domain: 'filamenttheatre.org', sample: 'Filament Theatre, Chicago, IL' },
  { re: /\bfactory theat(?:re|er)\b/i, city: 'Chicago, IL', domain: 'thefactorytheater.com', sample: 'Factory Theater, Chicago, IL' },
  { re: /\btheat(?:re|er) wit\b/i, city: 'Chicago, IL', domain: 'theaterwit.org', sample: 'Theater Wit, Chicago, IL' },
  { re: /\bgreenhouse theat(?:re|er)\b/i, city: 'Chicago, IL', domain: 'greenhousetheater.org', sample: 'The Greenhouse Theater Center, Chicago, IL' },
  // Northlight Theatre plays at The Skokie (North Shore Center).
  { re: /^the skokie\b/i, city: 'Skokie, IL', domain: 'northlight.org', sample: 'The Skokie, Skokie, IL' },
  { re: /\bkeegan theat(?:re|er)\b/i, city: 'Washington, DC', domain: 'keegantheatre.com', sample: 'Keegan Theatre, Washington, DC' },
  { re: /\batlas performing arts\b/i, city: 'Washington, DC', domain: 'atlasarts.org', sample: 'Atlas Performing Arts Center, Washington, DC' },
  { re: /\bsilver spring stage\b/i, city: 'Silver Spring, MD', domain: 'ssstage.org', sample: 'Silver Spring Stage, Silver Spring, MD' },
  // BRO-7265: DC/LA houses whose production page og:image was that production's key art
  // when 36 thumbnail-only/venue-photo rows were sourced by hand (2026-11-19). Not listed:
  // houses whose og:image is a favicon, logo or absent (Woolly Mammoth, Victory, Skylight) or whose producer
  // is a renting company (Atlas, Gunston, El Portal, Madnani).
  { re: /\bolney theat(?:re|er)\b/i, city: 'Olney, MD', domain: 'olneytheatre.org', sample: 'Olney Theatre Center, Olney, MD' },
  { re: /\bround house theat(?:re|er)\b/i, city: 'Bethesda, MD', domain: 'roundhousetheatre.org', sample: 'Round House Theatre, Bethesda, MD' },
  { re: /\bgala hispanic theat(?:re|er)\b/i, city: 'Washington, DC', domain: 'galatheatre.org', sample: 'GALA Hispanic Theatre, Washington, DC' },
  { re: /^theat(?:re|er) 40\b/i, city: 'Beverly Hills, CA', domain: 'theatre40.org', sample: 'Theatre 40 at The Reuben Cordova Theatre, Beverly Hills, CA' },
  { re: /\blong beach playhouse\b/i, city: 'Long Beach, CA', domain: 'lbplayhouse.org', sample: 'Long Beach Playhouse, Long Beach, CA' },
  { re: /\bsouth coast repertory\b/i, city: 'Costa Mesa, CA', domain: 'scr.org', sample: 'South Coast Repertory, Costa Mesa, CA' },
  { re: /^the road (?:on magnolia|theat(?:re|er))\b/i, city: 'North Hollywood, CA', domain: 'roadtheatre.org', sample: 'The Road on Magnolia, North Hollywood, CA' },
  { re: /\bnocturne theat(?:re|er)\b/i, city: 'Glendale, CA', domain: 'thenocturnetheatre.com', sample: 'The Nocturne Theater, Glendale, CA' },
  { re: /^antaeus\b/i, city: 'Glendale, CA', domain: 'antaeus.org', sample: 'Antaeus Theater, Glendale, CA' },
  // BRO-6836: off-West-End houses with no TodayTix page for their one-night and studio shows. The generic chain
  // fell through to Google Images and served other works (a film still, a podcast cover, a rock drummer) while
  // the house's own page had the right art. namesShowOnly: the page's og:title must be this show (ogTitleNamesShow),
  // because these sites keep old productions up ("Aladdin 2021") and answer a miss with a house photo.
  { re: /^the other palace\b/i, city: 'London, UK', domain: 'theotherpalace.co.uk', sample: 'The Other Palace', namesShowOnly: true, pageUrls: (show) => [`https://theotherpalace.co.uk/${slug(show.title)}/`] },
  { re: /^kiln theat(?:re|er)\b/i, city: 'London, UK', domain: 'kilntheatre.com', sample: 'Kiln Theatre', namesShowOnly: true, pageUrls: (show) => [`https://kilntheatre.com/whats-on/${slug(show.title)}/`] },
  { re: /^riverside studios\b/i, city: 'London, UK', domain: 'riversidestudios.co.uk', sample: 'Riverside Studios', namesShowOnly: true, genericImage: /assets\/img\/logo/i },
  { re: /^southwark playhouse\b/i, city: 'London, UK', domain: 'southwarkplayhouse.co.uk', sample: 'Southwark Playhouse', namesShowOnly: true, pageUrls: (show) => [`https://southwarkplayhouse.co.uk/productions/${slug(show.title)}/`] },
  { re: /^lyric hammersmith\b/i, city: 'London, UK', domain: 'lyric.co.uk', sample: 'Lyric Hammersmith', namesShowOnly: true, pageUrls: (show) => [`https://lyric.co.uk/shows/${slug(show.title)}/`] },
];

// BRO-7878: listing sites that carry a page per production for every house in a city
// (theatreWashington.org/shows/<slug>), so a DC show on a house with no entry above still
// gets key art. The page has no og:image (only og:image:alt), so the art is the first
// Drupal file in the body, re-pointed from its cropped style to the original upload.
const LISTING_SOURCES = [
  {
    name: 'theatreWashington', city: /,\s*Washington,\s*DC\s*$/i, sample: 'Arena Stage, Washington, DC',
    pageUrls: (show) => {
      const full = slug(show.title);
      const bare = full.replace(/^(?:the|a|an)-/, '');
      return [...new Set([full, bare].filter(Boolean))].map((s) => `https://theatrewashington.org/shows/${s}`);
    },
    // pageText must carry the show title: a 404 body or another show's page is never art for this one.
    extractImage: (html, baseUrl, show) => {
      if (show && show.title) {
        const page = String(html || '').toLowerCase();
        if (!page.includes(String(show.title).toLowerCase())) return null;
        // Same title, other company or year (a revival at another house): the page must name this venue too.
        const house = String(show.venue || '').split(',')[0].replace(/\s+(?:theat(?:re|er)|center|centre|stage)\b.*$/i, '').trim().toLowerCase();
        if (house && !page.includes(house)) return null;
      }
      const m = String(html || '').match(/["'](?:https?:\/\/theatrewashington\.org)?(\/sites\/default\/files\/(?:styles\/[^/"']+\/public\/)?[^"'?]+\.(?:jpe?g|png|webp))(?:\?[^"']*)?["']/i);
      if (!m) return null;
      try { return new URL(m[1].replace(/\/styles\/[^/]+\/public\//, '/'), baseUrl).href; } catch { return null; }
    },
  },
];

function listingSource(show) {
  return LISTING_SOURCES.find((l) => l.city.test(show && show.venue || '')) || null;
}

function imageOnlyVenue(venue) {
  return IMAGE_ONLY_VENUES.find((v) => v.re.test(venue || '')) || null;
}

/**
 * True when a page's og:title is this show: the whole title, or all but its last " - House" / " | House" part
 * ("Aladdin - 2021 - Lyric" is an old production, not "Aladdin"). Pure.
 */
function ogTitleNamesShow(html, show) {
  const tag = (String(html || '').match(/<meta[^>]*property=["']og:title["'][^>]*>/i) || [''])[0];
  const m = tag.match(/content="([^"]*)"/i) || tag.match(/content='([^']*)'/i);
  const want = slug(show && show.title);
  if (!m || !want) return false;
  const parts = decodeHtmlEntities(m[1]).split(/\s+[-|\u2013\u2014]\s+/);
  return [parts, parts.slice(0, -1)].some((p) => slug(p.join(' ')) === want);
}

/**
 * True when a show's official page is about this run: a heading names the show (the same test the
 * synopsis reader applies to officialUrl) and no heading carries another season's year ("Aladdin
 * 2024" left up at the same address). A bare site root must lead with the title, because a
 * theatre's home page also lists its shows in headings. Pure.
 */
function officialPageNamesShow(html, show, url) {
  const { pageNamesShow, pageHeadings, norm } = require('./venue-page-synopsis');
  if (!pageNamesShow(String(html || ''), show && show.title)) return false;
  const heads = pageHeadings(String(html || ''));
  const runYears = [show.previewsStartDate, show.openingDate, show.closingDate].map((d) => Number(String(d || '').slice(0, 4))).filter(Boolean);
  const title = norm(show.title); // the same folding as the headings, apostrophes included
  if (runYears.length) {
    const ok = new Set([...runYears, ...(title.match(/\b20\d\d\b/g) || []).map(Number)]);
    const lo = Math.min(...runYears), hi = Math.max(...runYears);
    for (const y of heads.join(' ').match(/\b20\d\d\b/g) || []) if (!ok.has(Number(y)) && (y < lo || y > hi)) return false;
  }
  return !require('./full-size-poster').isSiteRoot(url) || heads.some((h) => h === title || h.startsWith(`${title} `));
}

/**
 * The show's own page as a poster source, or null (BRO-10576: 46 open shows had no poster while their
 * stored official page carried the art). atgtickets.com is a theatre owner's own show page here, though the
 * synopsis reader skips it as a ticket seller. Pure.
 */
function officialPageSource(show) {
  const url = show && typeof show.officialUrl === 'string' ? show.officialUrl.trim() : '';
  if (!url || !(require('./venue-page-synopsis').isOwnPageUrl(url) || /^https:\/\/(?:www\.)?atgtickets\.com\//i.test(url))) return null;
  if (require('./venue-page-synopsis').norm(show.title).length < 4) return null; // pageNamesShow refuses a title this short ("Elf")
  return { url, label: 'official page', confirm: true, namesShow: (html) => officialPageNamesShow(html, show, url) };
}

/** True when verifyImage looked at the picture and said yes. It answers match:true on an outage or a missing key. Pure. */
function artConfirmed(v) {
  return Boolean(v && v.match === true && !require('./verify-image').isVerifierError(v));
}

/**
 * True when an off-West-End show should be sourced from its house's own page before the generic chain: the
 * house is listed above or the show has an official page, TodayTix has no page for it, and it has no poster or thumbnail yet. Pure.
 */
function useHousePageFirst(show, { hasTodayTix = false } = {}) {
  if (!show || show.category !== 'off-west-end' || hasTodayTix) return false;
  const images = show.images || {};
  if (images.poster || images.thumbnail) return false;
  const venue = imageOnlyVenue(show.venue);
  return Boolean((venue && venue.namesShowOnly) || officialPageSource(show));
}

module.exports = { officialPageNamesShow, officialPageSource, artConfirmed, ogTitleNamesShow, useHousePageFirst, IMAGE_ONLY_VENUES, LISTING_SOURCES, imageOnlyVenue, listingSource, slug };
