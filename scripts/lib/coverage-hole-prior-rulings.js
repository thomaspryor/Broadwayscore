'use strict';
/**
 * coverage-hole-prior-rulings.js (BRO-10475): what the coverage-holes vote must never overturn. Its own file so that
 * coverage-hole-settlement.js, which the site's server code reaches through review-guards.js, stays light.
 */
const { standingFlags } = require('./coverage-hole-settlement');
const { isWrongProductionHeld, isWrongShowHeld } = require('./wrong-production-autoclear');
const heldOut = require('./held-out-settlement');
const liveWrongProduction = require('./live-wrong-production-settlement');
const unnamedShow = require('./unnamed-show-settlement');

/**
 * Someone already ruled that this page belongs elsewhere: a person, an approved plan, or another settler's live vote.
 * This vote never overturns those, flag or no flag (ship-check, BRO-10475: a hand-checked Pasadena review on a Broadway page).
 */
function ruledElsewhere(d, now = Date.now()) {
  const flags = standingFlags(d);
  const held = { wrongShow: isWrongShowHeld, wrongProduction: isWrongProductionHeld };
  // A reason starting "manual" is how a person's verdict is recorded (held-out-queue.js HUMAN_REASON_FIELDS).
  const byPerson = d.heldOutFlagStands === true || flags.some((f) => held[f](d) || /^\s*manual/i.test(String(d[`${f}Reason`] || '')));
  if (byPerson) return true;
  return heldOut.CLASSES.some((c) => (heldOut.liveSettlement(d, c, now) || { verdict: 'review' }).verdict !== 'review')
    || [liveWrongProduction, unnamedShow].some((m) => (m.liveSettlement(d, now) || {}).verdict === 'other_production');
}

module.exports = { ruledElsewhere };
