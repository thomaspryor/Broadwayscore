'use strict';

// BRO-10092: PDF column order is not byline evidence. Reject credits,
// possessive title words and prose before they can become a critic identity.
const PARTICLES = new Set(['van', 'von', 'de', 'der', 'den', 'di', 'da', 'del', 'du', 'le', 'la', 'bin', 'al', 'ap', 'ten', 'ter']);
const NOT_A_NAME = new Set(('theatre theater royal playhouse duke palace studio studios arts centre center street road garden gardens opera house square globe stage london hotel club room vic wharf online review reviews index cast creative previews press night closes opens running time performed musical play revival composer director designer choreographer producer production performance seen acclaim adapted adaptation written directed designed by music lyrics reader readers').split(' '));
const NAME_TOKEN = /^\p{Lu}[\p{L}\p{M}'’.-]*$/u;

function isTrByline(value, showTitle) {
  // Validate OCR-joined names without changing the stored spelling.
  const name = String(value || '').trim()
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .replace(/^(\p{Lu}{2})(\p{Lu}\p{Ll}+)/u, '$1 $2')
    .replace(/^l(?=nua\s)/, 'I');
  const words = name.split(/\s+/);
  if (words.length < 2 || words.length > 5 || name === name.toUpperCase()) return false;
  if (/['’]s\b/i.test(name)) return false;
  if (showTitle && name.toLowerCase() === String(showTitle).trim().toLowerCase()) return false;
  if (!NAME_TOKEN.test(words[0]) || !NAME_TOKEN.test(words.at(-1))) return false;
  return words.every(w => (NAME_TOKEN.test(w) || PARTICLES.has(w) || /^[a-z]$/.test(w)) && !NOT_A_NAME.has(w.toLowerCase()));
}

function longWords(text) {
  return new Set((String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().match(/[a-z]{5,}/g)) || []);
}

// Compare the shorter copy: an OCR extraction can include the next column.
// Page + show + outlet scope is required by the caller, never byline equality.
function theatreRecordOverlap(a, b) {
  const left = longWords(a);
  const right = longWords(b);
  const size = Math.min(left.size, right.size);
  if (!size) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared++;
  return shared / size;
}

// Same claim/rollback contract as checkExcerptDuplicate. A rejected survivor
// must release its page claim so the next scoreable copy can be emitted.
function checkTheatreRecordDuplicate(data, outletKey, file, seen, claim = (m, k, v) => m.set(k, v)) {
  if (!data.theatreRecordUrl || !data.showId || !outletKey || !data.fullText || data.fullText.length < 100) return { duplicateOf: null };
  const key = JSON.stringify([data.showId, outletKey, data.theatreRecordUrl]);
  const previous = seen.get(key) || [];
  for (const row of previous) {
    if (theatreRecordOverlap(row.fullText, data.fullText) >= 0.6) return { duplicateOf: row.file, key };
  }
  claim(seen, key, [...previous, { file, fullText: data.fullText }]);
  return { duplicateOf: null };
}

module.exports = { isTrByline, theatreRecordOverlap, checkTheatreRecordDuplicate };
