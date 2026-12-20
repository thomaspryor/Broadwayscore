import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const require = createRequire(import.meta.url);
const { writeNonReviewReport } = require('../../scripts/lib/non-review-report.js');

test('gate leaves tracked report untouched while ordinary and strict audits persist it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'non-review-report-'));
  try {
    const file = join(dir, 'non-review-audit.json');
    const report = { flagged: [{ type: 'weather_page' }] };
    assert.equal(writeNonReviewReport(file, report, { gate: true }), false);
    assert.equal(existsSync(file), false);
    for (const gate of [false, undefined]) {
      assert.equal(writeNonReviewReport(file, report, { gate }), true);
      assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), report);
    }
    assert.equal(writeNonReviewReport(file, { flagged: [] }, { gate: true }), false);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), report);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
