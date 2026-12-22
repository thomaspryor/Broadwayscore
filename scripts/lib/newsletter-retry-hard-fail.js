'use strict';

const { missingImageViolations } = require('./newsletter-preflight');

const HOUR = 60 * 60 * 1000;
const eastern = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', weekday: 'short',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
});
const parts = (date) => Object.fromEntries(eastern.formatToParts(date).map(({ type, value }) => [type, value]));

// BRO-9686: machine-readable recovery candidates, emitted by the real gate.
// This is a REPORT, not a dispatcher. A workflow consumer must recheck live
// Resend status == draft before either action, persist the last attempt, and
// discard this request after success, a sent/scheduled draft, or stopBefore.
// No broadcast content, failure prose, credentials or recipient data goes here.
function buildNewsletterPreSendReport({ meta, weekStart, expectedEdition, hardFailures, now = new Date() }) {
  const checkedAt = new Date(now);
  const edition = meta.edition || 'broadway';
  const openingShows = Array.isArray(meta.openingShows) ? meta.openingShows : [];
  // Reuse the gate's predicate instead of scraping IDs from human messages.
  const missing = openingShows.filter((show) => missingImageViolations([show]).length > 0);
  const validId = (id) => typeof id === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id);
  const missingImageShowIds = [...new Set(missing.map((show) => show.id).filter(validId))];
  const report = {
    schemaVersion: 1, weekStart, edition,
    checkedAt: Number.isFinite(checkedAt.getTime()) ? checkedAt.toISOString() : null,
    hardFailureCount: hardFailures.length, missingImageShowIds, imageRetry: null,
  };
  // Retry only when a missing poster is the ONLY problem: another hard failure
  // would fail every retry the same way and burn hours of runs for nothing.
  const imageFailures = new Set(missingImageViolations(openingShows));
  if (hardFailures.some((f) => !imageFailures.has(f))) return report;
  if (!report.checkedAt || !hardFailures.length || !missingImageShowIds.length
      || missing.some((show) => !validId(show.id))
      || !['broadway', 'west-end'].includes(edition)
      || (expectedEdition && expectedEdition !== edition)
      || meta.weekStart !== weekStart) return report;

  const local = parts(checkedAt);
  if (local.weekday !== 'Sun') return report;
  const localDate = `${local.year}-${local.month}-${local.day}`;
  const sunday = Date.parse(`${localDate}T00:00:00Z`);
  const monday = new Date(sunday - 6 * 24 * HOUR).toISOString().slice(0, 10);
  if (weekStart !== monday) return report; // Never revive a prior week's issue.

  // At 23:00 UTC, New York is already past either DST transition. Derive
  // that evening's offset, rather than using the offset at the failure time.
  const utcEvening = new Date(sunday + 23 * HOUR);
  const stopBefore = new Date(utcEvening.getTime() + (23 - Number(parts(utcEvening).hour)) * HOUR);
  const retryAt = new Date(checkedAt.getTime() + HOUR);
  if (retryAt >= stopBefore) return report;

  report.imageRetry = {
    reason: 'missingImageViolations', requiresLiveDraftStatus: 'draft',
    intervalMinutes: 60, retryAt: retryAt.toISOString(), stopBefore: stopBefore.toISOString(),
    imageFetch: {
      workflow: 'fetch-all-image-formats.yml', ref: 'main',
      inputs: { show_id: missingImageShowIds.join(','), only_missing: 'true' },
    },
    refresh: {
      workflow: 'newsletter-draft-refresh.yml', ref: 'main',
      inputs: { weekStart, edition },
    },
  };
  return report;
}

module.exports = { buildNewsletterPreSendReport };
