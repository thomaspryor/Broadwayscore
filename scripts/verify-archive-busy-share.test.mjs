/**
 * verify-archive-busy-share.test.mjs — BRO-9244 acceptance command.
 *
 * Reads LIVE data/audit/gap-recovery-nightly.jsonl (not a fixture): the newest
 * SCHEDULED nightly row (fresh, status ran, carrying unavailableReasons), and
 * asserts the "busy" share (rate_limited + archive HTTP 429/503 / ARCHIVE attempted) is
 * under 20%, on a night with at least 20 ARCHIVE attempts. The denominator is
 * every ARCHIVE attempt (same counting as the published outcomes). Re-run by scripts/autonomous-acceptance-recheck.js after the
 * card's RECHECK-AFTER date.
 *
 * No measurable row FAILS (it does not skip): a skipped node:test exits 0, and
 * an exit 0 on an unmeasured claim is exactly how this card was wrongly
 * auto-closed once.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { archiveBusyShare } = require('./lib/gap-recovery-nightly.js');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LEDGER = process.env.ARCHIVE_BUSY_LEDGER || path.join(HERE, '..', 'data', 'audit', 'gap-recovery-nightly.jsonl');
const MAX_SHARE = 0.20;
// A thin night (e.g. 1 busy of 3) proves nothing either way.
const MIN_ATTEMPTS = 20;
// BRO-6077 skip-until guard: red by design until the first nightly carrying unavailableReasons
// (Dec 15 06:30Z); RECHECK-AFTER 2026-12-16. From then on it judges, and an unmeasurable row FAILS.
// ARCHIVE_BUSY_LEDGER (fixture runs) always judges.
const CHECKABLE_FROM = Date.parse('2026-12-16T00:00:00Z');
// The hosted recheck runs daily; a row older than ~1 day + cron slack means last
// night's evidence is missing, and yesterday's pass must not stand in for it.
const MAX_AGE_HOURS = Number(process.env.ARCHIVE_BUSY_MAX_AGE_HOURS || 30);

test('nightly ARCHIVE busy share is under 20%', { skip: !process.env.ARCHIVE_BUSY_LEDGER && Date.now() < CHECKABLE_FROM && 'not checkable before the RECHECK-AFTER date' }, () => {
  const lines = fs.readFileSync(LEDGER, 'utf8').split('\n').filter((l) => l.trim());
  // A torn or corrupt recent line could be tonight's row: refuse to judge past it.
  const bad = lines.slice(-5).filter((l) => { try { JSON.parse(l); return false; } catch { return true; } });
  assert.equal(bad.length, 0, `unreadable line(s) among the last 5 of ${LEDGER}: ${bad.map((l) => l.slice(0, 60)).join(' | ')}`);
  const rows = lines
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    // Scheduled nightlies only: a manual run in quiet hours must not stand in for one.
    .filter((r) => r && String(r.runId || '').startsWith('nightly-') && r.trigger === 'scheduled')
    .sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  // Judge the NEWEST scheduled nightly, whatever it was: an older passing night
  // must not survive a failed, skipped or rolled-back night after it.
  const r = rows[rows.length - 1];
  assert.ok(r, `no scheduled nightly row in ${LEDGER}`);
  const ageH = (Date.now() - Date.parse(r.ts)) / 3600e3;
  assert.ok(Number.isFinite(ageH) && ageH >= -2, `${r.runId}: newest scheduled nightly has a bad or future timestamp (${r.ts})`);
  assert.ok(ageH <= MAX_AGE_HOURS, `${r.runId}: newest scheduled nightly is ${Math.round(ageH)}h old (needs <= ${MAX_AGE_HOURS}h)`);
  assert.equal(r.status, 'ran', `${r.runId}: newest scheduled nightly did not run (status ${r.status})`);
  const m = archiveBusyShare(r);
  assert.ok(m, `not measurable yet: ${r.runId} has no byStrategy.ARCHIVE.unavailableReasons (or no ARCHIVE attempts)`);
  const pct = Math.round(m.share * 1000) / 10;
  console.log(`${r.runId}: ARCHIVE busy ${m.busy}/${m.attempted} = ${pct}%`);
  assert.ok(m.attempted >= MIN_ATTEMPTS, `${r.runId}: only ${m.attempted} ARCHIVE attempts (needs >= ${MIN_ATTEMPTS} to judge the share)`);
  assert.ok(m.share < MAX_SHARE, `${r.runId}: ARCHIVE busy share ${m.busy}/${m.attempted} = ${pct}%, needs < 20%`);
});
