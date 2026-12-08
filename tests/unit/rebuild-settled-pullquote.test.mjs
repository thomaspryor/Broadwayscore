// LIVE-DATA-LANE: reads data/shows.json (untracked core data, loaded when rebuild-all-reviews.js is required). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// BRO-7766: the rebuild's row build calls finalizePullQuote with { settled: true }, skipping the copy + migrate +
// re-tier its per-file loop already did (markPullQuoteSettled). The shortcut must hold only while the record is
// unchanged since that tier step: a heal that later puts fullText back (showNotMentioned clear) or sets a tier
// (wrong-author stub) has to take the full path, or the quote comes from a stale tier.
import '../../scripts/lib/skip-file-unless-core-data.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  finalizePullQuote, markPullQuoteSettled, markPullQuoteMigrated, isPullQuoteSettled, pullQuotePrelude,
  pullQuoteMigrationPrelude, PULL_QUOTE_TIER_FIELDS, PULL_QUOTE_MIGRATION_FIELDS,
} = require('../../scripts/rebuild-all-reviews.js');
const { applyScoreRelevantMigrations } = require('../../scripts/lib/rebuild-helpers');
const { classifyTierWriteBack, applyTierResultInMemory } = require('../../scripts/lib/content-tier-reason-sync');
const fs = require('fs');
const path = require('path');

const BODY = 'The revival is a thoroughly gripping production that deserves every bit of praise it gets from audiences. '
  + 'The lead performance is something special, and the director keeps the evening moving at a confident clip. '
  + 'The design is handsome without ever upstaging the actors, and the second act lands with real force.';

// What the rebuild's per-file loop does before the row build.
function settle(data, betweenMigrationAndTier) {
  applyScoreRelevantMigrations(data);
  markPullQuoteMigrated(data);
  if (betweenMigrationAndTier) betweenMigrationAndTier(data);
  applyTierResultInMemory(data, classifyTierWriteBack(data).tierResult);
  markPullQuoteSettled(data);
  return data;
}

const FIXTURES = [
  { showId: 'some-show-2014', outletId: 'ap', criticName: 'A Critic', fullText: BODY },
  { showId: 'some-show-2014', outletId: 'ap', criticName: 'A Critic', fullText: null, garbageFullText: BODY },
  { showId: 'some-show-2026', outletId: 'broadwayworld', dtliExcerpt: 'The dtli-curated evaluative quote that is long enough to ship and says the production is a triumph.' },
  { showId: 'some-show-2019', outletId: 'timeout-london', pullQuote: 'There is a lot of random wandering on and off. Even with Wilton giving it both barrels and a decent,' },
  { showId: 'some-show-2026', outletId: 'nytimes', fullText: BODY.slice(0, 180), contentTier: 'truncated' },
  // The migration's aggregator-score branch (a star from a roundup moved to aggregatorStars), so the field probe sees its fields.
  { showId: 'some-show-2026', outletId: 'thestage', fullText: BODY, originalScore: '4/5', originalScoreNormalized: 80,
    scoreSource: 'thestage-roundup-star-rating', originalScoreSource: 'thestage-roundup-star-rating' },
];

test('BRO-7766: a settled record takes the shortcut and ships the full path\'s quote', () => {
  for (const fx of FIXTURES) {
    const full = finalizePullQuote({ ...fx }, 'Some Show', 'open');
    const rec = settle({ ...fx });
    assert.equal(isPullQuoteSettled(rec), true, `fixture ${fx.outletId}: settled right after the tier step`);
    assert.equal(finalizePullQuote(rec, 'Some Show', 'open', { settled: true }), full, `fixture ${fx.outletId}`);
    // finalizePullQuote stamps _showStatus; that alone must not unsettle the record.
    assert.equal(isPullQuoteSettled(rec), true);
  }
});

test('BRO-7766: fullText put back after the tier step (showNotMentioned clear) takes the full path', () => {
  // Tier step ran while the body was parked in wrongFullText; a later heal restores it (rebuild-all-reviews.js showNotMentioned clears).
  const rec = settle({ showId: 'some-show-2014', outletId: 'ap', criticName: 'A Critic', fullText: null, wrongFullText: BODY, showNotMentioned: true });
  rec.fullText = rec.wrongFullText; delete rec.wrongFullText; delete rec.showNotMentioned;
  assert.equal(isPullQuoteSettled(rec), false);
  const want = finalizePullQuote({ ...rec }, 'Some Show', 'open');
  assert.ok(want, 'fixture: the full path quotes the restored body');
  assert.equal(finalizePullQuote(rec, 'Some Show', 'open', { settled: true }), want);
});

test('BRO-7766: a tier or flag set after the tier step (wrong-author stub) takes the full path', () => {
  const rec = settle({ showId: 'some-show-2014', outletId: 'ap', criticName: 'A Critic', fullText: BODY });
  delete rec.fullText; rec.fullTextWrongAuthor = true; rec.contentTier = 'stub';
  assert.equal(isPullQuoteSettled(rec), false);
  assert.equal(finalizePullQuote(rec, 'Some Show', 'open', { settled: true }), finalizePullQuote({ ...rec }, 'Some Show', 'open'));
});

