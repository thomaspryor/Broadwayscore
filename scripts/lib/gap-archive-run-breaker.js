'use strict';
/**
 * BRO-9500: per-run breaker for the gap driver's ARCHIVE strategy.
 *
 * Two nights running (2026-12-16 61/61, 12-17 69/69) every ARCHIVE try came back
 * non_evidence:archive_unavailable (rate_limited): web.archive.org had answered 429 and the shared limiter's
 * learned gap sat at 60s, so each try queued past its 90s cap. Each dead try still burned a time-budget slot
 * (and up to 90s of queue) while the run was time-budget bound, and wrote a non_evidence row that re-plans the
 * same review nightly. After LIMIT consecutive rate_limited ARCHIVE tries with no answer between them the breaker
 * opens: the rest of the run skips ARCHIVE (no call, no row) and the slots go to other strategies.
 * BRO-9244: the archive's explicit bot block (archive_blocked) opens it on the first try; more tries cannot help.
 */
const ARCHIVE_BREAKER_LIMIT = 5;

/** True when an ARCHIVE result is the limiter / archive host refusing us (rate_limited, HTTP 429/503). Pure. */
function isArchiveBusyResult(got) {
  if (!got || got.ok) return false;
  const m = /^archive_unavailable:\s*(.*)$/.exec(String(got.reason || ''));
  if (!m) return false;
  return /^rate_limited\b/i.test(m[1]) || /\bHTTP (429|503)\b/i.test(m[1]);
}

/** True when the archive explicitly blocked us (archive_blocked). Pure. */
function isArchiveBlockedResult(got) {
  return !!got && !got.ok && /^archive_unavailable:\s*archive_blocked\b/.test(String(got.reason || ''));
}

function createArchiveRunBreaker({ limit = ARCHIVE_BREAKER_LIMIT } = {}) {
  let streak = 0;
  let blocked = false;
  let skipped = 0;
  return {
    /** True while ARCHIVE should be skipped for the rest of the run. */
    isOpen: () => blocked || streak >= limit,
    /** Record one ARCHIVE try's result: a busy answer extends the streak, any other answer closes it. */
    record(got) { if (isArchiveBlockedResult(got)) blocked = true; if (isArchiveBusyResult(got)) streak++; else streak = 0; },
    noteSkipped() { skipped++; },
    stats: () => ({ open: blocked || streak >= limit, blocked, streak, skipped, limit }),
  };
}

// A night apart plus slack: last night's block still counts when tonight's plan is made.
const ARCHIVE_BLOCK_PLAN_WINDOW_MS = 36 * 3600e3;
const ARCHIVE_BLOCKED_GATE = Object.freeze({ ARCHIVE: Object.freeze({ ok: false, reason: 'archive_blocked' }) });

/**
 * BRO-9198: while the archive blocks us, a review planned to ARCHIVE was only skipped by the breaker, night after night:
 * 1,200 of 3,914 open reviews on 2027-01-01, 1,095 of them never searched for by any other route. Give each its next
 * usable route instead (its own reselect, so every gate and cap holds). The first `probes` rows keep ARCHIVE, which is how
 * a lifted block is noticed. A row with nothing else keeps ARCHIVE:archive_blocked in `skipped`: not a permanent skip, so
 * it stays open as waiting and is never written off. Mutates the rows; `cands` must be in run order.
 * @returns {{probes:number, moved:number, held:number}}
 */
function replanBlockedArchive(cands, { probes = 1 } = {}) {
  const out = { probes: 0, moved: 0, held: 0 };
  for (const c of cands || []) {
    if (!c || !c.reselect) continue;
    if (c.strategy === 'ARCHIVE' && out.probes < probes) { out.probes++; continue; }
    const own = c.reselect;
    c.reselect = (gates = {}) => own({ ...ARCHIVE_BLOCKED_GATE, ...gates }); // a lost browser session must not fall back to ARCHIVE either
    if (c.strategy !== 'ARCHIVE') continue;
    const sel = c.reselect();
    c.strategy = sel.strategy;
    c.skipped = sel.skipped;
    c.loginUrlFirst = !!sel.loginUrlFirst;
    if (sel.strategy) out.moved++; else out.held++;
  }
  return out;
}

module.exports = { ARCHIVE_BLOCK_PLAN_WINDOW_MS, replanBlockedArchive, ARCHIVE_BREAKER_LIMIT, isArchiveBusyResult, isArchiveBlockedResult, createArchiveRunBreaker };
