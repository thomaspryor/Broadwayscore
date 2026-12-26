/**
 * verify-memory-copies-settled.test.mjs — acceptance command for the morning
 * digest's auto-filed "Memory sync" card (BRO-8840).
 *
 * Reads LIVE repo data on purpose: the owner's Mac rewrites
 * cloud-memory/sync-conflicts.json at session stop. Passes only when that
 * report has no saved memory copy left to merge and no failed settle step,
 * which is what the card exists to fix. The name starts with verify-, so
 * land gates skip it (scripts/lib/unit-test-collection.js DEFAULT_EXCLUDE_RE).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { readConflictDigest } = require('./lib/cloud-memory-conflicts.js');
const HERE = path.dirname(fileURLToPath(import.meta.url));

test('no saved memory copy is left to merge and the settle step did not fail', () => {
  const digest = readConflictDigest(path.join(HERE, '..', 'cloud-memory'));
  assert.equal(digest, null, digest ? `${digest.bannerText}: ${digest.items.map((i) => i.title).join(', ')}` : '');
});
