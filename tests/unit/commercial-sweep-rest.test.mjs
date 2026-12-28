import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests');
const { completedRest, liveRests, resting, parseSweepProgress, writeSweepJson } = require('../../scripts/lib/commercial-sweep-rest');
const day = d => new Date(Date.UTC(2026, 10, d)).toISOString();
const show = { id: 'sample-2026', slug: 'sample', category: 'broadway', openingDate: '2026-11-01', status: 'open' };
const before = { designation: 'TBD', researchAttempts: 2, lastResearchedAt: day(1) };
const charge = { slug: show.slug, model: 'primary', cost: 0.4, status: 'completed', timestamp: day(8) };
const pending = { ...show, model: charge.model, researchedAt: day(8), researchTrigger: 'backlog' };
const saved = { ...before, researchAttempts: 3, lastResearchedAt: day(8), researchTrigger: 'backlog' };
const stamp = (patch = {}) => {
  const data = { show, before, saved, pending, charge, completedAt: day(8), ...patch };
  return completedRest(data.show, data.before, data.saved, data.pending, data.charge, data.completedAt);
};
const proof = stamp();
const invoice = { ...charge, backlogSavedAt: day(8) };

test('a damaged checkpoint cannot be mistaken for a new research batch', () => {
  for (const record of [{}, { completed: ['sample'], lastRunAt: day(8) },
    { startedAt: day(8), completed: ['sample'], completedAt: { sample: day(8) }, backlogRests: [proof] }]) {
    assert.deepEqual(parseSweepProgress(JSON.stringify(record)), record);
  }
  for (const text of ['{truncated private text', 'null', '"private text"', '[]', '{"completed":{}}',
    '{"completed":["a",null]}', '{"completedAt":[]}', '{"backlogRests":"invalid"}']) {
    assert.throws(() => parseSweepProgress(text), (e) => {
      assert.doesNotMatch(e.message, /private text/);
      return /progress/.test(e.message);
    });
  }
});

test('failed publication preserves a complete checkpoint, including a concurrent replacement', (t) => {
  const dir = makeTmpDir(t, 'sweep-rest-');
  const file = path.join(dir, 'progress.json');
  const previous = { completed: ['prior'] };
  const fresh = { completed: ['newer'], backlogRests: [proof] };
  writeSweepJson(file, previous);
  const read = () => parseSweepProgress(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(read(), previous);
  const rename = fs.renameSync;
  let overlap = false;
  t.mock.method(fs, 'renameSync', (src, dest) => {
    if (dest !== file || overlap) return rename(src, dest);
    assert.deepEqual(read(), previous);
    assert.deepEqual(parseSweepProgress(fs.readFileSync(src, 'utf8')), { completed: ['first'] });
    overlap = true;
    writeSweepJson(file, fresh);
    throw new Error('fixture publication refused');
  });
  assert.throws(() => writeSweepJson(file, { completed: ['first'] }), /publication refused/);
  assert.deepEqual(read(), fresh);
  assert.deepEqual(fs.readdirSync(dir), ['progress.json']);
});

test('only a confirmed final backlog attempt qualifies after a split save', () => {
  assert.deepEqual(Object.keys(proof).sort(), ['at', 'match', 'slug']);
  assert.equal(resting(show, null, [proof], [invoice], day(11)), false);
  assert.equal(resting(show, before, undefined, [invoice], day(11)), false);
  assert.equal(stamp({ saved: null }), null);
  assert.equal(stamp({ before: null }), null);
  assert.equal(resting(show, before, [proof], [{ ...invoice, timestamp: day(7) }], day(11)), false);
  assert.equal(resting(show, before, [proof], [invoice], day(11)), true);
  assert.equal(resting(show, before, [proof], [invoice, { ...charge, role: 'second-researcher' }], day(11)), true);
  for (const costs of [[], [charge], [invoice, invoice], [invoice, { ...charge, timestamp: day(9) }],
    [{ ...invoice, status: 'timeout' }], [{ ...invoice, role: 'second-researcher' }],
    [{ ...invoice, timestamp: day(9) }], [{ ...invoice, backlogSavedAt: day(9) }],
    [{ ...invoice, model: 'other' }], [{ ...invoice, cost: null }], [{ ...invoice, error: 'failed' }]]) {
    assert.equal(resting(show, before, [proof], costs, day(11)), false);
  }
  for (const rests of [[], [proof, proof], [{ ...proof, match: 'bad' }], [{ ...proof, slug: 'other' }]]) {
    assert.equal(resting(show, before, rests, [invoice], day(11)), false);
  }
});

test('a missing counter write, incomplete result or unrelated research never earns a receipt', () => {
  for (const patch of [
    { before: null }, { before: { ...before, researchAttempts: 1 } }, { before: { ...before, lastResearchedAt: day(-22) } },
    { saved: before }, { saved: { ...saved, researchAttempts: 4 } }, { saved: { ...saved, researchTrigger: 'manual' } },
    { pending: null }, { pending: { ...pending, researchTrigger: 'queued' } }, { pending: { ...pending, noData: true } },
    { pending: { ...pending, slug: 'other' } }, { pending: { ...pending, researchedAt: day(7) } },
    { charge: { ...charge, status: 'incomplete' } }, { completedAt: null }, { completedAt: day(7) },
  ]) assert.equal(stamp(patch), null);
});

test('receipt expires exactly when the ordinary counter rests and never follows a replacement production', () => {
  assert.equal(resting(show, before, [proof], [invoice], day(7)), false);
  assert.equal(resting(show, before, [proof], [invoice], day(37)), true);
  assert.equal(resting(show, before, [proof], [invoice], day(38)), false);
  assert.equal(resting(show, saved, [proof], [invoice], day(10)), false, 'normal counter owns this');
  for (const change of [{ id: 'sample-2027' }, { status: 'closed' }, { openingDate: '2026-11-02' },
    { closingDate: '2026-11-12' }, { category: 'west-end' }]) {
    assert.equal(resting({ ...show, ...change }, before, [proof], [invoice], day(10)), false);
  }
  for (const change of [{ lastResearchedAt: day(2) }, { researchAttempts: 0 }, { designation: 'Recouped' }]) {
    assert.equal(resting(show, { ...before, ...change }, [proof], [invoice], day(10)), false);
  }
  const progress = { completed: [], backlogRests: [{ ...proof, notes: 'private' }, { ...proof, match: 'bad' }, null] };
  assert.deepEqual(liveRests(progress, day(10)), [proof]);
  assert.deepEqual(liveRests(progress, day(38)), []);
  assert.deepEqual(liveRests({ backlogRests: 'broken' }, day(10)), []);
});
