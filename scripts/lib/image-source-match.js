'use strict';
/**
 * Production-level matching for the title-keyed image caches in
 * fetch-show-images-auto.js (BRO-2242, BRO-4851).
 *
 * Mezzanine and Theatr are looked up by normalized title, so every production
 * of a title is a candidate. Picking by title alone put New York art on London
 * rows: Theatr (an NYC-only app) gave the 2025 Haymarket Othello the Denzel
 * Washington Broadway poster and the 2024 Haymarket Godot the Keanu Reeves one,
 * and Mezzanine's Broadway tie-break gave the 2025 Old Vic Oedipus the Studio 54
 * poster. These functions pick the candidate for THIS production: venue first,
 * then market, then the nearest date.
 *
 * Pure, no I/O (CLAUDE.md §15); scripts/lib/image-source-match.test.mjs.
 */

const { todaytixMarket } = require('./todaytix-market');
const { findOtherSameTitleProduction } = require('./canon-poster-art');
const { isStockPhotoSource } = require('./stock-photo-source');

const STOCK_PHOTO_REASON = 'watermarked stock-photo agency preview';
const TODAYTIX_PLACEHOLDER_REASON = 'TodayTix generated placeholder card';
// TodayTix draws a purple card with only the title for a listing it has no art
// for: <listing id>_<role>_<W>x<H>.png in its asset space (BRO-10161).
const TODAYTIX_PLACEHOLDER_FILE_RE = /\/\d+_(poster|square|hero|header|event_card)_\d+x\d+\.png/i;

const DAY = 86400000;
const MAX_DATE_GAP_DAYS = 730;
const AT_VENUE_MAX_GAP_DAYS = 1095;

/**
 * Venue name reduced to comparable tokens: accents folded, case dropped,
 * "the" and "theatre"/"theater" removed, punctuation collapsed. "The Old Vic"
 * and "Old Vic Theatre" both become "old vic"; "Noël Coward Theatre" and
 * "Noel Coward" match. Compared for equality, so "Old Vic" never matches
 * "Young Vic" and "Apollo" never matches "Apollo Victoria".
 */
