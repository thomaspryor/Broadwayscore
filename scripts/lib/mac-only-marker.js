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

// A park only the owner can lift: a key or credential, money, or the owner's own accounts. The board's
// parked-real-block row (board-categories.js) and the Mac-park refusal below read this one list (BRO-8925).
// Mac words (mac, launchd, iphone, simulator) are not in it: 27 Mac-only jobs sat in the owner's row though
// no decision was asked. Money and the owner's own logins are named directly, since they used to match only
// through "mac" (BRO-8011 "money tradeoff on Mac E2E", BRO-6150 "App Store Connect access (owner Mac)").
// "key" alone, but not "key decision/question/point" (owner wording, not a credential).
// "spend" is money, but not "spend(ing) a worker session / time / effort" (BRO-8915).
const REAL_BLOCK_RE = /\b(?:api[- ]?keys?|keys?(?!\s+(?:decisions?|questions?|points?|calls?|choices?)\b)|tokens?|credentials?|creds|spend(?:ing)?(?!\s+(?:(?:a|an|the|another|more)\s+)?(?:worker|sessions?|time|effort)\b)|credits?|budget|money|subscriptions?|app store connect|apple id|search console|developer account)\b/i;

// The Mac words the board used to count as the owner's block. A session park that names only these (and
// nothing on the owner-block list) is Mac work, which has its own lane: --dispatch --mac-only.
const MAC_WORK_RE = /\b(?:mac(?:\s+studio)?|launchd|iphone|simulator|xcode)\b/i;
// Words the refusal also lets through (an owner password or login is the owner's to give), on top of REAL_BLOCK_RE.
const EXTRA_OWNER_BLOCK_RE = /\b(?:passwords?|log[- ]?ins?|paid)\b|\$\d/i;
const NON_MAC_BLOCK_RE = { test: (t) => REAL_BLOCK_RE.test(t) || EXTRA_OWNER_BLOCK_RE.test(t) };

/**
 * True when a session's `linear-brain create --park "<reason>"` should be refused and sent to the Mac
 * lane. Session filers only (same scope as prose-date-wait.parkRefusedForProse): cron filers keep their own paths.
 */
function macParkRefused({ park, source, env } = {}) {
  if (typeof park !== 'string' || typeof source === 'string' || (env && env.GITHUB_WORKFLOW)) return false;
  return MAC_WORK_RE.test(park) && !NON_MAC_BLOCK_RE.test(park);
}

const MAC_PARK_REFUSAL = 'PARK-REFUSED: this reason is Mac work, not something only the owner can do. File it with --dispatch --mac-only "<what needs the Mac and why>" so the Mac lane takes it (BRO-8925). A key, password or money block can still --park.';

// BRO-8966: things only the owner's Mac has. A Mac-lane card whose MAC-ONLY reason and title name none
// of these may not need the Mac at all (the dead-end handler's generic "Needs the Mac Studio" park is
// the common case), so the Mac-lane sweep flags it for a cloud worker instead of leaving it to wait.
// "Mac" alone is not on the list: nearly every reason says it.
const MAC_SPECIFIC_RE = /(?:~|\\~)?\/\.claude\b|claude-(?:config|sync)|~?\/Library\b|\blaunch(?:d|ctl|agents?)\b|\bcmux\b|chrome profiles?|\bcookies?\b|\bkeychain\b|broadwayscore-state|gap-recovery state|\blocal (?:mac )?(?:tooling|state|ledgers?)\b|\bmac-local\b|\bscraper (?:api )?(?:keys|credentials)\b|\bmac['\u2019]s (?:own )?(?:ledger|state|workspaces)\b|\bsimulator\b|\bmaestro\b|\bxcode\b|crown loop|dispatch watchdog|bsc dispatch|worktrees and disk/i;

/** The text after a card's MAC-ONLY line, or '' (label-only cards). */
function macOnlyReason(text) {
  const m = /^[ \t>*_-]*MAC-ONLY[ \t*_]*:(.*)$/m.exec(String(text || ''));
  return m ? m[1].trim() : '';
}

/**
 * PURE. 'mac-queue' when the card's MAC-ONLY reason or title names something only the Mac has,
 * else 'cloud-fit' (no Mac-only thing named; a cloud worker should look first).
 */
function macLaneVerdict(issue) {
  const reason = macOnlyReason(issue && issue.description);
  const text = `${(issue && issue.title) || ''}\n${reason}`;
  if (MAC_SPECIFIC_RE.test(text)) return { verdict: 'mac-queue', reason: 'names something only the Mac has' };
  return { verdict: 'cloud-fit', reason: reason ? 'its Mac reason names nothing only the Mac has' : 'label only, no MAC-ONLY reason written' };
}

/** PURE. The Mac drain's order: Urgent first, no priority last, then oldest. */
function orderMacQueue(issues) {
  const rank = (p) => (Number(p) >= 1 && Number(p) <= 4 ? Number(p) : 5);
  return [...(issues || [])].sort((a, b) => rank(a.priority) - rank(b.priority) || (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0) || String(a.identifier).localeCompare(String(b.identifier)));
}

module.exports = { MAC_ONLY_LINE_RE, hasMacOnlyLine, isMacOnlyCard, MAC_WORK_RE, REAL_BLOCK_RE, EXTRA_OWNER_BLOCK_RE, macParkRefused, MAC_PARK_REFUSAL, MAC_SPECIFIC_RE, macOnlyReason, macLaneVerdict, orderMacQueue };
