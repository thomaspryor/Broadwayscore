// BRO-6594: requires the real planner (CLAUDE.md rule 15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { expectedSource, planRepairs, planBrokenJson } = require('./rename-crosswire.js');

const OLD = '_pending/the-heart/deadline--7fd7345c.json';
const THR = '_pending/medea/hollywood-reporter--2c44c6f9.json';
const FT = '_pending/medea/financialtimes--16b6f926.json';

test('expectedSource: untouched by us -> remote, only us -> ours, both -> null', () => {
  const ours = new Set([OLD, FT]);
  const remote = new Set([OLD, THR]);
  assert.equal(expectedSource(THR, ours, remote), 'remote');
  assert.equal(expectedSource(FT, ours, remote), 'ours');
  assert.equal(expectedSource(OLD, ours, remote), null);
  assert.equal(expectedSource('shows.json', ours, remote), 'remote');
});

test('planRepairs: the live cross-wire (our FT content in the remote THR path) is restored to remote', () => {
  const plan = planRepairs({
    paths: [THR, FT, OLD],
    oursTouched: new Set([OLD, FT]),
    remoteTouched: new Set([OLD, THR]),
    blobs: {
      head: new Map([[THR, 'ft-ish-mix'], [FT, 'ft']]),
      ours: new Map([[FT, 'ft']]),
      remote: new Map([[THR, 'thr']]),
    },
  });
  assert.deepEqual(plan, [{ path: THR, source: 'remote', action: 'restore' }]);
});

test('planRepairs: our addition lost to a pairing is restored; a path git invented is deleted', () => {
  const plan = planRepairs({
    paths: [FT, 'x/moved.json'],
    oursTouched: new Set([FT]),
    remoteTouched: new Set(),
    blobs: { head: new Map([['x/moved.json', 'ft']]), ours: new Map([[FT, 'ft']]), remote: new Map() },
  });
  assert.deepEqual(plan, [
    { path: FT, source: 'ours', action: 'restore' },
    { path: 'x/moved.json', source: 'remote', action: 'delete' },
  ]);
});

test('planRepairs: no-op when HEAD already matches each one-sided path, and both-touched paths are never touched', () => {
  const plan = planRepairs({
    paths: [FT, THR, 'reviews.json'],
    oursTouched: new Set([FT, 'reviews.json']),
    remoteTouched: new Set([THR, 'reviews.json']),
    blobs: {
      head: new Map([[FT, 'ft'], [THR, 'thr'], ['reviews.json', 'merged']]),
      ours: new Map([[FT, 'ft'], ['reviews.json', 'o']]),
      remote: new Map([[THR, 'thr'], ['reviews.json', 'r']]),
    },
  });
  assert.deepEqual(plan, []);
});

test('BRO-10081: planBrokenJson redoes only a proven rename collision, keeping our edits', () => {
  const FROM = 'show-a/tribune--unknown.json';
  const TO = 'show-a/tribune--levy.json';
  const store = {
    base: '{"t":1,"s":1}', edit: '{"t":1,"s":2}', named: '{"t":1,"s":1,"critic":"Levy"}', later: '{"t":9}',
    marked: '{\n<<<<<<<< HEAD:x\n"s":2\n========\n>>>>>>>> y\n}', cut: '{"t":', markedMain: '<<<<<<< a',
  };
  const plan = ({ head = 'marked', ours = 'named', remote = 'named', from = 'edit', base = 'base', renames = [[TO, FROM]] } = {}) => planBrokenJson({
    paths: [TO], renames: new Map(renames), read: (oid) => store[oid],
    blobs: {
      head: new Map([[TO, head]]), remote: new Map([[TO, remote]]), base: new Map([[FROM, base]]),
      ours: new Map([...(ours ? [[TO, ours]] : []), ...(from ? [[FROM, from]] : [])]),
    },
  });
  assert.deepEqual(JSON.parse(plan()[0].content), { t: 1, s: 2, critic: 'Levy' });
  assert.equal(plan({ from: 'base' })[0].content, store.named, 'we changed nothing in the old file');
  assert.equal(plan({ from: null })[0].content, store.named, 'we removed the old file');
  assert.deepEqual(plan({ head: 'later' }), [], 'a valid later edit stands');
  assert.deepEqual(plan({ head: 'cut' }), [], 'broken some other way: hold the push');
  assert.deepEqual(plan({ ours: 'later' }), [], 'the sides differ: hold the push');
  assert.deepEqual(plan({ ours: null }), [], 'we never held it');
  assert.deepEqual(plan({ ours: 'markedMain', remote: 'markedMain' }), [], 'main is broken too');
  assert.deepEqual(plan({ from: 'cut' }), [], 'our edit is unreadable: hold the push');
  Object.assign(store, {
    urlBase: '{"url":"https://a.com/x","s":1}', urlEdit: '{"url":"https://a.com/x","s":2}',
    urlNamed: '{"url":"https://a.com/x","s":1,"critic":"Levy"}', urlOther: '{"url":"https://a.com/other","s":1,"critic":"Levy"}',
  });
  const withUrl = (named) => plan({ ours: named, remote: named, from: 'urlEdit', base: 'urlBase' });
  assert.equal(JSON.parse(withUrl('urlNamed')[0].content).s, 2);
  assert.deepEqual(withUrl('urlOther'), [], 'git paired another article: never lend it our edits');
  const scored = (llm, at, extra) => JSON.stringify({ url: 'https://a.com/x', fullText: 'x', assignedScore: llm, scoreSource: 'anchored-v6', llmMetadata: { scoredAt: at }, ...extra });
  store.old = scored(50, '2026-01-01T00:00:00Z');
  store.longerOldScore = scored(60, '2026-01-02T00:00:00Z', { fullText: 'xx' });
  store.newScore = scored(80, '2026-02-01T00:00:00Z');
  assert.equal(JSON.parse(plan({ ours: 'newScore', remote: 'newScore', from: 'longerOldScore', base: 'old' })[0].content).assignedScore, 80, 'the newest score wins');
  assert.deepEqual(plan({ renames: [] }), [], 'no rename to explain it: hold the push');
});
