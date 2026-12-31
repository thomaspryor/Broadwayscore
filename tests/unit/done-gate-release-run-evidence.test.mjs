// BRO-10151: a release-only card closes on the app release run that shipped its
// commit, and on nothing weaker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([]));
const { checkLinearDoneTransition } = require('../../scripts/lib/linear-done-gate.js');
const { verifyReleaseRun, releaseOnlySha } = require('../../scripts/lib/release-run-evidence.js');

const TITLE = 'Ship app main 8b64e95 once the full simulator suite passes (held release from BRO-9886)';
const DESC = '## Acceptance criteria\n\nVERIFY: gh run view 51885527870 -R thomaspryor/BroadwayScorecard-app --exit-status';
const RUN_URL = 'https://github.com/thomaspryor/BroadwayScorecard-app/actions/runs/51997008101';
const CLOSE = `Shipped.\n\nRELEASE-EVIDENCE: ${RUN_URL}`;

// Fake of the three gh reads, shaped like the real release run.
function fakeApi({ run = {}, ship = 'success', log = '2026-12-26T19:37:02.05Z served manifest verified: runtime aa serves update bb', compare = 'ahead' } = {}) {
  return (path) => {
    if (path.includes('/logs')) return log;
    if (path.includes('/compare/')) return JSON.stringify({ status: compare });
    if (path.includes('/jobs')) return JSON.stringify({ jobs: [{ id: 1, name: 'Ship to TestFlight (build or OTA)', conclusion: ship }] });
    return JSON.stringify({ path: '.github/workflows/eas-build.yml', conclusion: 'success', head_branch: 'main', event: 'schedule', head_sha: '2284065f', ...run });
  };
}
const gate = (api, over = {}) => checkLinearDoneTransition({
  targetStateType: 'completed', title: TITLE, description: DESC, commentText: CLOSE,
  verifyReleaseRun: (ref) => verifyReleaseRun(ref, { api }), ...over,
});

test('a release run that shipped the commit closes the card (OTA and store submit)', () => {
  assert.equal(gate(fakeApi()).verdict, 'release-run-evidence');
  assert.equal(gate(fakeApi({ log: '2026-12-26T19:37:02.05Z $ eas submit --platform ios --profile production' })).allowed, true);
});

test('runs that shipped nothing, or not this commit, are refused', () => {
  const cases = {
    'simulator suite run': fakeApi({ run: { path: '.github/workflows/maestro-e2e.yml' } }),
    'red run': fakeApi({ run: { conclusion: 'failure' } }),
    'cancelled run': fakeApi({ run: { conclusion: 'cancelled' } }),
    'branch run': fakeApi({ run: { head_branch: 'x' } }),
    'ship job skipped': fakeApi({ ship: 'skipped' }),
    'build test, nothing uploaded': fakeApi({ log: '2026-12-26T19:37:02.05Z ### Mac build test: OK. NOT uploaded' }),
    'unrelated commit': fakeApi({ compare: 'diverged' }),
    'commit newer than the run': fakeApi({ compare: 'behind' }),
    'gh unavailable': () => { throw new Error('spawnSync gh ENOENT'); },
  };
  for (const [name, api] of Object.entries(cases)) assert.equal(gate(api).allowed, false, name);
});

test('only a card that says it is release-only qualifies', () => {
  for (const title of ['Release build crashes since 8b64e95', 'Release app 8b64e95 crashes on launch', 'Ship iOS app main 8b64e95: fix login bug']) {
    assert.equal(releaseOnlySha({ title }), null, title);
    assert.equal(gate(fakeApi(), { title, description: 'bug' }).allowed, false, title);
  }
  assert.equal(releaseOnlySha({ title: 'Held release', description: 'x\nRELEASE-ONLY: 8b64e95\n' }), '8b64e95');
});

test('release evidence never replaces other evidence that was offered and failed', () => {
  const red = gate(fakeApi(), {
    description: 'VERIFY: node --test tests/unit/x.test.mjs',
    verifyCmdEvidence: () => ({ allowed: false, verdict: 'verify-cmd-failed', reason: 'red' }),
  });
  assert.equal(red.allowed, false);
  const notOnMain = gate(fakeApi(), {
    commentText: `${CLOSE}\nPR-EVIDENCE: merged deployed checked (https://github.com/thomaspryor/Broadwayscore/commit/0123456789ab)`,
    verifyEvidence: () => ({ verified: false, reason: 'not on main' }),
  });
  assert.equal(notOnMain.allowed, false);
  assert.equal(gate(fakeApi(), { commentText: `${CLOSE}\nPR-EVIDENCE: merged (https://github.com/thomaspryor/Broadwayscore/pull/1)` }).allowed, false);
});

test('the run must be cited in this close comment, with a verifier wired', () => {
  assert.equal(gate(fakeApi(), { commentText: 'done', existingComments: [CLOSE] }).allowed, false);
  assert.equal(gate(fakeApi(), { verifyReleaseRun: undefined }).allowed, false);
});
