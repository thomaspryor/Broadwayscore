// BRO-9353: an older deploy run must never be promoted over a newer live deploy.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { decideFreshness, compareApiPath } = require('../../scripts/lib/deploy-freshness.js');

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
