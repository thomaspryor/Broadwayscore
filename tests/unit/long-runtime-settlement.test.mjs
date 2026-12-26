// Unit tests for the long-runtime model check (BRO-9400): runtimes over 3.5h are settled by models, never a person.
// Tests the real modules via require() (feedback_test_extraction_pattern.md).

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const S = require('../../scripts/lib/long-runtime-settlement');
const { isVerifiedRuntime, runtimesToCheck } = require('../../scripts/lib/runtime-check-guard');

const vote = (minutes, quote = '') => ({ model: 'm', verdict: minutes === undefined ? null : { minutes, quote } });

describe('long-runtime-settlement', () => {
  describe('candidateOf', () => {
    it('picks a held value before the published one', () => {
      const c = S.candidateOf({ runtime: '2h', runtimeHeld: { value: '5h' } }, { isVerifiedRuntime });
      assert.deepEqual(c, { value: '5h', kind: 'held' });
    });
    it('picks a long published runtime nobody verified', () => {
      assert.deepEqual(S.candidateOf({ runtime: '4h 20m' }, { isVerifiedRuntime }), { value: '4h 20m', kind: 'published' });
    });
    it('skips a verified long runtime and a normal one', () => {
      assert.equal(S.candidateOf({ runtime: '4h 20m', runtimeVerified: { runtime: '4h 20m', source: 'https://x' } }, { isVerifiedRuntime }), null);
      assert.equal(S.candidateOf({ runtime: '2h 30m' }, { isVerifiedRuntime }), null);
      assert.equal(S.candidateOf({ runtime: '3h 30m' }, { isVerifiedRuntime }), null); // exactly 3.5h is not over
    });
  });

  describe('isDue', () => {
    const cand = { value: '4h', kind: 'published' };
    const now = Date.parse('2026-12-15T12:00:00Z');
    it('is due when never checked, or checked for another value', () => {
      assert.equal(S.isDue({}, cand, now), true);
      assert.equal(S.isDue({ runtimeCheck: { value: '5h', done: true } }, cand, now), true);
    });
    it('waits RETRY_DAYS after a failed try, and stops when done or out of attempts', () => {
      assert.equal(S.isDue({ runtimeCheck: { value: '4h', at: '2026-12-12T12:00:00Z', attempts: 1 } }, cand, now), false);
      assert.equal(S.isDue({ runtimeCheck: { value: '4h', at: '2026-12-01T12:00:00Z', attempts: 1 } }, cand, now), true);
      assert.equal(S.isDue({ runtimeCheck: { value: '4h', done: true } }, cand, now), false);
      assert.equal(S.isDue({ runtimeCheck: { value: '4h', at: '2026-11-01T12:00:00Z', attempts: S.MAX_ATTEMPTS } }, cand, now), false);
    });
  });

  describe('parseReply', () => {
    it('reads minutes and quote from JSON with prose around it', () => {
      assert.deepEqual(S.parseReply('Sure: {"minutes": 290, "quote": "Running time: 4 hours 50 minutes", "why": "x"}'), { minutes: 290, quote: 'Running time: 4 hours 50 minutes' });
    });
    it('accepts null minutes and refuses junk', () => {
      assert.deepEqual(S.parseReply('{"minutes": null, "quote": ""}'), { minutes: null, quote: '' });
      assert.equal(S.parseReply('no json'), null);
      assert.equal(S.parseReply('{"minutes": 5}'), null); // 5 minutes is not a show
      assert.equal(S.parseReply('{"quote": "x"}'), null);
    });
  });

  describe('decidePage', () => {
    const page = 'Tickets. Running time: approximately 4 hours and 50 minutes, including two intermissions.';
    const q = 'Running time: approximately 4 hours and 50 minutes, including two intermissions.';
    it('settles when every answering model agrees and the quote is on the page', () => {
      assert.deepEqual(S.decidePage([vote(290, q), vote(285, ''), vote()], page), { minutes: 290, quote: q });
    });
    it('needs two answering models', () => {
      assert.equal(S.decidePage([vote(290, q), vote()], page).none, true);
    });
    it('refuses a split on whether the page states it, a disagreement, or a quote not on the page', () => {
      assert.equal(S.decidePage([vote(290, q), vote(null)], page).none, true);
      assert.equal(S.decidePage([vote(290, q), vote(175, q)], page).none, true);
      assert.equal(S.decidePage([vote(290, 'Runs 4 hours 50 minutes'), vote(290, 'Runs 4h50')], page).none, true);
    });
  });

  describe('settle (confirm-only)', () => {
    it('verifies a value a source confirms within MATCH_TOLERANCE', () => {
      assert.deepEqual(S.settle({ value: '3h 40m', kind: 'published' }, { minutes: 215, url: 'u' }), { action: 'verify', runtime: '3h 40m' });
    });
    it('never replaces a published value with a source number (Cursed Child both parts vs one part)', () => {
      const out = S.settle({ value: '5h 20m', kind: 'published' }, { minutes: 175, url: 'u' });
      assert.equal(out.action, 'stop');
      assert.equal(out.runtime, undefined);
    });
    it('one contradicting page never drops a held value; it is retried, and dropped only on the last check', () => {
      assert.equal(S.settle({ value: '5h', kind: 'held' }, { minutes: 95, url: 'u' }, 0).action, 'retry');
      assert.equal(S.settle({ value: '5h', kind: 'held' }, { minutes: 95, url: 'u' }, S.MAX_ATTEMPTS - 2).action, 'retry');
      assert.equal(S.settle({ value: '5h', kind: 'held' }, { minutes: 95, url: 'u' }, S.MAX_ATTEMPTS - 1).action, 'drop');
      // a later check that confirms it still verifies
      assert.equal(S.settle({ value: '5h', kind: 'held' }, { minutes: 300, url: 'u' }, S.MAX_ATTEMPTS - 1).action, 'verify');
    });
    it('retries with no source, then drops a held value or stops on a published one', () => {
      assert.equal(S.settle({ value: '5h', kind: 'held' }, null, 0).action, 'retry');
      assert.equal(S.settle({ value: '5h', kind: 'held' }, null, S.MAX_ATTEMPTS - 1).action, 'drop');
      assert.equal(S.settle({ value: '4h', kind: 'published' }, null, S.MAX_ATTEMPTS - 1).action, 'stop');
    });
  });
});

