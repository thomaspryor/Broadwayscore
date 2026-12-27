'use strict';

// BRO-9686: decides what the image-retry job in newsletter-draft-refresh.yml
// does after a pre-send hard fail. Input: the A-<weekStart>.pre-send.json
// reports the failed refresh uploaded (one per edition), the attempt number of
// the run that failed, and now. Output: one entry per edition to fix (fetch
// the missing posters, then re-dispatch the refresh), or nothing.
// The re-dispatched refresh re-checks the live Resend status itself, so a
// draft that was sent meanwhile is left alone.

const MAX_ATTEMPTS = 4;
const SHOW_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const WEEK = /^\d{4}-\d{2}-\d{2}$/;

function parseAttempt(raw) {
  const s = raw == null ? '' : String(raw).trim();
  if (s === '') return 0;
  return /^\d{1,2}$/.test(s) ? Number(s) : null; // null = refuse (bad input)
}

function planImageRetries({ reports, attempt, now = new Date(), maxAttempts = MAX_ATTEMPTS }) {
  const current = parseAttempt(attempt);
  const at = new Date(now).getTime();
  if (current === null || !Number.isFinite(at) || current >= maxAttempts) return [];
  const plans = [];
  const seen = new Set();
  for (const r of reports || []) {
    const retry = r && r.imageRetry;
    if (!retry || !retry.refresh || !retry.refresh.inputs || !retry.imageFetch) continue;
    const { weekStart, edition } = retry.refresh.inputs;
    if (!WEEK.test(weekStart || '') || !['broadway', 'west-end'].includes(edition)) continue;
    if (weekStart !== r.weekStart || edition !== r.edition || seen.has(edition)) continue;
    const stop = Date.parse(retry.stopBefore);
    if (!Number.isFinite(stop) || at >= stop) continue;
    const ids = String(retry.imageFetch.inputs && retry.imageFetch.inputs.show_id || '').split(',').filter(Boolean);
    if (!ids.length || !ids.every((id) => SHOW_ID.test(id))) continue;
    seen.add(edition);
    plans.push({
      edition, weekStart, showIds: ids.join(','), nextAttempt: String(current + 1),
      // The job waits for the image run at most an hour from ITS dispatch and
      // never past this (two editions are handled one after the other).
      stopBefore: new Date(stop).toISOString(),
    });
  }
  return plans;
}

module.exports = { planImageRetries, parseAttempt, MAX_ATTEMPTS };

if (require.main === module) {
  // CLI: node newsletter-image-retry-plan.js <attempt> <report.json>... -> JSON lines
  const fs = require('fs');
  const [attempt, ...files] = process.argv.slice(2);
  const reports = files.map((f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } });
  for (const p of planImageRetries({ reports, attempt })) console.log(JSON.stringify(p));
}
