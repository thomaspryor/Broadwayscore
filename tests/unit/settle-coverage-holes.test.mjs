// BRO-9070: the settler CLI's row order and write check (scripts/settle-coverage-holes.js). Kept out of scripts/lib so
// test.yml's push paths cover the top-level script it requires (audit-test-yml-lib-deps).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// Shows come from a fixture, never the live data/shows.json (BRO-8107 live-data lane).
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));

test('pickRows puts rows the models keep failing on behind fresh rows, so --limit cannot starve the queue', () => {
  const { pickRows } = require('../../scripts/settle-coverage-holes.js');
  const out = {
    recentShows: ['s1'],
    B: [{ show: 's1', file: 's1/a.json', settlerFailures: 2 }, { show: 's1', file: 's1/b.json' }],
    F: [], G: [{ show: 's2', file: 's2/c.json' }],
  };
  assert.deepEqual(pickRows(out).map((r) => r.file), ['s1/b.json', 's2/c.json', 's1/a.json']);
});

test('editsThatDidNotStick names an edit the write guard reverted', async (t) => {
  const fs = await import('node:fs'); const path = await import('node:path');
  const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
  const { editsThatDidNotStick } = require('../../scripts/settle-coverage-holes.js');
  const f = path.join(makeTmpDir(t, 'settle-'), 'r.json');
  fs.writeFileSync(f, JSON.stringify({ isNonReview: true, rejectionReason: null }));
  assert.deepEqual(editsThatDidNotStick(f, { isNonReview: false, rejectionReason: null, isNonReviewReason: null }), ['isNonReview']);
});

test('pickRows includes undecided C rows with text, never in-flight or textless ones (BRO-5825)', () => {
  const { pickRows } = require('../../scripts/settle-coverage-holes.js');
  const out = { recentShows: [], B: [], F: [], G: [], C: [
    { show: 's1', file: 's1/a.json', scorer: 'terminal_text_gate_block', hasText: true },
    { show: 's1', file: 's1/b.json', scorer: 'queued', hasText: true, decision: 'in-flight' },
    { show: 's1', file: 's1/c.json', scorer: 'no_scorable_text', hasText: false },
  ] };
  assert.deepEqual(pickRows(out).map((r) => `${r.cls} ${r.file}`), ['C s1/a.json']);
});
