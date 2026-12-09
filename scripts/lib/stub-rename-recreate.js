'use strict';
// BRO-9023: pollers re-created empty <outlet>--unknown.json stubs beside the file
// enrich-reviews had already renamed to <outlet>--<critic>.json (stamped
// _renamedFrom.file), when the stub's url was a variant (www, path segment, none)
// that URL-collision dedupe missed. Pure decision so writers, the write guard and
// the cleanup script share one rule.

// A record is disposable only when it carries no review evidence: no text, no
// score/stars and no aggregator excerpt (those would be lost by refusing/deleting it).
const EVIDENCE = /(^(fullText|text|assignedScore|llmScore|score|stars|aggregatorStars|rating)$)|Excerpt$/;
const hasBody = (d) => !!(d && typeof d === 'object' && Object.keys(d).some((k) => EVIDENCE.test(k) && d[k] != null && String(d[k]).trim() !== '' && d[k] !== false));
const outletOf = (filename) => String(filename).replace(/\.json$/i, '').split('--')[0];
const isUnknownStubName = (filename) => /--unknown\.json$/i.test(String(filename));

const hasUrl = (u) => typeof u === 'string' && u.trim().length > 0;

function parts(url) {
  try {
    const u = new URL(String(url).trim());
    return { host: u.hostname.replace(/^www\./i, '').toLowerCase(), segs: u.pathname.split('/').filter(Boolean).map((x) => x.toLowerCase()), full: `${u.hostname.replace(/^www\./i, '').toLowerCase()}${u.pathname.replace(/\/+$/, '')}${u.search}`.toLowerCase() };
  } catch { return null; }
}

/**
 * Could `a` and `b` be the same article? Same host (www ignored) and one path is a
 * whole-segment suffix of the other (a dropped /reviews/ prefix). Roots and query-only
 * urls (no path) must match in full, so ?p=1 and ?p=2 stay different articles.
 */
function urlVariantMatch(a, b) {
  const pa = parts(a); const pb = parts(b);
  if (!pa || !pb) return String(a).trim() === String(b).trim();
  if (pa.host !== pb.host) return false;
  if (!pa.segs.length || !pb.segs.length) return pa.full === pb.full;
  const [short, long] = pa.segs.length <= pb.segs.length ? [pa.segs, pb.segs] : [pb.segs, pa.segs];
  return short.every((seg, i) => seg === long[long.length - short.length + i]);
}

/**
 * Is `stubFilename` (with record `stubData`) a re-created text-less stub of an
 * article already filed under a renamed sibling? A url on both sides that does not
 * match means a different article: the stub is legitimate.
 * @returns {{file:string, reason:'renamedFrom'|'same-outlet-url-variant'}|null}
 */
function findRenamedSuccessor(stubFilename, stubData, siblings) {
  if (!isUnknownStubName(stubFilename) || hasBody(stubData)) return null;
  const outlet = outletOf(stubFilename).toLowerCase();
  const stubUrl = stubData && stubData.url;
  const compatible = (s) => !hasUrl(stubUrl) || !hasUrl(s.data.url) || urlVariantMatch(stubUrl, s.data.url);
  for (const s of siblings || []) {
    if (!s || s.file === stubFilename || !s.data) continue;
    const from = s.data._renamedFrom && s.data._renamedFrom.file;
    if (typeof from === 'string' && from.split('/').pop().toLowerCase() === stubFilename.toLowerCase() && compatible(s)) return { file: s.file, reason: 'renamedFrom' };
  }
  for (const s of siblings || []) {
    if (!s || s.file === stubFilename || !s.data || isUnknownStubName(s.file)) continue;
    if (outletOf(s.file).toLowerCase() !== outlet || !s.data._renamedFrom) continue;
    // A url-less stub has nothing to disprove the renamed sibling; a url must be a variant of it.
    if (!hasUrl(stubUrl) || (hasUrl(s.data.url) && urlVariantMatch(stubUrl, s.data.url))) return { file: s.file, reason: 'same-outlet-url-variant' };
  }
  return null;
}

module.exports = { findRenamedSuccessor, urlVariantMatch, hasBody, isUnknownStubName };
