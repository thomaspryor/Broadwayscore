// BRO-10173 VERIFY for a "one check keeps turning back different cards" card. Reads the runner's
// real hand-back notes. A card runs it as
//   node --test --test-name-pattern=<check slug> tests/live/codex-repeat-rejection-clean.test.mjs
// and it passes only when THAT check is no longer at the card count inside the window, so one
// card verifies while another check is still refusing cards. Run bare, it covers every check.
// Other lane classes do not count here (tests/live/codex-lane-alarm-clean.test.mjs covers those).
// Read-only: a run of the alarm without --armed or --alert never files a card.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

// node hands the name filter to the test process (checked on node 22); a slug is [a-z0-9-] only.
// If a node stops doing that, the test below is named "any check", the filter matches nothing and
// zero tests run. The acceptance runner counts zero passing tests as a failure
// (scripts/lib/acceptance-check-core.js zeroPassingTests); a bare `node --test` by hand would
// exit 0 there, so read the "# pass" line when running a card's VERIFY yourself.
const filter = (process.execArgv.find((a) => a.startsWith('--test-name-pattern=')) || '').slice('--test-name-pattern='.length);
const slug = /^[a-z0-9-]+$/.test(filter) ? filter : '';

test(`repeat-rejection ${slug || 'any check'}: no longer turning back several different Codex cards`, () => {
  const r = spawnSync(process.execPath, ['scripts/codex-lane-alarm.js', '--strict', slug ? `--repeat-only=${slug}` : '--repeat-only'], { encoding: 'utf8' });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
});
