// BRO-7654: a root-cause card's acceptance is the recurrence detector's own --check-class line. 9 such cards
// passed it (2026-11-23..12-08) and were still handed to a worker as "not a real test". The real card
// builders' lines are pinned against this form in scripts/lib/recurrence-classes.test.mjs (live-data lane,
// it loads the detector); this file stays in the blocking batch and calls the REAL decision functions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const core = require('../../scripts/lib/autonomous-recheck-core.js');

const goodTarget = { cardId: 'BRO-1', name: 'x', skip: null };
const goodCard = { id: 'BRO-1', stateType: 'unstarted', notes: 'RECHECK-AFTER: 2026-10-01' };
const pass = { status: 'pass', detail: null };

test('decideAutoClose closes a stamped root-cause card whose detector --check-class passed', () => {
  for (const verifyCmd of ['node scripts/recurrence-detector.js --check-class done-claims-longer-hold-main --quiet', 'node scripts/recurrence-detector.js --check-class missed-at-first-pass-off-broadway-wsj --quiet']) {
    assert.equal(core.isStrongAutoCloseCommand(verifyCmd), true, verifyCmd);
    assert.equal(core.decideAutoClose({ card: goodCard, target: { ...goodTarget, verifyCmd }, result: pass }).close, true, verifyCmd);
    // Exit 3 (stale snapshot / no opening yet) is unverifiable: never a close.
    assert.equal(core.decideAutoClose({ card: goodCard, target: { ...goodTarget, verifyCmd }, result: { status: 'unverifiable' } }).close, false);
  }
  // Only the read-only check form: any other detector mode stays weak.
  for (const verifyCmd of ['node scripts/recurrence-detector.js --check', 'node scripts/recurrence-detector.js', 'node scripts/recurrence-detector.js --check-class x --quiet --apply']) {
    assert.equal(core.isStrongAutoCloseCommand(verifyCmd), false, verifyCmd);
  }
});

test('a --check-class card never closes before its RECHECK-AFTER date, even stamped L1', () => {
  const verifyCmd = 'node scripts/recurrence-detector.js --check-class some-class --quiet';
  const now = new Date('2026-12-01T12:00:00Z');
  for (const notes of ['RECHECK-AFTER: 2026-12-20', 'RECHECK-AFTER: 2026-12-20\nLEVEL: L1']) {
    const d = core.decideAutoClose({ card: { ...goodCard, notes }, target: { ...goodTarget, verifyCmd }, result: pass, now });
    assert.equal(d.close, false, notes);
  }
});
