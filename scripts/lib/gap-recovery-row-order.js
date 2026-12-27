'use strict';
/**
 * gap-recovery-row-order.js — the one order gap-recovery ledger rows are read
 * in. Its own file, with no requires: the morning digest reaches it through
 * gap-recovery-nightly.js and must not load gap-recovery-ledger.js, which
 * pulls in review-guards and the scraper (morning-digest-action.test.mjs).
 */

const tsMs = (r) => { const t = Date.parse(r.ts || ''); return Number.isFinite(t) ? t : 0; };

// Same-ts tiebreak: an attempt precedes its acceptance, an acceptance precedes
// its landing, a landing precedes a reopen of it.
const LIFECYCLE_RANK = { pending_push: 1, recovered: 2, reopened: 3 };
const lifeRank = (r) => LIFECYCLE_RANK[r.outcome] || 0;
const seqOf = (r) => (Number.isFinite(r.seq) ? r.seq : 0);

/** Total order for one review's rows: ts, then lifecycle rank, then write seq. */
function compareRows(a, b) {
  return (tsMs(a) - tsMs(b)) || (lifeRank(a) - lifeRank(b)) || (seqOf(a) - seqOf(b));
}

module.exports = { tsMs, compareRows };
