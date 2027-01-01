/** Detect a byline that is the whole title or a prefix of at least two words. */
function words(value) {
  return typeof value === 'string' ? (value.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || []) : [];
}
function isTitleByline(name, title) {
  const n = words(name), t = words(title);
  return n.length > 0 && n.length <= t.length && (n.length === t.length || n.length >= 2)
    && n.every((word, i) => word === t[i]);
}
function findTitleBylines(reviews, shows) {
  const titles = new Map(shows.map(show => [show.id, show.title]));
  return reviews.filter(review => isTitleByline(review.criticName, titles.get(review.showId)));
}
function guardTitleByline(filePath, record, getShow) {
  if (!record) return false;
  const path = require('path');
  const show = getShow(path.basename(path.dirname(filePath)));
  if (!show || !isTitleByline(record.criticName, show.title)) return false;
  record.criticName = 'Unknown';
  return true;
}
module.exports = { isTitleByline, findTitleBylines, guardTitleByline };

// Read-only audit of published reviews. No private review text is printed.
if (require.main === module) {
  const path = require('path');
  const root = path.resolve(__dirname, '../..');
  const shows = require(path.join(root, 'data/shows.json')).shows;
  const reviews = require(path.join(root, 'data/reviews.json')).reviews;
  const titles = new Map(shows.map(show => [show.id, show.title]));
  const hits = findTitleBylines(reviews, shows);
  for (const r of hits) console.log(`${r.showId}\t${titles.get(r.showId)}\t${r.outletId}\t${r.criticName}`);
  console.log(`Title bylines: ${hits.length} of ${reviews.length} reviews`);
}
