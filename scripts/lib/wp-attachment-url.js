/**
 * BRO-9521: a WordPress image-attachment page (/2017/03/12/<post-slug>/<image-slug>/) is a photo
 * wrapper, not the review. URL discovery stored one for come-from-away-2017/nyt-theater--jonathan-mandell
 * and URL_FIND refused it (url_found_unreadable/too_short) on every pass; the parent post is the review.
 * Scoped to hosts verified to use /YYYY/MM/DD/<post>/<attachment>/ for photos (other hosts, e.g. nypost,
 * use /YYYY/MM/DD/<section>/<slug>/ and must not be rewritten).
 */
const ATTACHMENT_HOSTS = new Set(['newyorktheater.me', 'www.newyorktheater.me']);
const RE = /^(https?:\/\/[^/]+\/\d{4}\/\d{2}\/\d{2}\/[a-z0-9_-]+)\/([a-z0-9_.-]+)\/?$/i;
// WordPress routes that share the /<post>/<x>/ shape but are the post itself or another page of it
const NOT_ATTACHMENT = /^(\d+|feed|amp|embed|trackback|page|comment-page-\d+|print)$/i;

/** @returns {string} the parent post URL for an attachment URL, else the input unchanged. */
function wpAttachmentParentUrl(url) {
  if (typeof url !== 'string') return url;
  const bare = url.split(/[?#]/)[0];
  let host;
  try { host = new URL(bare).hostname.toLowerCase(); } catch { return url; }
  if (!ATTACHMENT_HOSTS.has(host)) return url;
  const m = bare.match(RE);
  return m && !NOT_ATTACHMENT.test(m[2]) ? m[1] + '/' : url;
}
module.exports = { wpAttachmentParentUrl, ATTACHMENT_HOSTS };
