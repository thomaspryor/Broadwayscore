// BRO-9112: createHeldStageEmitter writes a show's 'held' line once per refresh
// window instead of every rebuild run, without ever letting the SLA's freshness
// window (HELD_FRESH_MS) lapse.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  createHeldStageEmitter, emitStage, latestShowHeldAt, isShowHeld, HELD_FRESH_MS, HELD_REFRESH_MS,
} = require('../../scripts/lib/stage-latency.js');

const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const tmpLog = () => path.join(makeTmpDir(after, 'held-dedupe-'), 'stage-latency.jsonl');
const lines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

function harness(logFile, startMs) {
  let t = startMs;
  const emit = (o) => { process.env.STAGE_LATENCY_LOG = logFile; emitStage(o); };
  const make = () => createHeldStageEmitter({ logFile, emit, now: () => new Date(t) });
  return { make, advance: (ms) => { t += ms; }, clock: () => t };
}

test('refresh window is shorter than the freshness window with a cadence of margin', () => {
  assert.ok(HELD_REFRESH_MS + 30 * 60 * 1000 < HELD_FRESH_MS);
});

test('burst: 12 rebuild runs 5 min apart write 3 lines, not 12', () => {
  const f = tmpLog();
  const h = harness(f, Date.parse('2026-12-10T00:00:00Z'));
  let written = 0;
  for (let run = 0; run < 12; run++) {
    const emitter = h.make(); // a fresh process each run, reading the log
    if (emitter('show-a', 'skippedUpcomingShows')) written++;
    h.advance(5 * 60 * 1000);
  }
  assert.equal(written, 3);
  assert.equal(lines(f).filter((e) => e.stage === 'held').length, 3);
});

test('runs 30+ min apart still write every time (never worse than before the dedupe)', () => {
  const f = tmpLog();
  const h = harness(f, Date.parse('2026-12-10T00:00:00Z'));
  let written = 0;
  for (let run = 0; run < 6; run++) {
    if (h.make()('show-a', 'skippedUpcomingShows')) written++;
    h.advance(30 * 60 * 1000);
  }
  assert.equal(written, 6);
});

test('the show never stops looking held between runs', () => {
  const f = tmpLog();
  const h = harness(f, Date.parse('2026-12-10T00:00:00Z'));
  for (let run = 0; run < 12; run++) {
    h.make()('show-a', 'skippedUpcomingShows');
    const heldAt = latestShowHeldAt(lines(f)).get('show-a');
    assert.ok(isShowHeld(heldAt, '2026-12-09T00:00:00Z', new Date(h.clock())), `run ${run}`);
    h.advance(30 * 60 * 1000);
  }
});

test('a changed reason is written immediately; other shows are independent', () => {
  const f = tmpLog();
  const h = harness(f, Date.parse('2026-12-10T00:00:00Z'));
  const e = h.make();
  assert.equal(e('show-a', 'skippedUpcomingShows'), true);
  assert.equal(e('show-a', 'skippedUpcomingShows'), false);
  assert.equal(e('show-a', 'skippedPreviewsShows'), true);
  assert.equal(e('show-b', 'skippedUpcomingShows'), true);
  assert.equal(e('', 'skippedUpcomingShows'), false);
});

test('a review first seen after the last held line gets a fresh held line next run', () => {
  const f = tmpLog();
  const h = harness(f, Date.parse('2026-12-10T00:00:00Z'));
  h.make()('show-a', 'skippedUpcomingShows');
  h.advance(10 * 60 * 1000);
  const firstSeen = new Date(h.clock()).toISOString();
  fs.appendFileSync(f, JSON.stringify({ showId: 'show-a', reviewKey: 'r1', stage: 'review-first-seen', at: firstSeen }) + '\n');
  h.advance(20 * 60 * 1000); // next rebuild run, well inside HELD_REFRESH_MS
  assert.equal(h.make()('show-a', 'skippedUpcomingShows'), true);
  const heldAt = latestShowHeldAt(lines(f)).get('show-a');
  assert.ok(isShowHeld(heldAt, firstSeen, new Date(h.clock())));
});
