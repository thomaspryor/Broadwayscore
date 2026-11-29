'use strict';

function isReviewedVenueAuditExemption(show) {
  // BRO-8445: this RSC run is independently documented, while Playbill's
  // same-title result is the Old Globe's 2023 production, 315 days earlier.
  // https://www.theguardian.com/stage/article/2024/jun/13/the-merry-wives-of-windsor-review-royal-shakespeare-theatre-stratford-upon-avon
  // https://www.theoldglobe.org/press-room/2023-season/the-merry-wives-of-windsor/
  // Require the reviewed fields so a future correction reopens validation.
  return show.id === 'the-merry-wives-of-windsor-royal-shakespeare-regional-2024'
    && show.category === 'regional'
    && show.venue === 'Royal Shakespeare Theatre, Stratford-upon-Avon'
    && show.openingDate === '2024-06-13';
}

module.exports = { isReviewedVenueAuditExemption };