test('BRO-7766: a migration input changed between the migration and the tier step takes the full path', () => {
  // The per-file wrong-show heal can delete wrongShowReason after the migration ran; the full path's second migration
  // would then act on the record, so the record must not settle.
  const rec = settle({ showId: 'some-show-2014', outletId: 'ap', criticName: 'A Critic', fullText: BODY },
    (d) => { d.criticName = 'Another Critic'; });
  assert.equal(isPullQuoteSettled(rec), false);
  assert.equal(finalizePullQuote(rec, 'Some Show', 'open', { settled: true }), finalizePullQuote({ ...rec }, 'Some Show', 'open'));
  // A non-migration field changed in the same gap does not block settling (the tier step reads it fresh).
  const ok = settle({ showId: 'some-show-2014', outletId: 'ap', criticName: 'A Critic', fullText: BODY }, (d) => { d.contentTier = 'complete'; });
  assert.equal(isPullQuoteSettled(ok), true);
});

test('BRO-7766: a record the tier step never saw is never settled', () => {
  const rec = { showId: 'some-show-2014', outletId: 'ap', criticName: 'A Critic', fullText: null, garbageFullText: BODY };
  assert.equal(isPullQuoteSettled(rec), false);
  const want = finalizePullQuote({ ...rec }, 'Some Show', 'open');
  assert.ok(want, 'fixture: the full path recovers a quote the shortcut would miss');
  assert.equal(finalizePullQuote({ ...rec }, 'Some Show', 'open', { settled: true }), want);
});

// The class guard: the shortcut is only as safe as PULL_QUOTE_TIER_FIELDS is complete. Run the full path's prelude
// through a Proxy and fail on any field it touches that the list leaves out (a new tier signal, a new migration).
function fieldsTouched(record, prelude) {
  const seen = new Set();
  let enumerated = false;
  const p = new Proxy({ ...record }, {
    get(t, k, r) { if (typeof k === 'string') seen.add(k); return Reflect.get(t, k, r); },
    set(t, k, v) { seen.add(k); t[k] = v; return true; },
    has(t, k) { seen.add(k); return k in t; },
    deleteProperty(t, k) { seen.add(k); delete t[k]; return true; },
    getOwnPropertyDescriptor(t, k) { seen.add(k); return Reflect.getOwnPropertyDescriptor(t, k); },
    ownKeys(t) { enumerated = true; return Reflect.ownKeys(t); },
  });
  prelude(p);
  return { seen, enumerated };
}

test('BRO-7766: PULL_QUOTE_TIER_FIELDS covers every field the migrate + re-tier prelude touches', () => {
  const listed = new Set(PULL_QUOTE_TIER_FIELDS);
  const records = FIXTURES.map((fx) => ({ ...fx }));
  // Plus every 10th real review-texts file when the private clone is present (the live-data lane has it).
  const dir = path.join(path.dirname(require.resolve('../../scripts/rebuild-all-reviews.js')), '..', 'data', 'review-texts');
  if (fs.existsSync(dir)) {
    let i = 0;
    for (const show of fs.readdirSync(dir)) {
      if (show.startsWith('.')) continue;
      let files = [];
      try { files = fs.readdirSync(path.join(dir, show)).filter((f) => f.endsWith('.json')); } catch { continue; }
      for (const f of files) {
        if (i++ % 10) continue;
        try { records.push(JSON.parse(fs.readFileSync(path.join(dir, show, f), 'utf8'))); } catch { /* unreadable file: not this test's concern */ }
      }
    }
  }
  const missing = new Map();
  const missingMig = new Map();
  const migListed = PULL_QUOTE_MIGRATION_FIELDS;
  for (const r of records) {
    const { seen, enumerated } = fieldsTouched(r, pullQuotePrelude);
    assert.equal(enumerated, false, 'the prelude enumerates the record\'s keys: a field list cannot cover it');
    for (const k of seen) if (!listed.has(k)) missing.set(k, (missing.get(k) || 0) + 1);
    const mig = fieldsTouched(r, pullQuoteMigrationPrelude);
    assert.equal(mig.enumerated, false);
    for (const k of mig.seen) if (!migListed.has(k)) missingMig.set(k, (missingMig.get(k) || 0) + 1);
  }
  assert.deepEqual([...missing.keys()], [], `fields touched but not in PULL_QUOTE_TIER_FIELDS (${records.length} records): ${JSON.stringify([...missing])}`);
  assert.deepEqual([...missingMig.keys()], [], `migration fields touched but not in PULL_QUOTE_MIGRATION_FIELDS: ${JSON.stringify([...missingMig])}`);
  for (const k of migListed) assert.ok(listed.has(k), `${k} is a migration field missing from PULL_QUOTE_TIER_FIELDS`);
});
