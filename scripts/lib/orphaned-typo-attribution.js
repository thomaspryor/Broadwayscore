'use strict';
// BRO-8524: a typo-variant critic pair (Brian Scott Lipon / Brian Scott Lipton) is flagged wrongAttribution on ONE
// file because the other file is "the correct copy". When the correct copy is gone or itself excluded, the flag
// hides the only copy of a genuine review (oedipus-2025's Cititour review). This finds those flags.

function levenshtein(a, b) {
  const m = a.length, n = b.length;
  const d = Array.from({ length: m + 1 }, (_, i) => Array.from({ length: n + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[m][n];
}

const EXCLUSION_FLAGS = ['wrongAttribution', 'wrongProduction', 'wrongShow', 'wrongFullText', 'isRoundupArticle', 'isNonReview'];

function isLive(d) {
  if (!d || typeof d !== 'object') return false;
  if (EXCLUSION_FLAGS.some((f) => d[f] === true)) return false;
  if (d.duplicateOf) return false;
  if (d.contentTier === 'invalid') return false;
  return true;
}

/** The flag was set because the critic name is a typo of a sibling's (not a byline or review-count tiebreak). */
function isTypoFlag(d) {
  return d.wrongAttribution === true && (d._c2FixReason === 'typo-variant' || /^Typo of /i.test(String(d.wrongAttributionReason || '')));
}

function split(file) {
  const m = String(file).replace(/\.json$/, '').match(/^(.+?)--(.+)$/);
  return m ? { outlet: m[1], critic: m[2] } : null;
}

/**
 * @param {{file: string, data: object}[]} entries all review files of ONE show
 * @returns {{file, reason}[]} typo-flagged files with no live typo-variant sibling at the same outlet
 */
function findOrphanedTypoFlags(entries) {
  const out = [];
  for (const e of entries) {
    if (!isTypoFlag(e.data)) continue;
    const me = split(e.file);
    if (!me) continue;
    const sibling = entries.some((o) => {
      if (o === e) return false;
      const s = split(o.file);
      return s && s.outlet === me.outlet && levenshtein(s.critic, me.critic) <= 2 && isLive(o.data);
    });
    if (!sibling) out.push({ file: e.file, reason: 'typo-variant flag with no live sibling by a near-identical critic name at the same outlet' });
  }
  return out;
}

module.exports = { findOrphanedTypoFlags, isTypoFlag, isLive, levenshtein };
