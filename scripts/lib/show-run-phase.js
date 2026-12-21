/**
 * BRO-9446: may a show's open text gaps ever be closed (terminal) or parked?
 * One answer, shared by gap-terminal (validateTerminal, the CLI writer, the
 * candidate grouping) and the text-gap classifier. Separate from
 * text-gap-classify recencyOf on purpose: recency means AGE (opened within
 * 730 days) and six callers count and order by it; this means "the run is over
 * and settled". A show opened in 2019 and still running is historic by age but
 * never closure-eligible.
 *
 * status is the primary signal (367 closed shows have no closingDate);
 * closingDate is secondary (closed less than 90 days ago is not settled).
 * Missing or conflicting dates are never eligible.
 */
const DAY_MS = 86400000;
const RECENT_OPEN_DAYS = 730; // same window as text-gap-classify RECENT_WINDOW_DAYS
const SETTLE_AFTER_CLOSE_DAYS = 90;

function ms(d) {
  if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(d)) return null;
  const t = Date.parse(d.slice(0, 10));
  return Number.isFinite(t) ? t : null;
}

/**
 * @param {{status?:string, openingDate?:string, previewsStartDate?:string, closingDate?:string}|null|undefined} show
 * @param {number} [nowMs]
 * @returns {{phase:'running'|'not_open'|'closed_recent'|'closed_settled'|'unknown', closureEligible:boolean}}
 */
function showRunPhase(show, nowMs = Date.now()) {
  const out = (phase) => ({ phase, closureEligible: phase === 'closed_settled' });
  if (!show) return out('unknown');
  const status = String(show.status || '');
  if (status === 'open' || status === 'previews') return out('running');
  if (status === 'announced' || status === 'upcoming') return out('not_open');
  if (status !== 'closed') return out('unknown');
  const opened = ms(show.openingDate) ?? ms(show.previewsStartDate);
  if (opened == null) return out('unknown');
  if (opened >= nowMs - RECENT_OPEN_DAYS * DAY_MS) return out('closed_recent');
  const closed = ms(show.closingDate);
  if (closed != null) {
    if (closed > nowMs) return out('unknown'); // "closed" with a future closing date: conflicting
    if (closed >= nowMs - SETTLE_AFTER_CLOSE_DAYS * DAY_MS) return out('closed_recent');
    if (closed < opened) return out('unknown'); // closed before it opened: bad data
  }
  return out('closed_settled');
}

module.exports = { showRunPhase, RECENT_OPEN_DAYS, SETTLE_AFTER_CLOSE_DAYS };
