'use strict';

function isReviewedVenueAuditExemption(show) {
  // BRO-8445: this RSC run is independently documented, while Playbill's
  // same-title result is the Old Globe's 2023 production, 315 days earlier.
  // https://www.theguardian.com/stage/article/2024/jun/13/the-merry-wives-of-windsor-review-royal-shakespeare-theatre-stratford-upon-avon
  // https://www.theoldglobe.org/press-room/2023-season/the-merry-wives-of-windsor/
  // Require the reviewed fields so a future correction reopens validation.
  if (show.id === 'the-merry-wives-of-windsor-royal-shakespeare-regional-2024'
    && show.category === 'regional'
    && show.venue === 'Royal Shakespeare Theatre, Stratford-upon-Avon'
    && show.openingDate === '2024-06-13') return true;
  // BRO-8432: Flywheel's Cherry Orchard ran 8-12 Sep 2026 at Riverside Studios (listing:
  // https://riversidestudios.co.uk/whats-on/u1Z-the-cherry-orchard/, review: londonboxoffice.co.uk
  // /news/post/review-the-cherry-orchard-riverside-studios). The London validator's same-title
  // result is the separate Harold Pinter Theatre production (3 Oct 2026 - 9 Jan 2027).
  return show.id === 'the-cherry-orchard-riverside-studios-off-west-end-2026'
    && show.venue === 'Riverside Studios'
    && show.openingDate === '2026-09-08'
    && show.closingDate === '2026-09-12';
}

module.exports = { isReviewedVenueAuditExemption };
