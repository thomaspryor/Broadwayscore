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

module.exports = { ARCHIVE_BREAKER_LIMIT, isArchiveBusyResult, isArchiveBlockedResult, createArchiveRunBreaker };
