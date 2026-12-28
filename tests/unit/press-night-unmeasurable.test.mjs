// RULE21 BRO-10002: an expired census-only gap is terminal, never a measured PASS.
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const lib = require('../../scripts/lib/press-night-record.js');
const note = require('../../scripts/lib/press-night-audit-note.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'press-night-unmeasurable-'));
const registry = path.join(dir, 'registry.json');
fs.writeFileSync(registry, JSON.stringify({ outlets: { fixture: { displayName: 'Fixture', aliases: [] } } }));
const aliases = path.join(dir, 'aliases.json');
fs.writeFileSync(aliases, '{}');
// Exercise the real normalizer using a fixture, with no dependency on live repo data.
const dataDir = path.resolve(import.meta.dirname, '../../data') + path.sep;
const readFile = fs.readFileSync.bind(fs);
const unexpectedReads = [];
mock.method(fs, 'readFileSync', (file, ...args) => {
  if (typeof file === 'string' && file.startsWith(dataDir)) {
    if (path.basename(file) === 'outlet-registry.json') return readFile(registry, ...args);
    if (path.basename(file) === 'auto-critic-aliases.json') return readFile(aliases, ...args);
    unexpectedReads.push(file);
    throw new Error(`Unexpected live data read: ${file}`);
  }
  return readFile(file, ...args);
});
after(() => {
  mock.restoreAll();
  fs.rmSync(dir, { recursive: true, force: true });
  assert.deepEqual(unexpectedReads, []);
});

const EMB = '2026-12-01T21:00:00.000Z';
const at = min => new Date(Date.parse(EMB) + min * 60000).toISOString();
const opts = { nowMs: Date.parse(at(1440)) };
const review = { outlet: 'Fixture', critic: 'A', date: '2026-12-01', tier: 1 };
function record() {
  const rec = lib.emptyRecord({ showId: 'fixture-show', night: '2026-12-01', market: 'off-west-end', embargoAt: EMB });
  lib.applySample(rec, { at: at(-5), reviews: [] });
  lib.applySample(rec, { at: at(10), reviews: [review] });
  lib.applySample(rec, { at: at(360), reviews: [review] });
  rec.probe.endedAt = at(361);
  rec.reference['2h'] = lib.referenceFrom({ census: null, verdict: null, fetchedAt: at(120), liveCount: 1 });
  rec.reference.end = { ...rec.reference['2h'], fetchedAt: at(360) };
  rec.fileState = { capturedAt: at(360), files: [{ outletId: 'fixture', critic: 'A', includable: true, firstSeenAt: at(5) }] };
  return rec;
}
function held(rec, verdict = 'UNKNOWN', options = opts) {
  const result = lib.checkDisposition(rec, options);
  assert.equal(result.verdict, verdict);
  assert.equal(result.exitCode, 1);
  return result;
}

test('expired no-census and uncaptured census close as UNMEASURABLE, preserving UNKNOWN gates', () => {
  for (const missingReference of [false, true]) {
    const rec = record();
    if (missingReference) rec.reference = {};
    const before = structuredClone(rec);
    const measured = lib.evaluateCheck(rec);
    assert.equal(measured.verdict, 'UNKNOWN');
    const result = lib.checkDisposition(rec, opts);
    assert.equal(result.verdict, 'UNMEASURABLE');
    assert.equal(result.exitCode, 0);
    assert.match(result.reason, /census/i);
    assert.deepEqual(result.gates, measured.gates);
    assert.deepEqual(result.gates.filter(g => g.required && g.status !== 'pass').map(g => g.status), ['unknown', 'unknown']);
    assert.deepEqual(rec, before);
  }
});

test('waits until after the full probe window, even if finalized early', () => {
  const rec = record();
  rec.probe.endedAt = at(240);
  for (const min of [-1, 120, 359, 360]) held(rec, 'UNKNOWN', { nowMs: Date.parse(at(min)) });
  assert.equal(lib.checkDisposition(rec, { nowMs: Date.parse(at(361)) }).verdict, 'UNMEASURABLE');
  held(rec, 'UNKNOWN', { nowMs: NaN });
  rec.probe.endedAt = at(1500);
  held(rec);
});

test('FAIL gates always hold the card, including file misses without a census', () => {
  const dropped = record();
  lib.applySample(dropped, { at: at(365), reviews: [] });
  held(dropped, 'FAIL');
  const missed = record();
  missed.fileState.files.push({ outletId: 'fixture', critic: 'B', includable: true, firstSeenAt: at(130) });
  held(missed, 'FAIL');
  const slow = record();
  slow.perReview[0].firstLiveAt = at(90);
  slow.perReview[0].prevOkSampleAt = at(85);
  slow.firstOutletPublishAt = { at: EMB, precision: 'exact' };
  held(slow, 'FAIL');
});

test('expiry uses the corrected embargo or proven release, and respects a longer review window', () => {
  const rec = record();
  rec.reference = {};
  rec.perReview[0].firstLiveAt = at(70);
  rec.perReview[0].prevOkSampleAt = at(65);
  rec.fileState.files[0].firstSeenAt = at(65);
  rec.fileState.capturedAt = at(300);
  rec.probe.lastOkSampleAt = at(300);
  rec.probe.endedAt = at(300);
  const show = { id: rec.showId, category: rec.market, openingDate: rec.night, reviewEmbargoAt: at(60) };
  held(rec, 'UNKNOWN', { show, nowMs: Date.parse(at(400)) });
  assert.equal(lib.checkDisposition(rec, { show, nowMs: Date.parse(at(421)) }).verdict, 'UNMEASURABLE');
  rec.perReview[0].publishAt = at(60);
  rec.perReview[0].publishPrecision = 'exact';
  rec.firstOutletPublishAt = lib.firstOutletPublish(rec);
  rec.publishedBy = { path: 'lane' };
  rec.laneShadow = { discoveredByOutlet: { fixture: at(65) } };
  const measured = lib.evaluateCheck(rec);
  assert.equal(measured.release.verdictUses, 'observed');
  held(rec, 'UNKNOWN', { nowMs: Date.parse(at(400)) });
  assert.equal(lib.checkDisposition(rec, { nowMs: Date.parse(at(421)) }).verdict, 'UNMEASURABLE');
  const longer = record();
  longer.fileState.capturedAt = at(600);
  held(longer, 'UNKNOWN', { nowMs: Date.parse(at(500)), sameNightEndH: 8 });
  assert.equal(lib.checkDisposition(longer, { nowMs: Date.parse(at(511)), sameNightEndH: 8 }).verdict, 'UNMEASURABLE');
});

test('other UNKNOWN causes and pending late reviews cannot hide behind missing census', () => {
  held(null);
  for (const change of [
    r => { delete r.fileState; },
    r => { r.fileState.capturedAt = at(120); },
    r => { r.probe.samples = r.probe.failedSamples; },
    r => { r.embargoAt = null; },
    r => { r.reference['2h'].fetchedAt = at(300); },
    r => { r.reference['2h'].status = 'capture-error'; },
    r => { r.probe.incompleteReason = 'probe stopped early'; },
    r => {
      r.probe.lastOkSampleAt = at(135);
      r.fileState.files.push({ outletId: 'fixture', critic: 'B', includable: true, firstSeenAt: at(130) });
    },
  ]) {
    const rec = record(); change(rec); held(rec);
  }
  const pending = record();
  pending.probe.lastOkSampleAt = at(135);
  pending.fileState.files.push({ outletId: 'fixture', critic: 'B', includable: true, firstSeenAt: at(130) });
  assert.match(lib.sameNightCheck(pending, lib.DEFAULT_GATES).detail, /not yet live/);
});

test('a usable census remains actionable or PASS, and a deferred embargo stays terminal', () => {
  const rec = record();
  const census = { status: 'complete', count: 1, covered: 1, coverage: 1, missing: [], fetchedAt: at(120) };
  rec.reference.end = { ...census, fetchedAt: at(360) };
  held(rec); // An end census can still rebuild +2h coverage.
  rec.reference['2h'] = census;
  const passing = lib.checkDisposition(rec, opts);
  assert.equal(passing.verdict, 'PASS');
  assert.equal(passing.exitCode, 0);
  rec.reference['2h'] = { ...census, coverage: 0, covered: 0, missing: ['fixture'] };
  held(rec, 'FAIL');
  const deferred = lib.checkDisposition(null, { ...opts, night: '2026-12-01', show: {
    id: 'fixture-show', openingDate: '2026-12-01', reviewEmbargoAt: '2026-12-02T21:00:00Z', category: 'west-end',
  } });
  assert.equal(deferred.verdict, 'EMBARGO-LATER');
  assert.equal(deferred.exitCode, 0);
});

test('audit summaries record UNMEASURABLE and cannot summarize it as PASS or a repairable gap', () => {
  const rec = record();
  fs.writeFileSync(lib.recordPath(dir, rec.showId, rec.night), JSON.stringify(rec));
  const results = note.pressNightResults({ nights: [rec.night], dir, ...opts });
  assert.equal(results[0].verdict, 'UNMEASURABLE');
  assert.match(note.formatSummary(results), /^Press-night record: UNMEASURABLE/);
  const annotated = note.annotateAuditText('Opening-night audit 2026-12-02', 'Routine log; no fixes needed.', { dir, ...opts });
  assert.match(annotated.text, /UNMEASURABLE/);
  assert.match(annotated.text, /terminal/i);
  assert.doesNotMatch(annotated.text, /no fixes needed|until each line is explained or fixed/i);
  assert.match(note.formatSummary([...results, { verdict: 'FAIL', gates: [] }]), /^Press-night record: FAIL/);
});
