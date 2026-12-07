/**
 * mac-only-marker.js — the one definition of "this card needs the owner's Mac"
 * (BRO-6080).
 *
 * A cloud session that hits work only the Mac can do (launchd, the Mac's
 * cookies or keychain, a local-only file) files the card with
 * `linear-brain.js create --dispatch --mac-only "<why>"`. That writes two
 * signals: the 'mac-only' label and a "MAC-ONLY: <why>" line at the top of the
 * description. Either one marks the card:
 *   - the cloud worker picker skips it (cloud-worker-pick.js headlessUnfitReason),
 *   - the Mac's parked drain takes it as a Todo card at any triaged priority
 *     (linear-drain-parked.js isMacOnlyDrainable), but only with the line: a
 *     label alone can mean hands-on work at the Mac (GUI, keychain prompt), which
 *     an unattended session would stall on.
 * The line is there from the first write, so a failed or late label write never
 * leaves the card pickable by the cloud; the label is what people see in Linear.
 *
 * Leaf module (lazy require of linear-dispatch.js only inside isMacOnlyCard),
 * same shape as no-dispatch-marker.js: line-anchored, markdown decoration
 * tolerated, so a sentence that merely quotes the marker does not match.
 */

'use strict';

const MAC_ONLY_LINE_RE = /^[ \t>*_-]*MAC-ONLY[ \t*_]*:/m;

/** Does this text (card description) carry a "MAC-ONLY:" line? */
function hasMacOnlyLine(text) {
  return MAC_ONLY_LINE_RE.test(String(text || ''));
}

/** True when the card has the 'mac-only' label or a "MAC-ONLY:" line. */
function isMacOnlyCard(issue) {
  if (!issue) return false;
  return require('./linear-dispatch.js').hasMacOnlyLabel(issue) || hasMacOnlyLine(issue.description);
}

// BRO-8925: the Mac words the board used to count as the owner's block. A session park that names only
// these (no key, credential or money) is Mac work, which has its own lane: --dispatch --mac-only.
const MAC_WORK_RE = /\b(?:mac(?:\s+studio)?|launchd|iphone|simulator|xcode)\b/i;
const NON_MAC_BLOCK_RE = /\b(?:api[- ]?keys?|tokens?|credentials?|creds|passwords?|log[- ]?ins?|spend|credits?|budget|money|paid|\$\d)/i;

/**
 * True when a session's `linear-brain create --park "<reason>"` should be refused and sent to the Mac
 * lane. Session filers only (same scope as prose-date-wait.parkRefusedForProse): cron filers keep their own paths.
 */
function macParkRefused({ park, source, env } = {}) {
  if (typeof park !== 'string' || typeof source === 'string' || (env && env.GITHUB_WORKFLOW)) return false;
  return MAC_WORK_RE.test(park) && !NON_MAC_BLOCK_RE.test(park);
}

const MAC_PARK_REFUSAL = 'PARK-REFUSED: this reason is Mac work, not something only the owner can do. File it with --dispatch --mac-only "<what needs the Mac and why>" so the Mac lane takes it (BRO-8925). A key, password or money block can still --park.';

module.exports = { MAC_ONLY_LINE_RE, hasMacOnlyLine, isMacOnlyCard, MAC_WORK_RE, macParkRefused, MAC_PARK_REFUSAL };
