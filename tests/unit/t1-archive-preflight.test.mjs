import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { requireArchiveDirectory } = require('../../scripts/lib/review-census.js');

test('ledger archive preflight rejects a missing or non-directory source', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't1-archive-'));
  try {
    assert.throws(() => requireArchiveDirectory(dir), /Aggregator archive directory unavailable/);
    for (const source of ['bww-roundups', 'dtli', 'playbill-verdict', 'show-score', 'theatre-reviews', 'lbo-roundups', 'thestage-roundups', 'westendtheatre']) fs.mkdirSync(path.join(dir, source));
    assert.doesNotThrow(() => requireArchiveDirectory(dir));
    fs.rmSync(path.join(dir, 'dtli'), { recursive: true });
    assert.throws(() => requireArchiveDirectory(dir), /Aggregator archive directory unavailable/);
    assert.throws(() => requireArchiveDirectory(path.join(dir, 'missing')), /Aggregator archive directory unavailable/);
    const file = path.join(dir, 'file');
    fs.writeFileSync(file, 'not an archive');
    assert.throws(() => requireArchiveDirectory(file), /Aggregator archive directory unavailable/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
