// BRO-9353: an older deploy run must never be promoted over a newer live deploy.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { decideFreshness, compareApiPath, findNewerReady, healDecision } = require('../../scripts/lib/deploy-freshness.js');

const ours = 'a'.repeat(40);
const live = 'b'.repeat(40);

test('live already contains this commit and more: skip', () => {
  assert.equal(decideFreshness({ ourSha: ours, liveSha: live, compareStatus: 'ahead' }).promote, false);
});

test('newer, same commit, diverged or unknown: promote (fail open)', () => {
  for (const s of ['behind', 'identical', 'diverged', null, 'weird']) {
    assert.equal(decideFreshness({ ourSha: ours, liveSha: live, compareStatus: s }).promote, true, String(s));
  }
  assert.equal(decideFreshness({ ourSha: ours, liveSha: null, compareStatus: null }).promote, true);
  assert.equal(decideFreshness({ ourSha: '', liveSha: live, compareStatus: 'ahead' }).promote, true);
});

test('vercel-deploy.yml asks the freshness gate before every production deploy attempt', () => {
  const wf = fs.readFileSync(new URL('../../.github/workflows/vercel-deploy.yml', import.meta.url), 'utf8');
  const loop = wf.slice(wf.indexOf('for ATTEMPT in $(seq 1 $MAX_RETRIES)'));
  const gate = loop.indexOf('node scripts/deploy-freshness-gate.js');
  const deploy = loop.indexOf('npx vercel deploy --prebuilt --prod');
  assert.ok(gate > 0 && deploy > 0 && gate < deploy, 'the gate runs inside the retry loop, before vercel deploy --prod');
  const block = loop.slice(loop.lastIndexOf('fresh=0', gate), deploy);
  assert.match(block, /DEPLOY_SHA=\$\(git rev-parse HEAD\) node scripts\/deploy-freshness-gate\.js \|\| fresh=\$\?/, 'compares the built commit, guarded for bash -e');
  assert.match(block, /if \[ "\$fresh" -eq 10 \]; then[\s\S]*SUPERSEDED=true[\s\S]*status=0[\s\S]*break/, 'exit 10 stops as superseded');
});

test('compare puts this run first and live second, so ahead means live is newer', () => {
  assert.equal(compareApiPath('o/r', 'old', 'new'), 'repos/o/r/compare/old...new');
});

// Race closure: after this run goes live, the newest READY deployment holding newer code is restored.
const order = ['o', 'a', 'b', 'c'];
const cmp = (x, y) => { const i = order.indexOf(x), j = order.indexOf(y); return j > i ? 'ahead' : j < i ? 'behind' : 'identical'; };

test('restore picks the newest commit that contains ours, and nothing when we are newest', () => {
  const cands = [{ url: 'u1', sha: 'b', created: 1 }, { url: 'u2', sha: 'c', created: 2 }, { url: 'u3', sha: 'o', created: 3 }, { url: 'u4', sha: 'a', created: 4 }];
  assert.equal(findNewerReady({ ourSha: 'a', candidates: cands, compare: cmp }).url, 'u2');
  assert.equal(findNewerReady({ ourSha: 'c', candidates: cands, compare: cmp }), null);
  assert.equal(findNewerReady({ ourSha: 'a', candidates: [{ url: 'x', sha: 'b', created: 1 }, { url: 'y', sha: 'b', created: 9 }], compare: cmp }).url, 'y', 'latest build of the same commit');
  assert.equal(findNewerReady({ ourSha: 'a', candidates: cands, compare: () => null }), null, 'compare failures restore nothing');
});

test('vercel-deploy.yml heals right after going live by redeploying, never by promoting', () => {
  const wf = fs.readFileSync(new URL('../../.github/workflows/vercel-deploy.yml', import.meta.url), 'utf8');
  const done = wf.indexOf('echo "Deployed to production: $URL"');
  const heal = wf.lastIndexOf('node scripts/deploy-freshness-gate.js --heal', done);
  const loopEnd = wf.lastIndexOf('if [ "$SUPERSEDED" = "true" ]', done);
  assert.ok(heal > loopEnd && heal < done, 'heal runs after the deploy loop, before the run reports success');
  const block = wf.slice(heal, done);
  assert.match(block, /\|\| heal=\$\?/, 'guarded for bash -e');
  assert.match(block, /if \[ "\$heal" -eq 11 \][\s\S]*gh workflow run vercel-deploy\.yml[^\n]*-f source=urgent/, 'exit 11 starts an urgent deploy of main');
  assert.doesNotMatch(block, /vercel promote|vercel rollback/, 'a promote of an old deployment is an Instant Rollback: it freezes later deploys');
});

test('heal dispatches only when this run is serving and newer code sits in a READY deployment', () => {
  const cands = [{ url: 'u2', sha: 'c', created: 2 }];
  assert.equal(healDecision({ ourSha: 'a', live: 'a', candidates: cands, compare: cmp }).dispatch, true);
  assert.equal(healDecision({ ourSha: 'a', live: 'c', candidates: cands, compare: cmp }).dispatch, false, 'another deployment serves');
  const unknown = healDecision({ ourSha: 'a', live: null, candidates: cands, compare: cmp });
  assert.equal(unknown.dispatch, false);
  assert.equal(unknown.warn, true, 'a failed domain lookup is a warning, not a silent pass');
  assert.equal(healDecision({ ourSha: 'c', live: 'c', candidates: cands, compare: cmp }).dispatch, false, 'we are newest');
});

test('heal does not loop when main no longer contains the newer deployment (main reset)', () => {
  const cands = [{ url: 'u2', sha: 'c', created: 2 }];
  // main moved back to a: redeploying main rebuilds a, which would find c again and redispatch.
  const h = healDecision({ ourSha: 'a', live: 'a', candidates: cands, compare: cmp, mainSha: 'a' });
  assert.equal(h.dispatch, false);
  assert.equal(h.warn, true);
  assert.equal(healDecision({ ourSha: 'a', live: 'a', candidates: cands, compare: cmp, mainSha: 'c' }).dispatch, true, 'main at c: redeploy restores it');
});

test('heal starts one redeploy when several stale runs lose the same race', () => {
  const cands = [{ url: 'u2', sha: 'c', created: 2 }];
  const already = healDecision({ ourSha: 'a', live: 'a', candidates: cands, compare: cmp, mainSha: 'c', pending: [{ id: 9, sha: 'c' }] });
  assert.equal(already.dispatch, false, 'a queued or running deploy of c already restores it');
  const older = healDecision({ ourSha: 'a', live: 'a', candidates: cands, compare: cmp, mainSha: 'c', pending: [{ id: 9, sha: 'b' }] });
  assert.equal(older.dispatch, true, 'a pending run of older code does not count');
});
