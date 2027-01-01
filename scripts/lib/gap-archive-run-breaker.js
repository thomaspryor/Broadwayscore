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

// Most capture lookups end before a snapshot is read (no capture, index error), so one probe could say nothing all night.
const ARCHIVE_PROBES = 5;
const ARCHIVE_BLOCKED_GATE = Object.freeze({ ARCHIVE: Object.freeze({ ok: false, reason: 'archive_blocked' }) });

/**
 * BRO-9198: while the archive blocks us, a review planned to ARCHIVE was only skipped by the breaker, night after night:
 * 1,200 of 3,914 open reviews on 2027-01-01, 1,095 of them never searched for by any other route. Give each its next
 * usable route instead (its own reselect, so every gate and cap holds). The first ARCHIVE_PROBES rows keep ARCHIVE and run
 * first (archiveProbesFirst): that is how a lifted block is noticed. A row with nothing else keeps ARCHIVE:archive_blocked
 * in `skipped`: not a permanent skip, so it stays open as waiting and is never written off. Mutates the rows; `cands`
 * must be in run order. An operator's --strategy=ARCHIVE run, or no noted block, changes nothing (null).
 * @param {{notedAt:number|null, only?:string|null, probes?:number}} o notedAt: archive-rate-limiter snapshotBlockNotedAt()
 * @returns {{probes:number, moved:number, held:number}|null}
 */
function replanBlockedArchive(cands, { notedAt, only = null, probes = ARCHIVE_PROBES } = {}) {
  if (!Number.isFinite(notedAt) || only === 'ARCHIVE') return null;
  const out = { probes: 0, moved: 0, held: 0 };
  for (const c of cands || []) {
    if (!c || !c.reselect) continue;
    const own = c.reselect;
    const past = (gates = {}) => own({ ...ARCHIVE_BLOCKED_GATE, ...gates });
    if (c.strategy === 'ARCHIVE' && out.probes < probes) { out.probes++; c.archiveProbe = true; c.reselect = past; continue; }
    c.reselect = past; // a lost browser session must not fall back to ARCHIVE either
    if (c.strategy !== 'ARCHIVE') continue;
    const sel = past();
    c.strategy = sel.strategy;
    c.skipped = sel.skipped;
    c.loginUrlFirst = !!sel.loginUrlFirst;
    if (sel.strategy) out.moved++; else out.held++;
  }
  return out;
}

/** The probes lead the run, so the time budget cannot end before one is tried. Pure. */
function archiveProbesFirst(work) {
  return [...work.filter((c) => c.archiveProbe), ...work.filter((c) => !c.archiveProbe)];
}

/** Free link-search slots set aside for probes, taken out of the run's own free cap (a cap of 0 leaves none). Pure. */
function probeFindSlots(cands, freeMax) {
  return Math.min(Math.max(0, freeMax), (cands || []).filter((c) => c.archiveProbe).length);
}

/**
 * A probe whose turn comes after the breaker opened has nothing left to find out: it takes its next route tonight, like the
 * rest. A link search needs one of the probeFindSlots still left (`findSlots`): with none (a catch-up round switches link
 * search off) the probe waits for another night, as the planner does with a row it has no slot for. Pure.
 */
function probeAfterBreaker(c, { breakerOpen, findSlots }) {
  if (!breakerOpen || !c.archiveProbe || c.strategy !== 'ARCHIVE') return c;
  const sel = c.reselect();
  if (!sel.strategy || (sel.strategy === 'URL_FIND' && !(findSlots > 0))) return c;
  return { ...c, strategy: sel.strategy, skipped: sel.skipped, loginUrlFirst: false, urlFindFreeOnly: true };
}

module.exports = { ARCHIVE_PROBES, replanBlockedArchive, archiveProbesFirst, probeFindSlots, probeAfterBreaker, ARCHIVE_BREAKER_LIMIT, isArchiveBusyResult, isArchiveBlockedResult, createArchiveRunBreaker };
