'use strict';
const { isPublishedShowFile } = require('./markets');
const { versionedImagePath } = require('./versioned-image-path');

/**
 * Shows with a website page that the app feed leaves out, in the feed's short keys.
 * The app uses them to name a diary entry, draw its picture (`i`) and open its page (BRO-10189).
 */
function webOnlyPages(shows, inFeed) {
  const has = new Set(inFeed.map(s => s.id));
  return shows
    .filter(s => !has.has(s.id) && isPublishedShowFile(s.category))
    .map(s => ({
      id: s.id,
      ...(s.slug && s.slug !== s.id && { s: s.slug }),
      t: s.title,
      ...(s.venue && { v: s.venue }),
      ...(s.category && s.category !== 'broadway' && { c: s.category }),
      ...(s.openingDate && { od: s.openingDate }),
      ...(picture(s) && { i: versionedImagePath(picture(s)) }),
    }));
}

const picture = s => s.images?.poster || s.images?.thumbnail;

module.exports = { webOnlyPages };
