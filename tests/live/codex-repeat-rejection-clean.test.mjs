// BRO-10173 VERIFY for a "one check keeps turning back different cards" card. Reads the runner's
// real hand-back notes. A card runs it as
//   node --test --test-name-pattern=<check slug> tests/live/codex-repeat-rejection-clean.test.mjs
// and it passes only when THAT check has been shown clean: no Codex card turned back by it for 48
// hours while the runner kept landing cards (codex-lane-health.js repeatShownClean, BRO-10361).
// Being below three cards inside 24 hours is not enough: that happens by itself as notes age.
// One card verifies while another check is still refusing cards. Run bare, it covers every check
// still at the card count.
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

// The notes live in Linear. Where there is no Linear key nothing can be read, so the test is
// skipped there, never failed: the landing checks run every changed test file without one, and
// the unattended acceptance runner strips every token (autonomous-checks.js checksEnv). That
// runner reports a run with zero passing tests as "cannot tell", never as a pass, which is the
// honest verdict there. A session with the key (a worker, a person) gets the real answer.
// The date is the same convention as the lane-wide file: not checkable before it went live.
const CHECKABLE_FROM = Date.parse('2026-12-29T03:00:00Z');
const skip = (Date.now() < CHECKABLE_FROM && 'not checkable before the alarm change is live')
  || (!process.env.LINEAR_API_KEY && 'no LINEAR_API_KEY here: the hand-back notes cannot be read');

test(`repeat-rejection ${slug || 'any check'}: no longer turning back several different Codex cards`, { skip }, () => {
  const r = spawnSync(process.execPath, ['scripts/codex-lane-alarm.js', '--strict', slug ? `--repeat-only=${slug}` : '--repeat-only'], { encoding: 'utf8' });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
});
