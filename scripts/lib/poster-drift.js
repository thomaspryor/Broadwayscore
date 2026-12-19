'use strict';
/**
 * BRO-9583 class fix: TodayTix replaces a long-running show's key art (cast change, new campaign), but the
 * image pipeline only fetched art for shows missing it, so the old poster stayed forever (Oh, Mary!,
 * Jinkx Monsoon art served after Bowen Yang took over). A row has "drifted" when the portrait file TodayTix
 * serves now differs from the one data/image-sources.json recorded. Pure: callers pass the data in.
 */
const { isTodayTixAsset } = require('./image-source-match');

/**
 * Asset identity of a URL: path without host or query, lowercased ('{spaceId}/{assetId}/{hash}/{file}').
 * A re-upload changes the asset id and hash even when the file name is reused, so the file name alone is not enough.
 */
function assetFileName(url) {
  if (!url || typeof url !== 'string') return '';
  try { return decodeURIComponent(url.split('?')[0].replace(/^(https?:)?\/\/[^/]+/i, '')).toLowerCase(); } catch { return ''; }
}

/**
 * True when the recorded poster is a TodayTix asset whose file name differs from the one TodayTix serves now.
 * A non-TodayTix or missing recorded source is not drift (the unsourced rotation owns that case).
 */
function posterHasDrifted(recordedPoster, livePoster) {
  if (!recordedPoster || !isTodayTixAsset(recordedPoster)) return false;
  const live = assetFileName(livePoster);
  const recorded = assetFileName(recordedPoster);
  return !!live && !!recorded && live !== recorded;
}

/**
 * Portrait URL TodayTix serves now, by listing id, for both markets. A failed market or page keeps what was
 * already read (partial results), and reports it in `errors` so the caller can say coverage was incomplete.
 * `fetchImpl` is injectable for tests.
 */
async function fetchLivePosters({ fetchImpl = fetch, locations = [1, 2], maxOffset = 2000 } = {}) {
  const posters = {};
  const errors = [];
  for (const loc of locations) {
    try {
      for (let offset = 0; offset < maxOffset; offset += 100) {
        const res = await fetchImpl(`https://api.todaytix.com/api/v2/shows?location=${loc}&limit=100&offset=${offset}`, { signal: AbortSignal.timeout(20000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const j = await res.json();
        if (!j || !Array.isArray(j.data)) throw new Error('no data array in response');
        for (const s of j.data) {
          const u = s && s.images && s.images.productMedia && s.images.productMedia.posterImage && s.images.productMedia.posterImage.file && s.images.productMedia.posterImage.file.url;
          if (typeof u === 'string' && u.trim()) posters[String(s.id)] = u.startsWith('//') ? `https:${u}` : u;
        }
        if (j.data.length < 100) break;
      }
    } catch (e) { errors.push(`location ${loc}: ${e.message}`); }
  }
  return { posters, errors };
}

/**
 * A pinned row (PINNED_IMAGES) is skipped by the fetcher so a hand-picked thumbnail is never overwritten. That
 * also froze rows whose pinned art IS the TodayTix catalogue art (oh-mary-2024: pinned, Jinkx art on the site
 * after TodayTix moved to Bowen Yang). The pin may lapse for exactly that case: the recorded poster is TodayTix
 * art, neither recorded poster nor thumbnail is a hand note, and the catalogue serves a different poster now.
 */
function pinLapsesForKeyArtChange(sources, apiEntry) {
  const entry = sources || {};
  if ([entry.poster, entry.thumbnail].some((v) => typeof v === 'string' && /^manual:/i.test(v))) return false;
  return posterHasDrifted(entry.poster, apiEntry && apiEntry.poster);
}

module.exports = { assetFileName, posterHasDrifted, fetchLivePosters, pinLapsesForKeyArtChange };
