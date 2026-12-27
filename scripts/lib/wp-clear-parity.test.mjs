// LIVE-DATA-LANE: corpus parity test reads the local review-texts clone, data/shows.json and data/reviews.json (skips when absent)
// BRO-8673: includability predicate and rebuild must agree on wrongProduction clears.
// A stale humanReviewedWrongProduction:false (stamped by ingest, then re-flagged by an audit remediation) must not
// clear the flag, and the rebuild's pre-window date gate must also be in the verifier's predicate.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { humanClearsWrongProduction, explainExclusion } = require('./review-guards');
const { explainRecoveryExclusion, preWindowExclusion } = require('./recovery-exclusions');

const AUDIT = 'audit-2026-06-21-prior-production-contamination';
const show = { id: 's-2024', title: 'Some Show', category: 'broadway', previewsStartDate: '2024-02-10', openingDate: '2024-03-14' };
const ctx = { outletRegionMap: {}, dualMarketOutlets: new Set() };
const base = (o) => ({ showId: 's-2024', url: 'https://example.com/review', publishDate: '2024-03-20', manualContentTier: 'complete', humanReviewScore: 80, fullText: 'x'.repeat(900), wrongProduction: true, humanReviewedWrongProduction: false, ...o });

test('stale human clear on audit-remediation flag does not clear', () => {
  assert.equal(humanClearsWrongProduction(base({ wrongProductionReason: AUDIT })), false);
  assert.equal(explainExclusion(base({ wrongProductionReason: AUDIT }), show, '/x/a.json'), 'wrongProduction');
});

test('real human clear (non-audit reason, or explicit manual clear) still clears', () => {
  assert.equal(humanClearsWrongProduction(base({ wrongProductionReason: 'other' })), true);
  assert.equal(humanClearsWrongProduction(base({ wrongProductionReason: AUDIT, wrongProduction: false })), true);
  const d = base({ wrongProductionReason: AUDIT, wrongProductionManualClear: true });
  assert.notEqual(explainExclusion(d, show, '/x/a.json'), 'wrongProduction');
});

test('pre-window date gate is in the recovery predicate (rebuild skippedPreOpening)', () => {
  const early = base({ wrongProduction: false, publishDate: '2022-10-07' });
  assert.equal(preWindowExclusion(early, show), true);
  assert.equal(explainRecoveryExclusion(early, show, '/x/a.json', ctx), 'preWindowDate');
  assert.equal(preWindowExclusion({ ...early, allowEarlyDate: true }, show), false);
  assert.equal(preWindowExclusion(base({ publishDate: '2024-03-20' }), show), false);
});

// Corpus parity (Mac only): every flagged file the predicate calls includable must be live in reviews.json.
const home = path.join(os.homedir(), 'broadway-review-texts');
const reviewsPath = path.join(path.dirname(new URL(import.meta.url).pathname), '../../data/reviews.json');
test('corpus: wrongProduction:true + humanReviewed:false files agree with reviews.json', { skip: !fs.existsSync(home) || !fs.existsSync(reviewsPath) }, () => {
  const shows = Object.fromEntries(JSON.parse(fs.readFileSync(path.join(path.dirname(reviewsPath), 'shows.json'))).shows.map((s) => [s.id, s]));
  const norm = (u) => String(u || '').replace(/^https?:\/\/(www\.)?/, '').replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
  const live = new Set(JSON.parse(fs.readFileSync(reviewsPath)).reviews.map((r) => `${r.showId}|${norm(r.url)}`));
  const bad = [];
  for (const sid of fs.readdirSync(home)) {
    if (sid.startsWith('_') || sid.startsWith('.') || !shows[sid]) continue;
    const dir = path.join(home, sid);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      let d; try { d = JSON.parse(fs.readFileSync(path.join(dir, f))); } catch { continue; }
      if (!(d.wrongProduction === true && d.humanReviewedWrongProduction === false)) continue;
      const includable = explainRecoveryExclusion(d, shows[sid], path.join(dir, f), ctx) === null;
      const isLive = live.has(`${sid}|${norm(d.url)}`);
      if (includable !== isLive) bad.push(`${sid}/${f} predicate=${includable} live=${isLive}`);
    }
  }
  assert.deepEqual(bad, []);
});
