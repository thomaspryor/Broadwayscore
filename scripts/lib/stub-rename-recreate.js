'use strict';
// BRO-9023: pollers re-created empty <outlet>--unknown.json stubs beside the file
// enrich-reviews had already renamed to <outlet>--<critic>.json (stamped
// _renamedFrom.file), when the stub's url was a variant (www, path segment, none)
// that URL-collision dedupe missed. Pure decision so writers, the write guard and
// the cleanup script share one rule.

const hasBody = (d) => !!(d && typeof d === 'object' && ((typeof d.fullText === 'string' && d.fullText.trim().length > 0) || (typeof d.text === 'string' && d.text.trim().length > 0)));
const outletOf = (filename) => String(filename).replace(/\.json$/i, '').split('--')[0];
const isUnknownStubName = (filename) => /--unknown\.json$/i.test(String(filename));

// host without www + last non-empty path segment. Lenient on purpose: only used
// together with a same-outlet filename prefix, so it cannot join unrelated outlets.
function urlVariantKey(url) {
  if (typeof url !== 'string' || !url.trim()) return null;
  try {
    const u = new URL(url.trim());
    const seg = u.pathname.split('/').filter(Boolean).pop();
    return seg ? `${u.hostname.replace(/^www\./i, '').toLowerCase()}|${seg.toLowerCase()}` : null;
  } catch { return null; }
}

/**
 * Is `stubFilename` (with record `stubData`) a re-created text-less stub of an
 * article already filed under a renamed sibling?
 * @param {string} stubFilename e.g. 'thestage--unknown.json'
 * @param {object} stubData the record about to be written (or on disk)
 * @param {{file:string,data:object}[]} siblings other review records in the show dir
 * @returns {{file:string, reason:'renamedFrom'|'same-outlet-url-variant'}|null}
 */
function findRenamedSuccessor(stubFilename, stubData, siblings) {
  if (!isUnknownStubName(stubFilename) || hasBody(stubData)) return null;
  const outlet = outletOf(stubFilename).toLowerCase();
  const stubKey = urlVariantKey(stubData && stubData.url);
  for (const s of siblings || []) {
    if (!s || s.file === stubFilename || !s.data) continue;
    const from = s.data._renamedFrom && s.data._renamedFrom.file;
    if (typeof from === 'string' && from.split('/').pop() === stubFilename) return { file: s.file, reason: 'renamedFrom' };
  }
  for (const s of siblings || []) {
    if (!s || s.file === stubFilename || !s.data || isUnknownStubName(s.file)) continue;
    if (outletOf(s.file).toLowerCase() !== outlet || !s.data._renamedFrom) continue;
    // A renamed same-outlet sibling exists; a url-less stub (nothing to disprove it) or a variant url is the same article.
    if (!stubKey) return { file: s.file, reason: 'same-outlet-url-variant' };
    if (urlVariantKey(s.data.url) === stubKey) return { file: s.file, reason: 'same-outlet-url-variant' };
  }
  return null;
}

module.exports = { findRenamedSuccessor, urlVariantKey, hasBody, isUnknownStubName };
