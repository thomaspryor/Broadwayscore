/**
 * verify-archive-busy-share.test.mjs — BRO-9244 acceptance command.
 *
 * Reads LIVE data/audit/gap-recovery-nightly.jsonl (not a fixture): the newest
 * nightly row whose byStrategy.ARCHIVE carries unavailableReasons, and asserts
 * the "busy" share (archive_unavailable: rate_limited / ARCHIVE attempted) is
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

test('nightly ARCHIVE busy (rate_limited) share is under 20%', () => {
  const rows = fs.readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((r) => r && r.status === 'ran' && String(r.runId || '').startsWith('nightly-'))
    .sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  const measured = rows.map((r) => ({ r, m: archiveBusyShare(r) })).filter((x) => x.m);
  assert.ok(measured.length, `not measurable yet: no nightly row in ${LEDGER} has byStrategy.ARCHIVE.unavailableReasons`);
  const { r, m } = measured[measured.length - 1];
  const pct = Math.round(m.share * 1000) / 10;
  console.log(`${r.runId}: ARCHIVE busy ${m.rateLimited}/${m.attempted} = ${pct}%`);
  assert.ok(m.attempted >= MIN_ATTEMPTS, `${r.runId}: only ${m.attempted} ARCHIVE attempts (needs >= ${MIN_ATTEMPTS} to judge the share)`);
  assert.ok(m.share < MAX_SHARE, `${r.runId}: ARCHIVE busy share ${m.rateLimited}/${m.attempted} = ${pct}%, needs < 20%`);
});