function normalizeVenueName(name) {
  return String(name || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((t) => t && t !== 'the' && t !== 'theatre' && t !== 'theater')
    .join(' ');
}

function venuesMatch(a, b) {
  const na = normalizeVenueName(a);
  return !!na && na === normalizeVenueName(b);
}

/** The show's own date: opening night, else first preview. */
function showDateMs(show) {
  const t = Date.parse((show && (show.openingDate || show.previewsStartDate)) || '');
  return Number.isNaN(t) ? null : t;
}

// Mezzanine openedAt is { __type: 'Date', iso } from the Parse API but a plain
// ISO string from the diary-shows.json fallback; handle both.
function mezzDateMs(openedAt) {
  if (!openedAt) return null;
  const iso = typeof openedAt === 'object' ? openedAt.iso : openedAt;
  const t = Date.parse(iso || '');
  return Number.isNaN(t) ? null : t;
}

/**
 * Which city each normalized venue name belongs to, learned from shows.json:
 * 'london' or 'nyc' when every row at that venue is in one city, absent when
 * both (the Lyceum, the Palace) or never seen (renamed houses like the Martin
 * Beck). Mezzanine's isBroadway flag is unreliable for old productions (the
 * 2002 Martin Beck Man of La Mancha is false), so the venue decides.
 */
function buildVenueCityIndex(shows) {
  const seen = new Map();
  for (const s of shows || []) {
    const v = normalizeVenueName(s && s.venue);
    if (!v) continue;
    const city = todaytixMarket(s);
    seen.set(v, seen.has(v) && seen.get(v) !== city ? 'both' : city);
  }
  const index = new Map();
  for (const [v, c] of seen) if (c !== 'both') index.set(v, c);
  return index;
}

/**
 * Pick the Mezzanine production that is THIS show, or null.
 *  1. A candidate at the show's own venue (nearest date among them), unless
 *     its date is more than 3 years from the show's.
 *  2. Otherwise by city (venueCity, from buildVenueCityIndex): a row never
 *     takes a candidate at a venue known to be in the other city. A London row
 *     also drops isBroadway and undated candidates.
 *  3. Nearest full date; ties prefer Broadway only for NYC rows, then ratings.
 *  4. Rejected when more than 2 years from the show, when only undated
 *     candidates remain for a closed show that opened more than 2 years before
 *     nowMs, or when the show has no date and several candidates remain.
 * @returns {{candidate: object|null, reason: string}}
 */
function pickMezzanineCandidate(show, candidates, venueCity, { nowMs = Date.now() } = {}) {
  const list = (candidates || []).filter((c) => c && c.artUrl);
  if (list.length === 0) return { candidate: null, reason: 'no candidates with art' };
  const showMs = showDateMs(show);
  const london = todaytixMarket(show) === 'london';
  const gap = (c) => {
    const m = mezzDateMs(c.openedAt);
    return showMs != null && m != null ? Math.abs(showMs - m) / DAY : Infinity;
  };
  const nearest = (pool, preferBroadway) => pool.slice().sort((a, b) =>
    (gap(a) - gap(b))
    || (preferBroadway ? (b.isBroadway === true) - (a.isBroadway === true) : 0)
    || ((b.ratingsCount || 0) - (a.ratingsCount || 0)))[0];

  // A house plays many productions of one title (Chicago opened at the 46th
  // Street, now the Richard Rodgers, in 1975 and again in 1996), so a venue
  // match still has to be near the show's own date. The window is wider than
  // MAX_DATE_GAP_DAYS: Girl from the North Country's 2020 Belasco run reopened
  // there as the 2022 row after the pandemic shutdown.
  const atVenue = list.filter((c) => venuesMatch(c.theater, show && show.venue)
    && !(gap(c) !== Infinity && gap(c) > AT_VENUE_MAX_GAP_DAYS));
  if (atVenue.length > 0) {
    return { candidate: nearest(atVenue, false), reason: `venue match (${atVenue[0].theater})` };
  }

  const cityOf = (c) => (venueCity ? venueCity.get(normalizeVenueName(c.theater)) : undefined);
  const otherCity = london ? 'nyc' : 'london';
  const pool = list.filter((c) => cityOf(c) !== otherCity
    && (!london || (c.isBroadway !== true && mezzDateMs(c.openedAt) != null)));
  if (pool.length === 0) return { candidate: null, reason: 'no candidate for this market' };
  if (showMs == null && pool.length > 1) {
    return { candidate: null, reason: `${pool.length} candidates but show has no date` };
  }
  const best = nearest(pool, !london);
  const g = gap(best);
  if (g !== Infinity && g > MAX_DATE_GAP_DAYS) {
    return { candidate: null, reason: `best candidate is ${Math.round(g)} days off` };
  }
  // Away from the show's venue, an undated candidate is no evidence for a
  // closed production that opened years ago: the tie-break gave chicago-1975
  // the 2023 Ambassador poster. Running shows and recent ones keep it, since
  // Mezzanine's current listings (diary-shows.json) carry no date.
  if (g === Infinity && show.status === 'closed' && showMs != null
    && nowMs - showMs > MAX_DATE_GAP_DAYS * DAY) {
    return { candidate: null, reason: 'only undated candidates elsewhere for a closed show over 2 years old' };
  }
  return { candidate: best, reason: g === Infinity ? 'undated' : `date gap ${Math.round(g)}d` };
}

/**
 * May this Theatr record supply art for this show? Theatr lists current New
 * York productions only, so:
 *  - a record at the show's own venue is always fine;
 *  - a London row never takes one;
 *  - a closed row takes one only when no other production shares its title
 *    (otherwise the record is most likely the later production).
 */
function theatrEligible(show, candidate, allShows) {
  if (!show || !candidate) return false;
  if (candidate.venue && venuesMatch(candidate.venue.name, show.venue)) return true;
  if (todaytixMarket(show) === 'london') return false;
  if (show.status === 'closed' && findOtherSameTitleProduction(show, allShows || [])) return false;
  return true;
}

/** A source URL without its query string, for comparing two image URLs. */
// Show Score serves the same poster_image path from more than one CloudFront
// host (d4ov6iqsvotvt, later dalyklerwhmui), so the host is not compared.
const sourceBase = (u) => String(u || '').split('?')[0]
  .replace(/^https?:\/\/(?:d4ov6iqsvotvt|dalyklerwhmui)\.cloudfront\.net\/uploads\/show\//i, 'showscore:/uploads/show/');

/** Null the slots of a fetched candidate that hold a TodayTix placeholder card (mutates). */
function dropPlaceholderSlots(images) {
  if (!images) return images;
  for (const k of ['thumbnail', 'poster', 'hero']) {
    if (isTodayTixPlaceholder(images[k]) || isTodayTixPlaceholder((images._fileSources || {})[k])) images[k] = null;
  }
  return images;
}

/** Image source URLs a person rejected for this show (show.rejectedImageUrls), or a stock-photo agency's, refused for every show. */
function isRejectedImage(images, show) {
  if (images && isStockPhotoSource(images.thumbnail, images.poster, images.hero)) return true;
  if (images && [images.thumbnail, images.poster, images.hero].some(isTodayTixPlaceholder)) return true;
  const rejected = show && Array.isArray(show.rejectedImageUrls) ? show.rejectedImageUrls : [];
  if (rejected.length === 0 || !images) return false;
  const set = new Set(rejected.map(sourceBase));
  return ['thumbnail', 'poster', 'hero'].some((k) => images[k] && set.has(sourceBase(images[k])));
}

/**
 * May archive-show-images.js keep the file already on disk instead of
 * downloading the CDN URL a fetch just put in shows.json? Only when that file
 * was downloaded from this same URL (recordedSource, from image-sources.json).
 * A fetch that picks new art for a row whose file name is unchanged (a .jpg
 * replacing a .jpg) otherwise left the old art on the site while
 * image-sources.json named the new source: the 2026-10-08 re-fetch did this to
 * 20+ historical Broadway rows (BRO-2242).
 */
function canReuseArchivedFile({ recordedSource, incomingUrl, fileExists, force }) {
  if (force || !fileExists) return false;
  return !!recordedSource && sourceBase(recordedSource) === sourceBase(incomingUrl);
}

/**
 * May a file found on disk fill a null shows.json image (page builder's hero
 * fallback, pre-deploy-check's orphan fix)? Not when the file's recorded
 * source (image-sources.json) is one a person rejected for this show: the
 * rejection nulls shows.json, and the disk fallback put 53 historical rows'
 * other-production banners straight back (BRO-2242).
 */
function mayServeDiskImage(show, recordedSource) {
  return !refusedSourceReason(show, recordedSource);
}

/**
 * A row has a poster but no thumbnail, and the fetcher derives one from the
 * poster. May it point at a thumbnail file already on disk instead of copying?
 * Not when that file's recorded source is rejected for this show: the leftover
 * file is the art a person removed, and the fallback put get-up-stand-up's
 * rejected Bob Marley concert photo back this way (BRO-4884).
 * Returns 'copy' (write the poster over it) or 'reuse'.
 */
function thumbnailFallbackAction(show, { targetExists, targetRecordedSource }) {
  if (!targetExists) return 'copy';
  return mayServeDiskImage(show, targetRecordedSource) ? 'reuse' : 'copy';
}

/** A recorded source a downloader can fetch (not manual:<note> or a label). */
const isDownloadableSource = (u) => typeof u === 'string' && /^https?:\/\//i.test(u);

/**
 * The show id whose directory holds a local image path ("/images/shows/<id>/x.jpg"),
 * or null. A lineage row can point at a linked production's file, and that
 * file's provenance is recorded under the owner's id, not the row's.
 */
function imagePathOwner(p) {
  const m = typeof p === 'string' && p.match(/^\/images\/shows\/([^/]+)\//);
  return m ? m[1] : null;
}

/** The recorded source (image-sources.json) of the file show.images[format] serves. */
function recordedSourceFor(show, format, sources) {
  const owner = imagePathOwner(show && show.images && show.images[format]);
  const v = owner && sources && sources[owner] ? sources[owner][format] : null;
  return typeof v === 'string' ? v : null;
}

/**
 * May the fetcher keep the local file a show already serves for this format
 * when a re-fetch does not replace it? Not when that file's recorded source is
 * one a person rejected for this show: applyImages kept Kyoto's and the West
 * End Gatsby's New York banners this way after their rejection (BRO-4901).
 * No recorded source means unknown provenance, not rejected, so it is kept.
 */
function keepExistingImage(show, format, sources) {
  const existing = show && show.images && show.images[format];
  if (!imagePathOwner(existing)) return false;
  const recorded = recordedSourceFor(show, format, sources);
  return !recorded || !refusedSourceReason(show, recorded);
}

// TodayTix's catalogue images live in this Contentful space; an image search
// hit can also be recorded as a todaytix.com show page. The catalogue lists
// only productions on sale now (BRO-5080).
// The API also hands out protocol-relative URLs (//images.ctfassets.net/...).
const TODAYTIX_ASSET_RE = /^(?:(?:https?:)?\/\/images\.ctfassets\.net\/6pezt69ih962\/|google-images:https?:\/\/(?:www\.)?todaytix\.com\/)/i;
const isTodayTixAsset = (u) => typeof u === 'string' && TODAYTIX_ASSET_RE.test(u);
function isTodayTixPlaceholder(u) {
  return isTodayTixAsset(u) && TODAYTIX_PLACEHOLDER_FILE_RE.test(u);
}
// TodayTix began selling Broadway tickets in September 2013. A row that closed
// before then was never in its catalogue, so TodayTix art on it is always
// another production's (BRO-7846: Follies 2011 carried the 2017 NT Live
// banner, Grease 2007 an anti-vaping campaign).
const TODAYTIX_FIRST_SALE = '2013-09-01';
// TodayTix reached London's West End on 2015-06-01 (BusinessWire release that
// day). handbagged-west-end-2014 (closed Aug 2014) carried the 2019 Kiln
// revival's "comedy returns" key art. Other markets keep the earlier date,
// which flags less.
const TODAYTIX_FIRST_SALE_BY_MARKET = { 'west-end': '2015-06-01' };
const todayTixFirstSale = (show) => TODAYTIX_FIRST_SALE_BY_MARKET[show && show.market] || TODAYTIX_FIRST_SALE;

/**
 * Why a TodayTix catalogue file on this row is another production's, or null.
 * - the row closed before TodayTix sold tickets;
 * - the row is closed, rejected a TodayTix source, and its poster and
 *   thumbnail are both cleared: the fetcher took poster, thumbnail and hero
 *   from one catalogue match, and a cleanup removed only the first two. The
 *   BRO-5089 sweep left 27 heroes this way (BRO-7846). A row that still has a
 *   poster rejected a stray file only (once-upon-a-mattress-2024 rejected a
 *   banner and kept its own key art), so it is not flagged.
 * A file whose recorded source is "manual:<note>" is not TodayTix and is kept.
 */
function wrongEraTodayTixReason(show, source) {
  if (!show || !isTodayTixAsset(source) || show.status !== 'closed') return null;
  const closed = String(show.closingDate || '').slice(0, 10);
  if (closed && closed < todayTixFirstSale(show)) return 'TodayTix art on a row that closed before TodayTix sold tickets';
  const images = show.images || {};
  if (!images.poster && !images.thumbnail && (show.rejectedImageUrls || []).some(isTodayTixAsset)) {
    return 'TodayTix art left after the same catalogue match\'s poster was rejected';
  }
  return null;
}

/**
 * Why this row must not serve a file recorded from `source`, or null: a person
 * rejected the source for the row, or it is TodayTix art that cannot be the
 * row's (judged by `owner` too, the row whose folder holds the file, when that
 * is another row). One rule for the audit, the deploy re-attach, the
 * archiver's re-download and the fetcher's keep: the archiver once checked
 * only the rejected list and re-downloaded 2007-era rows' wrong TodayTix art
 * the wrong-era audit had just cleared, and copied a parent's banner onto two
 * tours with no recorded source (BRO-7846).
 */
function refusedSourceReason(show, source, owner = null) {
  if (!show || typeof source !== 'string' || !source) return null;
  if (isStockPhotoSource(source)) return STOCK_PHOTO_REASON;
  if (isTodayTixPlaceholder(source)) return TODAYTIX_PLACEHOLDER_REASON;
  if (isRejectedImage({ hero: source }, show)) return 'recorded from rejected';
  return wrongEraTodayTixReason(show, source)
    || (owner && owner !== show ? wrongEraTodayTixReason(owner, source) : null);
}

/**
 * What the archiver does with a show's image field (BRO-7871).
 * 'fetch': a remote URL, download it. 'check-existing': a local path whose file
 * is on disk, keep it (after the aspect gate). 'redownload': a local path to
 * re-fetch from its recorded source, because the file is missing or --force was
 * given. A local path must never be 'fetch' (fetch('/images/...') cannot parse).
 */
function localImageAction(url, { force = false, fileExists = false, ownsFile = true } = {}) {
  if (typeof url !== 'string' || !url.startsWith('/images/')) return 'fetch';
  // --force refreshes a row's own files; a file borrowed from another row is
  // refreshed through its owner, never copied into this row's folder.
  if (force) return fileExists && !ownsFile ? 'check-existing' : 'redownload';
  return fileExists ? 'check-existing' : 'redownload';
}

/**
 * The archiver found shows.json pointing at a local file that is not on disk.
 * Re-download it from the recorded source? The source is recorded under the
 * file's owner (a row may serve another row's file, BRO-4901); the new file
 * is written to this row's own folder, so the caller must record the source
 * under this row's id. Returns { sourceUrl } to download or { skip: why }.
 */
function missingFileRedownload(show, format, localPath, sources, showsById) {
  const ownerId = imagePathOwner(localPath) || show.id;
  const sourceUrl = sources && sources[ownerId] ? sources[ownerId][format] : null;
  if (!sourceUrl) return { skip: 'no source URL' };
  if (!isDownloadableSource(sourceUrl)) return { skip: 'recorded source is not downloadable' };
  const owner = ownerId !== show.id && showsById ? showsById.get(ownerId) : null;
  // The owning row dropped this file (a cleanup nulled it and deleted it):
  // a row that borrowed it must not bring it back under its own folder.
  if (owner && (owner.images || {})[format] !== localPath) return { skip: `${ownerId} no longer serves this file` };
  const why = refusedSourceReason(show, sourceUrl, owner);
  return why ? { skip: `recorded source is refused for this show (${why})` } : { sourceUrl };
}

/**
 * BRO-10153 (reader feedback #1259): the fetcher used to copy a row's poster to
 * its thumbnail without recording where the copy came from. When a cleanup then
 * rejected and cleared the poster, the copy stayed on the page and no source
 * check could see it: Beauty and the Beast (1994) showed a 2025 Players Theatre
 * show's poster, Show Boat (1994) a 2020s revival's. A looked-at, right file is
 * recorded as "manual:<note>" and is not flagged. Returns a reason or null.
 */
function orphanedThumbnailReason(show, format, p) {
  if (format !== 'thumbnail' || imagePathOwner(p) !== show.id || (show.images && show.images.poster)) return null;
  if (!Array.isArray(show.rejectedImageUrls) || show.rejectedImageUrls.length === 0) return null;
  return 'thumbnail with no recorded source left after this row\'s poster was rejected';
}

/** Theater Diary records by art URL, for diaryOtherProductionReason. */
function buildDiaryArtIndex(records) {
  const index = new Map();
  for (const r of records || []) {
    const k = sourceBase(r && r.artUrl);
    if (k) index.set(k, [...(index.get(k) || []), r]);
  }
  return index;
}

/**
 * Why a picture recorded from Theater Diary belongs to another production, or null. The diary was once matched
 * on title alone, so a 1970s run got its revival's poster, and pickMezzanineCandidate's venue and date rules only
 * ran on new fetches. This replays them over what is already on the site (BRO-10530: 121 wrong files).
 * A tour is skipped: it plays under the Broadway run's own art. `diary` is { index, venueCity }.
 */
function diaryOtherProductionReason(show, source, diary) {
  if (!show || show.category === 'tour') return null;
  const records = diary && diary.index.get(sourceBase(source));
  if (!records) return null;
  const { candidate, reason } = pickMezzanineCandidate(show, records, diary.venueCity);
  if (candidate) return null;
  const r = records[0];
  const at = mezzDateMs(r.openedAt);
  return `Theater Diary art of another production (${r.theater || 'no venue'}${at ? ` ${new Date(at).getUTCFullYear()}` : ''}: ${reason})`;
}

/**
 * Local image fields in use whose recorded source is in the row's
 * rejectedImageUrls: either the art is still the rejected production, or a
 * hand fix replaced the file without updating image-sources.json. Both need a
 * person (BRO-4901). Also fields whose recorded source is TodayTix catalogue
 * art that cannot be this row's (wrongEraTodayTixReason, BRO-7846), and a
 * thumbnail nobody recorded a source for on a row whose poster was rejected
 * (orphanedThumbnailReason, BRO-10153). With `diary`, also Theater Diary art of
 * another production (diaryOtherProductionReason, BRO-10530).
 * Returns [{ id, format, path, source, why }].
 */
function findRejectedSourcesInUse(shows, sources, { diary = null } = {}) {
  const out = [];
  const byId = new Map((shows || []).filter(Boolean).map((s) => [s.id, s]));
  for (const show of shows || []) {
    if (!show || !show.images) continue;
    for (const format of ['poster', 'thumbnail', 'hero']) {
      const p = show.images[format];
      if (!imagePathOwner(p)) continue;
      const source = recordedSourceFor(show, format, sources);
      if (!source) {
        const orphan = orphanedThumbnailReason(show, format, p);
        if (orphan) out.push({ id: show.id, format, path: p, source: 'no recorded source', why: orphan });
        continue;
      }
      // A row can serve another row's file (a tour borrowing its parent's
      // hero). Judge the art by the row that owns the file too: the borrower
      // may be a recent tour, but the art is still the 2007 row's wrong
      // TodayTix match (legally-blonde-tour-2022, BRO-7846).
      const why = refusedSourceReason(show, source, byId.get(imagePathOwner(p)))
        || diaryOtherProductionReason(show, source, diary);
      if (why) out.push({ id: show.id, format, path: p, source, why });
    }
  }
  return out;
}

/**
 * Clear every field still serving a stock-photo agency's preview. Run after a
 * fetch: one that found nothing never reaches applyImages, so the watermark
 * stayed on the page. Returns [{ id, format, source }].
 */
function clearStockPhotos(shows, sources) {
  const rows = findRejectedSourcesInUse(shows, sources).filter((r) => r.why === STOCK_PHOTO_REASON);
  // A field can also hold the agency's own URL, before the archiver saves a copy.
  for (const s of shows) for (const [format, u] of Object.entries((s && s.images) || {})) {
    if (isStockPhotoSource(u)) rows.push({ id: s.id, format, source: u });
  }
  const byId = new Map(shows.filter(Boolean).map((s) => [s.id, s]));
  for (const r of rows) byId.get(r.id).images[r.format] = null;
  return rows;
}

/**
 * images._fileSources ({ format: { path, source } }) is how a fetch path that
 * writes a local file says where the bytes came from. The source URLs, for a
 * rejectedImageUrls check before the file is used.
 */
function fileSourceUrls(images) {
  const out = {};
  for (const [format, e] of Object.entries((images && images._fileSources) || {})) {
    if (e && typeof e.source === 'string') out[format] = e.source;
  }
  return out;
}

/**
 * Write images._fileSources into the image-sources map for every format whose
 * final value is still the file that fetch wrote (a format the caller kept
 * from before, or replaced, is left alone). Mutates sources; returns the
 * formats recorded.
 */
function recordFileSources(sources, images) {
  const recorded = [];
  if (!sources || !images) return recorded;
  for (const [format, e] of Object.entries(images._fileSources || {})) {
    const owner = e && imagePathOwner(e.path);
    if (!owner || typeof e.source !== 'string' || images[format] !== e.path) continue;
    sources[owner] = sources[owner] || {};
    sources[owner][format] = e.source;
    recorded.push(format);
  }
  return recorded;
}

/**
 * The source of the candidate a fetch just produced for one format, or null.
 * `value` is the candidate (a local /images/ path or a CDN URL); `fileSources`
 * is images._fileSources, whose entries are { path, source } and count only for
 * the file actually served (the rule recordFileSources uses).
 */
function freshSourceFor(format, value, fileSources) {
  const e = fileSources && fileSources[format];
  if (e && e.path === value && typeof e.source === 'string') return e.source;
  return typeof value === 'string' && /^https?:/.test(value) ? value : null;
}

/** IBDB is a Broadway database: any hit for a London row is another production. */
function ibdbEligible(show) {
  return todaytixMarket(show) !== 'london';
}

/** Title key Mezzanine rows are matched on (one rule for every Mezzanine reader). */
function normalizeMezzTitle(s) {
  return s.toLowerCase()
    .replace(/['\u2018\u2019\u201C\u201D!:,.;\-\u2013\u2014&+()]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^the\s+/, '')
    .trim();
}

/** Mezzanine records with art, grouped by normalizeMezzTitle(name). */
function buildMezzIndex(records) {
  const byNormTitle = new Map();
  for (const r of records) {
    if (!r.name || !r.artUrl) continue;
    const norm = normalizeMezzTitle(r.name);
    if (!byNormTitle.has(norm)) byNormTitle.set(norm, []);
    byNormTitle.get(norm).push(r);
  }
  return byNormTitle;
}

/**
 * BRO-8657: is a TodayTix catalogue title match another production's listing? Only asked when the row is pinned to
 * a different TodayTix id (that listing is off sale, so the title found another). `theater` is the matched listing's
 * theater from its detail page; unknown counts as a conflict. Cinderella at the London Palladium (pinned 45788)
 * title-matched the Lyric Hammersmith Cinderella (46954); Wild Rose's relisting (46615 -> 48493) is the same run.
 * @returns {string|null} why the match is refused, or null to accept it
 */
function pinnedListingConflict(show, matchedId, theater) {
  const pinned = show && show.todaytixId;
  if (!pinned || matchedId == null || String(matchedId) === String(pinned)) return null;
  if (!theater) return `listing ${matchedId} is not the pinned ${pinned} and its theater is unknown`;
  if (!show.venue || !venuesMatch(theater, show.venue)) return `listing ${matchedId} plays ${theater}, not ${show.venue || 'an unknown venue'}`;
  return null;
}

module.exports = {
  mezzDateMs,
  pinnedListingConflict,
  freshSourceFor,
  clearStockPhotos,
  normalizeMezzTitle,
  buildMezzIndex,
  sourceBase,
  buildVenueCityIndex,
  normalizeVenueName,
  venuesMatch,
  pickMezzanineCandidate,
  theatrEligible,
  isRejectedImage,
  isTodayTixAsset,
  isTodayTixPlaceholder,
  dropPlaceholderSlots,
  wrongEraTodayTixReason,
  refusedSourceReason,
  missingFileRedownload,
  localImageAction,
  TODAYTIX_FIRST_SALE,
  TODAYTIX_FIRST_SALE_BY_MARKET,
  canReuseArchivedFile,
  mayServeDiskImage,
  thumbnailFallbackAction,
  ibdbEligible,
  isDownloadableSource,
  imagePathOwner,
  recordedSourceFor,
  keepExistingImage,
  findRejectedSourcesInUse,
  buildDiaryArtIndex,
  diaryOtherProductionReason,
  orphanedThumbnailReason,
  fileSourceUrls,
  recordFileSources,
};
