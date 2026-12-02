// BRO-7568: season tokens are refused as show ids (BRO-6503's VERIFY could never pass).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { parseArgs, verifyBackfill, main } = require('./verify-data-backfill.js');

test('outlet IDs are rejected unless they are also real show IDs', () => {
  const outlets = new Set(['broadwayworld', 'theatermania']);
  const options = parseArgs(['--show=one-2026,broadwayworld', '--reviews=3']);
  assert.throws(() => verifyBackfill([{ id: 'one-2026' }], [], options, undefined, outlets), /broadwayworld.*outlet, not a show.*review.*content/i);
  assert.throws(() => verifyBackfill([], [], parseArgs(['--show=theatermania']), undefined, outlets), /theatermania.*outlet, not a show/);
  assert.equal(verifyBackfill([{ id: 'broadwayworld' }], [], parseArgs(['--show=broadwayworld']), undefined, outlets)[0].ok, true);
});

test('a season token is refused with a pointer to the season audit', () => {
  for (const tok of ['we-2011-12', 'we-2010-2011', 'bw-2024-25']) {
    assert.throws(() => parseArgs([`--show=top-hat-west-end-2012,${tok}`]), /is a season, not a show.*audit-we-historical-season/);
  }
});

test('real show ids, including ones ending in a year, still parse', () => {
  const r = parseArgs(['--show=top-hat-west-end-2012,we-will-rock-you-west-end-2002', '--images']);
  assert.deepStrictEqual(r.showIds, ['top-hat-west-end-2012', 'we-will-rock-you-west-end-2002']);
  assert.equal(r.images, true);
});

test('unknown show ids are usage errors with a coverage hint', () => {
  for (const id of ['329', 'almeida', 'youngvic']) {
    assert.throws(() => verifyBackfill([{ id: 'real-2026' }], [], parseArgs([`--show=${id}`, '--reviews=1'])), /show missing.*ids expected.*coverage command/i);
  }
  assert.equal(verifyBackfill([{ id: 'real-2026' }], [], parseArgs(['--show=real-2026']))[0].ok, true);
});

test('a future show remains an unmet check, not invalid arguments', () => {
  const [result] = verifyBackfill([{ id: 'real-2026' }], [], parseArgs(['--show=no-such-show-2099', '--reviews=1']));
  assert.equal(result.ok, false);
  assert.ok(result.problems.includes('show missing'));
});

test('CLI returns exit 1 for a future show', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'backfill-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'data'));
  for (const [name, data] of Object.entries({ 'shows.json': { shows: [] }, 'reviews.json': { reviews: [] }, 'outlet-registry.json': { outlets: {} } })) {
    fs.writeFileSync(path.join(root, 'data', name), JSON.stringify(data));
  }
  const messages = [];
  const log = console.log;
  console.log = (message) => messages.push(message);
  try {
    assert.equal(main(['--show=no-such-show-2099', '--reviews=1'], root), 1);
    assert.match(messages.join('\n'), /FAIL no-such-show-2099: show missing/);
  } finally {
    console.log = log;
  }
});
