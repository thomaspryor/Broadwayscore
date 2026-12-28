// BRO-9918: the live-run and skeptic Stop gates counted files a session only read (grep/sed, a python
// heredoc that edits other files) as edited, costing about 6 close-out rounds. Fixed by BRO-9914
// (writtenPathText); this replays that session's shape through both gates.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { liveEdits } from './live-run-stop.mjs';
import { buildReviewInput } from './skeptic-review-stop.mjs';

const bash = (command, i) => ({ kind: 'assistant_tool_use', name: 'Bash', id: `t${i}`, input: { command } });
const index = new Map([['scripts/refresh-nyt-critics-picks.js', ['rebuild-reviews.yml']]]);

const reads = [
  'grep -n "nyt" .github/workflows/rebuild-reviews.yml scripts/refresh-nyt-critics-picks.js',
  'sed -n 1,80p .github/workflows/opening-night-poller.yml',
  'cat scripts/lib/review-gate.mjs | head -50',
  `python3 - <<'PY'
p = 'scripts/lib/merge-newest-stamp.js'
src = open('.github/workflows/rebuild-reviews.yml').read()
assert 'scripts/refresh-nyt-critics-picks.js' in src
# also read, never written: .github/workflows/opening-night-poller.yml scripts/lib/review-gate.mjs
extra = open('.github/workflows/opening-night-poller.yml').read() + open('scripts/lib/review-gate.mjs').read()
s = open(p).read()
open(p, 'w').write(s.replace('a', 'b'))
PY`,
];
const events = reads.map(bash);
const READ_ONLY = ['.github/workflows/rebuild-reviews.yml', '.github/workflows/opening-night-poller.yml', 'scripts/refresh-nyt-critics-picks.js', 'scripts/lib/review-gate.mjs'];

test('live-run gate: reading a workflow or workflow script is not an edit', () => {
  assert.deepEqual(liveEdits(events, -1, index).map((e) => e.file), []);
});

test('skeptic gate: only the written file is listed', () => {
  const { files } = buildReviewInput(events, -1, 'done');
  assert.deepEqual(files, ['scripts/lib/merge-newest-stamp.js'], `read-only paths listed: ${files.filter((f) => READ_ONLY.includes(f))}`);
});

test('control: a real shell write to a workflow still counts', () => {
  const wrote = [bash('sed -i "s/a/b/" .github/workflows/rebuild-reviews.yml', 0)];
  assert.deepEqual(liveEdits(wrote, -1, index).map((e) => e.file), ['.github/workflows/rebuild-reviews.yml']);
});
