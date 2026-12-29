// BRO-9010: lock a card's pass/fail check (VERIFY) at filing, so the session that builds the fix cannot
// quietly change it before closing. createLinearIssue posts `LOCKED-VERIFY: \`<cmd>\`` as a comment; the Done
// gate compares the VERIFY in force at close with the EARLIEST lock. A changed or removed check needs a
// `VERIFY-CHANGE: <reason, 15+ chars>` line (or an automated closer). No owner question is ever involved.
//
// Advisory until LOCK_BLOCKING_FROM (CLAUDE.md rule 19); LOCKED_VERIFY_GATE=advisory rolls blocking back.
// Fails open: a card with no lock (filed before this, reused twin, filing hiccup) is never refused.
// The lock is a comment the same account could edit: it stops quiet drift, it is not tamper-proof.
// Tested by scripts/lib/locked-verify.test.mjs (requires this real module, rule 15).

const LOCK_BLOCKING_FROM = '2027-01-05';
const REASON_MIN_CHARS = 15;

const LOCK_RE = /^[ \t]*LOCKED-VERIFY:[ \t]*`([^`\n]+)`[ \t]*$/gm;
const CHANGE_RE = new RegExp(`^[ \\t]*VERIFY-CHANGE:[ \\t]*(\\S.{${REASON_MIN_CHARS - 1},})$`, 'm');

const norm = (s) => String(s || '').replace(/`/g, '').replace(/\s+/g, ' ').trim();

function buildLockComment(cmd) {
  return `LOCKED-VERIFY: \`${norm(cmd)}\`\nThis card's pass/fail check was locked at filing. To change it later, add a line "VERIFY-CHANGE: <why, 15+ chars>" first (BRO-9010).`;
}

// BRO-9018: the one edit that is not drift. Adding --live to the health-row check re-runs it live instead
// of reading a snapshot, so it asks more of the close. One direction only, that script only.
const LIVE_UPGRADE_RE = /^node scripts\/check-health-row-absent\.js --row-b64 [A-Za-z0-9_-]{1,200}$/;
const sameCheck = (locked, current) => current === locked || (LIVE_UPGRADE_RE.test(locked) && current === `${locked} --live`);

/** Lock commands in the texts, oldest first. */
function parseLocks(texts) {
  const out = [];
  for (const t of Array.isArray(texts) ? texts : [texts]) {
    for (const m of String(t || '').matchAll(LOCK_RE)) out.push(norm(m[1]));
  }
  return out;
}

/** The VERIFY-CHANGE reason in any of the texts, or null. */
function findVerifyChange(texts) {
  for (const t of Array.isArray(texts) ? texts : [texts]) {
    const m = String(t || '').match(CHANGE_RE);
    if (m) return m[1].trim();
  }
  return null;
}

/**
 * PURE. Did this close change or drop the locked check without a reason?
 * @returns {{status:'ok'|'no-lock'|'unchanged'|'changed'|'removed'|'exempt', locked?:string, current?:string|null}}
 */
function evaluateLock({ description = '', commentText = '', existingComments = [], evaluate } = {}) {
  const comments = [...(Array.isArray(existingComments) ? existingComments : []), commentText].filter(Boolean);
  const existing = Array.isArray(existingComments) ? existingComments : [];
  const lockedList = parseLocks(existing);
  if (!lockedList.length) return { status: 'no-lock' };
  const locked = lockedList[0];
  // A VERIFY-CHANGE counts only when posted AFTER the lock (or in this close's own comment): a stale line cannot pre-approve.
  const lockIdx = existing.findIndex((t) => parseLocks([t]).length > 0);
  const afterLock = [...existing.slice(lockIdx + 1), commentText];
  const ev = (evaluate || require('./verify-gate.js').evaluateVerifiability)(description, comments);
  const current = ev.cmd ? norm(ev.cmd) : null;
  if (sameCheck(locked, current)) return { status: 'unchanged', locked, current };
  if (findVerifyChange(afterLock)) return { status: 'exempt', locked, current };
  return { status: current ? 'changed' : 'removed', locked, current };
}

/** Done-gate check -> { blocking, message } | null. Never throws. */
function lockedVerifyCloseCheck({ description = '', commentText = '', existingComments = [], nowMs = Date.now(), env = process.env, evaluate } = {}) {
  try {
    let automated = false;
    try { automated = require('./red-cause-tag.js').isAutomatedClose(commentText); } catch { /* not automated */ }
    if (automated) return null;
    const r = evaluateLock({ description, commentText, existingComments, evaluate });
    if (r.status !== 'changed' && r.status !== 'removed') return null;
    const blocking = env.LOCKED_VERIFY_GATE !== 'advisory' && nowMs >= Date.parse(`${LOCK_BLOCKING_FROM}T00:00:00Z`);
    return {
      blocking,
      status: r.status,
      message: `This card's check was locked at filing as \`${r.locked}\`, but the check in force now is ${r.current ? `\`${r.current}\`` : 'none'}. ` +
        `If the change is intended, post a line on the card: "VERIFY-CHANGE: <why the check changed, ${REASON_MIN_CHARS}+ chars>" (BRO-9010), then close again.` +
        (blocking ? '' : ` Advisory now; refused from ${LOCK_BLOCKING_FROM}.`),
    };
  } catch {
    return null;
  }
}

/** PURE. Weakened-test findings in a file the locked check runs. */
function weakenedUnderLock(findings, lockedCmds) {
  const toks = (lockedCmds || []).flatMap((c) => norm(c).split(' ').map((t) => t.replace(/^['"]|['"]$/g, '')));
  return (findings || []).filter((f) => f && f.file && toks.some((t) => t === f.file || t === `./${f.file}`));
}

module.exports = { sameCheck, LOCK_BLOCKING_FROM, REASON_MIN_CHARS, norm, buildLockComment, parseLocks, findVerifyChange, evaluateLock, lockedVerifyCloseCheck, weakenedUnderLock };
