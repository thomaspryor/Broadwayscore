import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const board = require('../../scripts/lib/board-categories.js');
const { summarizeAwaitingCheck } = require('../../scripts/lib/board-summary.js');
const { validateCastExtraction } = require('../../scripts/lib/cast-extraction-guards.js');
const { audit } = require('../../scripts/lib/cast-contamination-audit.js');
const now = new Date('2026-11-21T12:00:00Z');
const issue = (description = '') => ({ identifier: 'BRO-1', title: 'Test', priority: 3, state: { name: 'Paused', type: 'backlog' }, description: `RECHECK-AFTER: 2026-11-03\n${description}`, comments: { nodes: [] }, labels: { nodes: [] } });
const fail = { event: 'recheck', cardId: 'BRO-1', status: 'fail', runId: 'new', ts: '2026-11-04T09:00:00Z', earliestPass: { at: '2026-11-20T00:00:00Z' } };
const hold = { event: 'recheck-handoff-held', cardId: 'BRO-1', runId: 'new', ts: '2026-11-04T09:00:01Z' };

test('a hold from another run cannot hide a failed check', () => {
  assert.equal(board.lastRecheckStatuses([fail, { ...hold, runId: 'old' }], now.getTime()).get('BRO-1'), 'fail');
});

test('a parked held card remains parked instead of waiting for its check', () => {
  const r = board.categorizeBoard([issue('PARKED: needs an API key from the vendor')], { now, lastRecheckStatusById: new Map([['BRO-1', 'held']]) });
  assert.equal(r.cards[0].category, 'parked-real-block');
  assert.equal(r.categories.find(c => c.key === 'dated-future').overlap, 0);
});

test('digest counts a due card even when the recent hold set contains it', () => {
  const statuses = board.lastRecheckStatuses([fail, hold], now.getTime());
  assert.equal(statuses.get('BRO-1'), 'due');
  const r = summarizeAwaitingCheck([issue()], { now, lastRecheckStatusById: statuses, earlyHeldIds: new Set(['BRO-1']) });
  assert.equal(r.overdue, 1);
  assert.equal(r.waiting, 0);
});

for (const [kind, role, validationSignal, auditSignal] of [
  ['opera', 'Carmen', 'opera-role-contamination:2', 'OPERA_ROLES:2'],
  ['TV', 'Bridgerton', 'tv-role-contamination:2', 'TV_ROLES:2'],
]) {
  test(`${kind} role rows count distinct people through extraction and audit`, () => {
    const one = [{ name: 'Alex Example', role }, { name: 'alex example', role }];
    const two = [...one, { name: 'Blair Example', role }];
    assert.equal(validateCastExtraction(one, 'A Play').ok, true);
    assert.ok(validateCastExtraction(two, 'A Play').reasons.includes(validationSignal));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cast-audit-'));
    try {
      const castDir = path.join(dir, 'cast'); fs.mkdirSync(castDir);
      const showsFile = path.join(dir, 'shows.json');
      fs.writeFileSync(showsFile, JSON.stringify({ shows: [{ id: 'a-play', venue: 'Test' }] }));
      const file = path.join(castDir, 'a-play.json');
      const write = cast => fs.writeFileSync(file, JSON.stringify({ showId: 'a-play', currentCast: cast }));
      write(one);
      assert.deepEqual(audit({ castDir, showsFile }), []);
      write(two);
      const results = audit({ castDir, showsFile });
      assert.equal(results.length, 1);
      assert.equal(results[0].severity, 'fail');
      assert.ok(results[0].flags.includes(auditSignal));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
}
