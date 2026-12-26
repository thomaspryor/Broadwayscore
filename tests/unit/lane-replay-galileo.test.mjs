// LIVE-DATA-LANE: reads data/shows.json and data/critic-registry.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// BRO-8912: the Galileo opening night (2026-12-06, embargo 04:30Z Dec 7) replayed through the current lane wiring on a virtual
// clock. Fixture: scripts/lib/lane-recorded-nights/galileo-2026.js (real URLs, release times and sources from the night's
// recording and the lane's own seenAt stamps; placeholder text, no article text). The same bar as the Inter Alia replay, on
// the next real Broadway night: hands-free, the syndicated copy never beside its original, live within one build of the
// push, and the broadcast draft made once there are enough reviews.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const night = require('../../scripts/lib/lane-recorded-nights/galileo-2026.js');
const d = require('../../scripts/lib/opening-night-lane/discovery.js');
const { BROADWAY_MIN } = require('../../scripts/lib/broadcast-readiness.js');
const { assertReplayEnvironment } = require('../../scripts/lib/lane-replay-env.js'); // BRO-8864: a missing dependency fails here, not as four lane failures

const canon = (u) => d.canonicalUrl(u);
const hm = (t) => (t ? new Date(t).toISOString().slice(11, 19) : 'never');
const MIN = 60000;
const DAY = '2026-12-07';
let run;
const replay = async () => (run ||= night.replay().then(assertReplayEnvironment));

test('the fixture is links and structure only: every page body is a placeholder, and each review has a source and a release after the embargo', () => {
  const keys = Object.keys(night.NIGHT_REVIEWS);
  assert.equal(keys.length, 20, 'the 20 reviews the lane published on the night');
  for (const k of keys) {
    const [url, critic, hms, sources] = night.NIGHT_REVIEWS[k];
    assert.match(url, /^https:\/\//, k);
    assert.ok(critic, `${k} has a critic`);
    assert.ok(sources.length, `${k} has a source`);
    // Mandell's page went up a few seconds before the 04:30Z embargo; nothing else did.
    const floor = k === 'nytheater' ? Date.parse(`${DAY}T04:29:00Z`) : Date.parse(night.EMBARGO);
    assert.ok(night.at(hms) >= floor, `${k} released ${hms}, before the embargo`);
  }
});

test('every review released by 04:35Z is published by the lane, with no manual inbox input', async () => {
  const r = await replay();
  assert.ok(!r.inbox || !(r.inbox.applied || []).length, `manual inbox used: ${JSON.stringify(r.inbox)}`);
  const due = Object.keys(night.NIGHT_REVIEWS).filter((k) => night.RELEASE.get(k) <= Date.parse(`${DAY}T04:35:00Z`));
  assert.ok(due.length >= 10, `fixture has ${due.length} reviews out by 04:35`);
  for (const k of due) {
    const pushed = r.pushedAt.get(canon(night.U[k]));
    assert.ok(pushed, `${k} (out ${hm(night.RELEASE.get(k))}) never published`);
    assert.ok(pushed - night.RELEASE.get(k) <= 6 * MIN, `${k}: out ${hm(night.RELEASE.get(k))}, pushed ${hm(pushed)}`);
  }
  // Everything else the night carried is published too, and the grade passes.
  for (const k of Object.keys(night.NIGHT_REVIEWS).filter((x) => x !== 'tribune')) assert.ok(r.firstLive.has(canon(night.U[k])), `${k} never live`);
  assert.equal(r.graded.verdict, 'PASS', JSON.stringify(r.graded).slice(0, 800));
});

test('the Chicago Tribune copy never coexists with the Daily News original, in pushed data or on the live site', async () => {
  const r = await replay();
  assert.deepEqual(r.coexist, []);
  assert.ok(r.firstLive.has(canon(night.U.dailynews)), 'the original went live');
  assert.ok(r.versions && r.versions.length, 'replay returns the pushed data versions');
  assert.ok(r.pushedAt.has(canon(night.U.tribune)), 'the Tribune copy was ingested at some point (else the coexistence check proves nothing)');
  assert.ok(!r.versions.at(-1).rows.some((x) => canon(x.url) === canon(night.U.tribune)), 'the Tribune copy is gone from the final push');
});

test('publish-to-live is within one modelled build (~12 min) for every review', async () => {
  const r = await replay();
  for (const [u, pushed] of r.pushedAt) {
    const live = r.firstLive.get(u);
    if (!live) { assert.fail(`${u} pushed ${hm(pushed)}, never live`); }
    assert.ok(live.at - pushed <= 12.5 * MIN, `${u}: pushed ${hm(pushed)}, live ${hm(live.at)}`);
  }
  assert.ok(r.tenthLiveAt && r.tenthLiveAt <= Date.parse(`${DAY}T04:50:00Z`), `10th review live at ${hm(r.tenthLiveAt)}`);
});

test(`the broadcast draft is made once ${BROADWAY_MIN} reviews are scored, and not before`, async () => {
  const r = await replay();
  assert.ok(r.draft, `no draft: ${JSON.stringify(r.broadcasts)}`);
  for (const b of r.broadcasts) if (b.pushedCount < BROADWAY_MIN) assert.equal(b.ready, false, JSON.stringify(b));
  assert.ok(r.draft.pushedCount >= BROADWAY_MIN, JSON.stringify(r.draft));
  assert.ok(r.draft.liveCount >= BROADWAY_MIN, `draft made with ${r.draft.liveCount} live on the site`);
  assert.ok(r.draftAt <= Date.parse(`${DAY}T04:55:00Z`), `draft at ${hm(r.draftAt)}`);
});

// The night's real passes ran several minutes each, not the 3 s fetches modelled above (BRO-8669). With 30 s fetches and
// 20 s scores every review out by 04:35 must still be live by 05:00Z, the morning grade's mark (embargo 03:00Z market
// default + 2h).
test('slow passes: the reviews out by 04:35Z are live by 05:00Z, with a margin', async () => {
  const r = assertReplayEnvironment(await night.replay({ latency: { fetchMs: 30000, scoreMs: 20000 } }));
  const due = Object.keys(night.NIGHT_REVIEWS).filter((k) => k !== 'tribune' && night.RELEASE.get(k) <= Date.parse(`${DAY}T04:35:00Z`));
  for (const k of due) {
    const live = r.firstLive.get(canon(night.U[k]));
    assert.ok(live, `${k} never live`);
    assert.ok(live.at <= Date.parse(`${DAY}T04:58:00Z`), `${k}: live ${hm(live.at)}`);
  }
  assert.equal(r.graded.verdict, 'PASS', JSON.stringify(r.graded).slice(0, 400));
});
