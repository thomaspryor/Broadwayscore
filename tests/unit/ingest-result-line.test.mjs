import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { ingestResultLine } = require('../../scripts/lib/ingest-result-line.js');

test('a dry run never says Created or Updated', () => {
  for (const action of ['new', 'updated']) {
    const line = ingestResultLine(action, '/x.json', true);
    assert.match(line, /^DRY RUN, nothing written\. Would (create|update): /);
    assert.doesNotMatch(line, /Created|Updated/);
  }
  assert.equal(ingestResultLine('new', '/x.json', false), '✅ Created: /x.json');
  assert.equal(ingestResultLine('updated', '/x.json', false), '✅ Updated: /x.json');
});

test('both single-review ingest CLIs print through the helper', () => {
  for (const f of ['ingest-review-from-url.js', 'ingest-manual-review.js']) {
    const src = fs.readFileSync(require.resolve(`../../scripts/${f}`), 'utf8');
    assert.match(src, /ingestResultLine\(result\.action, result\.filepath, dryRun\)/, f);
    assert.doesNotMatch(src, /console\.log\(`✅ (Created|Updated):/, f);
  }
});
