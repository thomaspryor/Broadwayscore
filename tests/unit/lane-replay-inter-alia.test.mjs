// LIVE-DATA-LANE: reads data/shows.json and data/critic-registry.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// BRO-8680: the Inter Alia opening night (2026-12-01, embargo 04:30Z) replayed through the current lane wiring on a virtual
// clock. Fixture: scripts/lib/lane-recorded-nights/inter-alia-2026.js (real URLs, release times and sources; placeholder text).
// The bar for the next Broadway opening (Galileo, Dec 6): hands-free, the syndicated copy never beside its original, live
// within one build of the push, and the broadcast draft made once there are enough reviews.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const night = require('../../scripts/lib/lane-recorded-nights/inter-alia-2026.js');
const d = require('../../scripts/lib/opening-night-lane/discovery.js');
const { BROADWAY_MIN } = require('../../scripts/lib/broadcast-readiness.js');
const { assertReplayEnvironment } = require('../../scripts/lib/lane-replay-env.js'); // BRO-8864: a missing dependency fails here, not as four lane failures

const canon = (u) => d.canonicalUrl(u);
const hm = (t) => (t ? new Date(t).toISOString().slice(11, 19) : 'never');
const MIN = 60000;
let run;
const replay = async () => (run ||= night.replay().then(assertReplayEnvironment));

test('every review released by 04:35Z is published by the lane, with no manual inbox input', async () => {
  const r = await replay();
  assert.ok(!r.inbox || !(r.inbox.applied || []).length, `manual inbox used: ${JSON.stringify(r.inbox)}`);
  const due = Object.keys(night.NIGHT_REVIEWS).filter((k) => night.RELEASE.get(k) <= Date.parse('2026-12-02T04:35:00Z'));
  assert.ok(due.length >= 10, `fixture has ${due.length} reviews out by 04:35`);
  for (const k of due) {
    if (k === 'tribune') continue; // the syndicated copy: its original (Daily News) stands in for it, next test
    const pushed = r.pushedAt.get(canon(night.U[k]));
    assert.ok(pushed, `${k} (out ${hm(night.RELEASE.get(k))}) never published`);
    assert.ok(pushed - night.RELEASE.get(k) <= 6 * MIN, `${k}: out ${hm(night.RELEASE.get(k))}, pushed ${hm(pushed)}`);
  }
  // Everything else the night carried is published too (the Daily News original included), and the grade passes.
  for (const k of Object.keys(night.NIGHT_REVIEWS).filter((x) => x !== 'tribune')) assert.ok(r.firstLive.has(canon(night.U[k])), `${k} never live`);
  assert.equal(r.graded.verdict, 'PASS', JSON.stringify(r.graded).slice(0, 800));
});

test('the Chicago Tribune copy never coexists with the Daily News original, in pushed data or on the live site', async () => {
  const r = await replay();
  assert.deepEqual(r.coexist, []);
  assert.ok(r.firstLive.has(canon(night.U.dailynews)), 'the original went live');
  assert.ok(r.versions && r.versions.length, 'replay returns the pushed data versions');
  assert.ok(!r.versions.at(-1).rows.some((x) => canon(x.url) === canon(night.U.tribune)), 'the Tribune copy is gone from the final push');
});

test('publish-to-live is within one modelled build (~12 min) for every review', async () => {
  const r = await replay();
  for (const [u, pushed] of r.pushedAt) {
    const live = r.firstLive.get(u);
    if (!live) { assert.equal(u, canon(night.U.tribune), `${u} pushed ${hm(pushed)}, never live`); continue; }
    assert.ok(live.at - pushed <= 12.5 * MIN, `${u}: pushed ${hm(pushed)}, live ${hm(live.at)}`);
  }
  assert.ok(r.tenthLiveAt && r.tenthLiveAt <= Date.parse('2026-12-02T04:50:00Z'), `10th review live at ${hm(r.tenthLiveAt)}`);
});

test(`the broadcast draft is made once ${BROADWAY_MIN} reviews are scored, and not before`, async () => {
  const r = await replay();
  assert.ok(r.draft, `no draft: ${JSON.stringify(r.broadcasts)}`);
  for (const b of r.broadcasts) if (b.pushedCount < BROADWAY_MIN) assert.equal(b.ready, false, JSON.stringify(b));
  assert.ok(r.draft.pushedCount >= BROADWAY_MIN, JSON.stringify(r.draft));
  assert.ok(r.draft.liveCount >= BROADWAY_MIN, `draft made with ${r.draft.liveCount} live on the site`);
  assert.ok(r.draftAt <= Date.parse('2026-12-02T04:55:00Z'), `draft at ${hm(r.draftAt)}`);
});

test('the Tribune section page is read at its current address and the old one is gone from the lane', async () => {
  const { LANE_SECTION_INDEXES } = require('../../scripts/lib/opening-night-lane/lane-sources.js');
  assert.equal(LANE_SECTION_INDEXES.chicagotribune, 'https://www.chicagotribune.com/things-to-do/theater/');
  const r = await replay();
  assert.ok(r.reads.some((x) => x.url === LANE_SECTION_INDEXES.chicagotribune));
});

// BRO-8669: the night's real passes ran 8-10 minutes (slow fetches, one 9-minute DTLI read), not the 3 s fetches modelled
// above. With 30 s fetches and 20 s scores every review the grade missed (out 04:31:30-04:34:30) must still be live by
// 05:00Z, the morning grade's mark (embargo 03:00Z market default + 2h). Before the fix: 04:57:15 with 5-minute holds.
test('slow passes: the seven reviews the morning grade missed are live by 05:00Z, with a margin', async () => {
  const r = assertReplayEnvironment(await night.replay({ latency: { fetchMs: 30000, scoreMs: 20000 } }));
  for (const k of ['culturesauce', 'deadline', 'exeunt', 'nypost', 'nytg', 'oneMinute', 'theatermania']) {
    const live = r.firstLive.get(canon(night.U[k]));
    assert.ok(live, `${k} never live`);
    assert.ok(live.at <= Date.parse('2026-12-02T04:56:00Z'), `${k}: live ${hm(live.at)}`);
  }
  assert.equal(r.graded.verdict, 'PASS', JSON.stringify(r.graded).slice(0, 400));
});
