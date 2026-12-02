// BRO-8658: a verified-live batch nudges the broadcast run (opt-in lane port). Real functions only (CLAUDE.md section 15);
// exec is a stub, so no gh call is made. Synthetic show ids and urls only; no live data is read.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pub = require('../../scripts/lib/opening-night-lane/publish.js');
const real = require('../../scripts/lib/opening-night-lane/real-ports.js');

const SHOW = 'test-show-2026';
const U = (n) => `https://example.com/review-${n}`;
const doc = (...ns) => ({ rv: ns.map((n) => ({ u: U(n) })) });

// BRO-8658: a verified-live batch nudges the broadcast (opt-in port), so the opening-night draft appears within minutes.
test('BRO-8658: publish calls onVerifiedLive once with the verified rows; a throwing hook or a timeout does not break publish', async () => {
  const seen = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8658-'));
  let t = 0;
  const row = { showId: SHOW, outlet: 'Out', criticName: 'C', url: U(1), assignedScore: 80, contentTier: 'complete', productionVerified: 'aggregator', openingNightLane: { show: SHOW, night: '2026-10-30', source: 'aggregator', seenAt: '2026-10-31T00:30:00.000Z' } };
  const mkPorts = (hook, liveDoc) => ({
    updateReviews: async (fn) => fn({ reviews: [] }) && { applied: [row], added: 1, replaced: 0, kept: 0 },
    regenShow: async () => ({ missing: [] }), deploy: async () => ({}), fetchLiveShow: async () => liveDoc(t), pageLiveTimeout: async () => {},
    ...(hook ? { onVerifiedLive: hook } : {}),
  });
  const go = (ports) => pub.publishLaneReviews({ show: SHOW, night: '2026-10-30', rows: [{ key: U(1), row }], ledgerDir: dir, ports, dryRun: true, now: () => t, sleep: async (ms) => { t += ms; }, pollMs: 15_000, timeoutMs: 60_000 });
  await go(mkPorts((i) => seen.push(i), (x) => (x >= 30_000 ? doc(1) : doc())));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].show, SHOW);
  assert.equal(seen[0].verified.length, 1);
  t = 0;
  const res = await go(mkPorts(() => { throw new Error('boom'); }, (x) => (x >= 30_000 ? doc(1) : doc())));
  assert.equal(res.verified.length, 1, 'a throwing hook never fails the publish');
  t = 0; seen.length = 0;
  await go(mkPorts((i) => seen.push(i), () => doc()));
  assert.equal(seen.length, 0, 'nothing verified live: no nudge');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('BRO-8658: real ports wire onVerifiedLive to the coalesced dispatcher only with the env switch', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8658rp-'));
  fs.mkdirSync(path.join(dir, 'data'));
  fs.writeFileSync(path.join(dir, 'data', 'reviews.json'), '{"reviews":[]}');
  fs.writeFileSync(path.join(dir, 'reviews.json'), '{"reviews":[]}');
  const base = { show: SHOW, repoDir: dir, coreDir: dir, holder: 'h' };
  const calls = [];
  const exec = (cmd, args) => { calls.push([cmd, ...args]); return ''; };
  const off = real.createRealPublishPorts({ ...base, env: {}, exec });
  off.onVerifiedLive({ show: SHOW, verified: ['k'] });
  assert.equal(calls.length, 0);
  const on = real.createRealPublishPorts({ ...base, env: { OPENING_NIGHT_LANE_BROADCAST_DISPATCH: '1' }, exec });
  on.onVerifiedLive({ show: SHOW, verified: ['k'] });
  assert.deepEqual(calls[0].slice(0, 4), ['gh', 'workflow', 'run', 'opening-night-broadcast.yml']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('BRO-8658: the night job enables the broadcast nudge', () => {
  const y = fs.readFileSync(new URL('../../.github/workflows/opening-night-lane-live.yml', import.meta.url), 'utf8');
  const night = y.slice(y.indexOf('\n  night:'), y.indexOf('\n  shadow:'));
  assert.match(night, /OPENING_NIGHT_LANE_BROADCAST_DISPATCH: '1'/);
});
