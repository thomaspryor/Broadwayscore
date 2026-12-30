'use strict';
/**
 * BRO-9728: a root-cause fix must cover every past case on its card, not only the newest one.
 *
 * Reading the 51 root-cause fixes that came back (2026-12-21): most had fixed the newest case, or
 * one of several causes behind the same alarm, and nobody was asked about the rest. So a session
 * report that announces a NEW landed fix on a root-cause card (recurrence-detector.js files them)
 * must answer for the full case list with one of:
 *   CASES-COVERED: N of M           the change was replayed against all M past cases, N are stopped by it
 *     plus REMAINING: <what the others are caused by and where that is handled>   when N < M
 *   ALARM-ONLY: <reason>            the alarm, count or threshold was wrong and that is all that changed
 *
 * Checked at the report because that is where the worker still is: root cards are paused by the
 * worker and closed weeks later by the nightly recheck, so a Done-gate message reaches nobody.
 * Advisory until CASES_COVERED_BLOCKING_FROM, then the report is refused before it posts;
 * ROOT_CAUSE_CASES_GATE=advisory rolls that back. Everything here is PURE.
 */
const rc = require('./recurrence-classes.js');

const CASES_COVERED_BLOCKING_FROM = '2026-12-29';

// A hash counts only where it is named as landed: "Landed <sha>", "<sha> (landed ...)",
// a commit URL, or a PR-EVIDENCE line. Other hex in the comment (another card's sha, ids) does not.
const HEX = '(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}';
const LANDED_SHA_RES = [
  new RegExp(`\\blanded\\b[^\\n.;]{0,40}?\\b(${HEX})\\b`, 'gi'),
  new RegExp(`\\b(${HEX})\\b\\s*\\(landed`, 'gi'),
  new RegExp(`/commit/(${HEX})`, 'gi'),
  new RegExp(`PR-EVIDENCE:[^\\n]*?\\b(${HEX})\\b`, 'gi'),
];
const landedShas = (body) => LANDED_SHA_RES.flatMap((re) => [...String(body).matchAll(re)].map((m) => m[1].toLowerCase()));

/** The one instruction workers get, in the card and in the detector's "it came back" comment. */
const CASES_COVERED_BRIEF = 'Before you land, replay the change against EVERY past case (the ones on this card and in the detector comments), not only the newest. ' +
  'Several causes can sit behind one alarm: fix each one. Then put in your report `CASES-COVERED: N of M`, and `REMAINING:` with the cause of any case it does not stop. ' +
  'If the alarm itself was wrong and that is all you changed, write `ALARM-ONLY: <reason>` instead.';

/** BRO-10187: a digest ticket whose problem has already come back (digest-autofix.js returnHistoryLines) owes the same
 * answer. It is the only ticket for that problem now, and 65 of the 146 returns since October followed a landed fix. */
const COMES_BACK_HEADING = '## This problem keeps coming back';
const isRepeatDigestCard = (description) => String(description || '').includes(COMES_BACK_HEADING);

/** Every past case the card knows of: its bullet list plus the ids in detector status comments. */
function knownCases(description, comments = []) {
  const ids = new Set();
  // Only the detector's own list, which ends at "## What to do": later bullets are notes, not cases.
  for (const line of String(description || '').split(/^##\s+What to do/m)[0].split('\n')) {
    const m = line.match(/^\s*[-*]\s+\[?(BRO-\d+)\b/) || line.match(/^\s*[-*]\s.*\(`([^`]+)`, opened\b/);
    if (m) ids.add(m[1]);
  }
  for (const body of comments || []) {
    const first = String(body || '').split('\n')[0];
    if (!first.startsWith(rc.STATUS_COMMENT_MARKER)) continue;
    for (const id of first.slice(rc.STATUS_COMMENT_MARKER.length).split(',')) if (id.trim()) ids.add(id.trim().replace(/^\[([^\]]+)\].*$/, '$1'));
  }
  return ids;
}

/** PURE. The texts (oldest first) from the one that first names the newest landed commit onward; none when no fix is named. */
function sinceNewestFix(texts) {
  const all = (texts || []).filter(Boolean).map(String);
  const seen = new Set();
  let at = -1;
  all.forEach((t, i) => { for (const h of landedShas(t)) { const s = h.slice(0, 7); if (!seen.has(s)) { seen.add(s); at = i; } } });
  return at < 0 ? [] : all.slice(at);
}

/**
 * description, comments: the card as it is now (comment bodies); report: the text about to post.
 * closing (BRO-10359): the card is being closed, so the answer may stand in any comment since the newest fix was
 * announced, newest first. An answer from before that fix counted what an older fix stopped. -> null when nothing is owed, else { reason }.
 */
function checkCasesCovered({ description, comments = [], report, closing = false } = {}) {
  if (!rc.rootCauseMarker(description) && !isRepeatDigestCard(description)) return null;
  if (closing) report = sinceNewestFix([...(comments || []), report]).reverse().join('\n');
  const before = new Set((closing ? [] : comments || []).flatMap(landedShas).map((h) => h.slice(0, 7)));
  if (!landedShas(report || '').some((h) => !before.has(h.slice(0, 7)))) return null; // no new fix announced
  const text = String(report || '');
  if (/\bALARM-ONLY:(?:\*\*)?\s*(?:[-*]\s*)?\w/i.test(text)) return null;
  const known = knownCases(description, comments);
  const m = text.match(/\bCASES-COVERED:(?:\*\*)?\s*(\d+)\s*(?:out of|of|\/)\s*(\d+)/i);
  if (!m) return { reason: `This card tracks a problem that keeps coming back${known.size ? ` (${known.size} past case${known.size === 1 ? '' : 's'})` : ''}, and the report does not say how many of them the fix stops.` };
  const [n, total] = [Number(m[1]), Number(m[2])];
  if (total < known.size) return { reason: `CASES-COVERED counts ${total} case(s) but this card knows of ${known.size}: ${[...known].join(', ')}.` };
  if (n < total && !/\bREMAINING:(?:\*\*)?\s*(?:[-*]\s*)?\w/i.test(text)) return { reason: `CASES-COVERED says ${n} of ${total}, with no REMAINING: line saying what causes the other ${total - n}.` };
  return null;
}

function casesCoveredBlocking(nowMs = Date.now(), env = process.env) {
  if (String(env.ROOT_CAUSE_CASES_GATE || '').toLowerCase() === 'advisory') return false;
  return nowMs >= Date.parse(`${CASES_COVERED_BLOCKING_FROM}T00:00:00Z`);
}

module.exports = { landedShas, knownCases, checkCasesCovered, casesCoveredBlocking, COMES_BACK_HEADING, CASES_COVERED_BRIEF, CASES_COVERED_BLOCKING_FROM };
