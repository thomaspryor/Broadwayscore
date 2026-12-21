// BRO-9373: two builds of the same code commit that checked out core data at different times
// can finish out of order. The freshness gate orders them by the core-data commit time
// stamped on each deployment (coreDataTime), and fails open when either side lacks it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { decideFreshness, findNewerReady, healDecision, olderData } = require('../../scripts/lib/deploy-freshness.js');
const cmp = (x, y) => (x === y ? 'identical' : 'diverged');

test('same commit: skip when live was built from newer core data, promote otherwise', () => {
  const base = { ourSha: 'a', liveSha: 'a', compareStatus: 'identical' };
  assert.equal(decideFreshness({ ...base, ourData: '100', liveData: '200' }).promote, false);
  assert.equal(decideFreshness({ ...base, ourData: '200', liveData: '100' }).promote, true);
  assert.equal(decideFreshness({ ...base, ourData: '200', liveData: '200' }).promote, true, 'same data: rebuild ships');
  assert.equal(decideFreshness({ ...base, ourData: null, liveData: '200' }).promote, true, 'unknown ours: fail open');
  assert.equal(decideFreshness({ ...base, ourData: '100', liveData: undefined }).promote, true, 'unstamped live: fail open');
  assert.equal(decideFreshness({ ...base, ourData: '100', liveData: 'junk' }).promote, true);
});

test('a bad core-data stamp cannot lock out rebuilds', () => {
  const now = 1_800_000_000;
  assert.equal(olderData(now - 600, now - 60, now), true, 'minutes apart: real ordering');
  assert.equal(olderData(now - 60, now + 3600, now), false, 'live stamp an hour in the future: clock skew, ignored');
  assert.equal(olderData(now - 86400, now - 60, now), false, 'a day apart: data repo reset or reverted, promote');
  const base = { ourSha: 'a', liveSha: 'a', compareStatus: 'identical', now };
  assert.equal(decideFreshness({ ...base, ourData: now - 86400, liveData: now }).promote, true);
  assert.equal(decideFreshness({ ...base, ourData: now - 60, liveData: now + 3600 }).promote, true);
  assert.equal(decideFreshness({ ...base, ourData: now - 600, liveData: now - 60 }).promote, false);
});

test('heal treats the same commit with newer core data as newer', () => {
  const cands = [{ url: 'u1', sha: 'a', created: 1, coreDataTime: '300' }, { url: 'u0', sha: 'a', created: 0, coreDataTime: '50' }];
  assert.equal(findNewerReady({ ourSha: 'a', candidates: cands, compare: cmp, ourData: '100' }).url, 'u1');
  assert.equal(findNewerReady({ ourSha: 'a', candidates: cands, compare: cmp, ourData: '400' }), null);
  assert.equal(findNewerReady({ ourSha: 'a', candidates: cands, compare: cmp, ourData: null }), null, 'unknown ours: no heal');
  const h = healDecision({ ourSha: 'a', live: 'a', candidates: cands, compare: cmp, mainSha: 'a', ourData: '100' });
  assert.equal(h.dispatch, true);
  assert.match(h.reason, /newer core data/);
  const covered = healDecision({ ourSha: 'a', live: 'a', candidates: cands, compare: cmp, mainSha: 'a', ourData: '100', pending: [{ id: 7, sha: 'a', status: 'queued' }] });
  assert.equal(covered.dispatch, false, 'a queued deploy of main checks out fresh core data');
  const queued = { ourSha: 'a', live: 'a', candidates: cands, compare: cmp, mainSha: 'a', ourData: '100' };
  assert.equal(healDecision({ ...queued, pending: [{ id: 7, sha: 'a', status: 'queued' }] }).dispatch, false);
  assert.equal(healDecision({ ...queued, pending: [{ id: 7, sha: 'a', status: 'in_progress' }] }).dispatch, true,
    'a running deploy of the same commit may have cloned older data');
  assert.equal(healDecision({ ...queued, ourUrl: 'https://mine.vercel.app', liveUrl: 'other.vercel.app' }).dispatch, false,
    'another build of this commit is serving, not this run');
  assert.equal(healDecision({ ...queued, ourUrl: 'https://mine.vercel.app', liveUrl: 'mine.vercel.app' }).dispatch, true);
});

test('deploys are stamped with coreDataTime and the gate reads it', () => {
  const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/vercel-deploy.yml'), 'utf8');
  assert.match(wf, /META_ARGS\+=\(--meta "coreDataTime=\$CD_TIME"\)/);
  assert.ok(wf.indexOf('coreDataTime=$CD_TIME') < wf.indexOf('deploy-freshness-gate.js'), 'stamped before the deploy loop uses META_ARGS');
  assert.match(wf, /CD_TIME=\$\(git -C \/tmp\/core-data-checkout log -1 --format=%ct/);
  assert.match(wf, /DEPLOY_URL="\$URL" node scripts\/deploy-freshness-gate\.js --heal/);
  const gate = fs.readFileSync(path.join(ROOT, 'scripts/deploy-freshness-gate.js'), 'utf8');
  assert.match(gate, /coreDataTime: d\.meta && d\.meta\.coreDataTime/, 'heal candidates carry coreDataTime');
  assert.match(gate, /liveCoreDataTime = \(d && d\.meta && d\.meta\.coreDataTime\)/, 'domain lookup reads coreDataTime');
  assert.match(gate, /decideFreshness\(\{[\s\S]*?ourData: ourCoreDataTime\(\), liveData: liveCoreDataTime/s);
  assert.match(gate, /healDecision\(\{[\s\S]*?ourData: ourCoreDataTime\(\),\s*ourUrl, liveUrl/s);
  assert.match(gate, /servingUs = \(live\) => live === ourSha && \(!ourUrl \|\| !liveUrl \|\| host\(ourUrl\) === host\(liveUrl\)\)/, 'heal waits for this deployment, not just this commit');
  assert.match(gate, /if \(servingUs\(live\)\) break;/);
  assert.match(gate, /liveCoreDataTime = null; liveUrl = null;/, 'fallback deployment does not inherit the domain stamp');
  assert.match(gate, /\{id, sha: \.head_sha, status\}/, 'pending runs carry their status');
});