describe('isDue backoff', () => {
  it('an uncounted try (outage: only triedAt) also waits RETRY_DAYS, so no daily paid re-search', () => {
    const now = Date.parse('2026-12-20T00:00:00Z');
    const cand = { value: '5h', kind: 'held' };
    assert.equal(S.isDue({ runtimeCheck: { value: '5h', attempts: 0, triedAt: '2026-12-19T00:00:00Z' } }, cand, now), false);
    assert.equal(S.isDue({ runtimeCheck: { value: '5h', attempts: 0, triedAt: '2026-12-10T00:00:00Z' } }, cand, now), true);
    assert.equal(S.isDue({ runtimeCheck: { value: '5h', attempts: 1, at: '2026-12-01T00:00:00Z', triedAt: '2026-12-18T00:00:00Z' } }, cand, now), false);
  });
});

describe('runtimesToCheck after the model check', () => {
  it('leaves out a value the model check finished, keeps one it has not', () => {
    const shows = [
      { id: 'a', runtime: '4h', runtimeCheck: { value: '4h', done: true } },
      { id: 'b', runtime: '4h', runtimeCheck: { value: '3h 50m', done: true } },
      { id: 'c', runtime: '4h', runtimeCheck: { value: '4h', attempts: 1 } },
      { id: 'd', runtime: '2h', runtimeHeld: { value: '5h' } },
    ];
    assert.deepEqual(runtimesToCheck(shows).map((r) => r.id), ['b', 'c', 'd']);
  });
});

describe('lastTried', () => {
  it('orders never-tried first, then by the latest of triedAt and at', () => {
    assert.equal(S.lastTried({}), '');
    assert.equal(S.lastTried({ runtimeCheck: { at: '2026-12-01T00:00:00Z', triedAt: '2026-12-10T00:00:00Z' } }), '2026-12-10T00:00:00Z');
  });
});

describe('holdUncheckedLongRuntimes after a drop', () => {
  const { holdUncheckedLongRuntimes } = require('../../scripts/lib/runtime-check-guard');
  it('refuses a value the model check dropped without re-holding it', () => {
    const shows = [{ id: 'x', runtime: '5h', runtimeCheck: { value: '5h', done: true, result: 'dropped: a source states 1h 35m' } }];
    const held = holdUncheckedLongRuntimes(shows, () => [{ id: 'x', runtime: null }], { env: {} });
    assert.equal(held.length, 0);
    assert.equal(shows[0].runtime, null);
    assert.equal(shows[0].runtimeHeld, undefined);
  });
  it('still holds a new long value the check has not seen', () => {
    const shows = [{ id: 'y', runtime: '5h' }];
    const held = holdUncheckedLongRuntimes(shows, () => [{ id: 'y', runtime: '2h' }], { env: {} });
    assert.equal(held.length, 1);
    assert.equal(shows[0].runtime, '2h');
    assert.equal(shows[0].runtimeHeld.value, '5h');
  });
});
