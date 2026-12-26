// LIVE-DATA-LANE: reads data/shows.json and data/reviews.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// BRO-6571 / BRO-8915: the UK regional coverage floor as a runnable acceptance check. test.yml runs the same
// command as an advisory step; this test is the form the Linear Done gate accepts (node --test), so a card can cite it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const haveData = fs.existsSync('data/shows.json') && fs.existsSync('data/reviews.json');

test('UK regional coverage holds the floor: 300+ shows, 60%+ scoreable', () => {
  // Missing core data is a failure, not a skip: this file is a Done-gate acceptance command (Codex review).
  assert.ok(haveData, 'data/shows.json and data/reviews.json are missing: run scripts/setup-local-data.sh');
  const r = spawnSync(process.execPath, ['scripts/uk-regional-coverage.js', '--min-shows=300', '--min-share=0.6'], { encoding: 'utf8' });
  const total = (r.stdout || '').split('\n').find((l) => l.startsWith('TOTAL')) || '(no TOTAL line)';
  assert.equal(r.status, 0, `uk-regional-coverage.js below the floor: ${total}\n${(r.stderr || '').slice(-500)}`);
});
