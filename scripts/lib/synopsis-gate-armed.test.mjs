// LIVE-DATA-LANE: spawns validate-data.js, which reads live reviews/aliases/retired-ids core data
// BRO-9464: synopsis fact checks in validate-data.js are error() (not warn()).
// A bad synopsis in a fixture shows.json must make validate-data exit non-zero
// with a synopsis ERROR line; the same fixture with a good synopsis must not.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '..', '..');
// Synthetic fixture (no live data read): only the synopsis ERROR lines matter here.
const SHOWS = {
  'fixture-access-2026': 'A lovely musical about family. Wheelchair accessible seating and restrooms are available.',
  'fixture-wiki-2026': 'A musical about {{family}} and friends that goes on for a good while.',
  'fixture-comma-2026': 'A musical about a family who travels the world and then,',
  'fixture-good-2026': 'A young woman leaves her village and discovers a hidden city beneath the sea, where she must choose between loyalty and freedom.',
};

// One run for all four: validate-data also reads the whole live corpus (over a minute), and a run
// per synopsis passed the lane's 300s limit, so the drift job went red on a slow day (BRO-9840).
let result;
function run() {
  if (result) return result;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syn-gate-'));
  const file = path.join(dir, 'shows.json');
  const shows = Object.entries(SHOWS).map(([id, synopsis]) => ({
    id, title: id, slug: id, status: 'open', venue: 'Fixture Theatre', category: 'musical', openingDate: '2026-01-01', synopsis,
  }));
  fs.writeFileSync(file, JSON.stringify({ shows }));
  const r = spawnSync('node', ['scripts/validate-data.js'], {
    cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, VALIDATE_DATA_SHOWS_JSON: file },
  });
  fs.rmSync(dir, { recursive: true, force: true });
  result = { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
  return result;
}

const synopsisErrors = (id) => run().out.split('\n').filter((l) => l.includes('ERROR') && /synopsis/i.test(l) && l.includes(id));

test('validate-data fails on a bad synopsis, naming the show', () => {
  assert.equal(run().code, 1, run().out.slice(-1500));
  for (const id of ['fixture-access-2026', 'fixture-wiki-2026', 'fixture-comma-2026']) {
    assert.ok(synopsisErrors(id).length >= 1, `expected a synopsis ERROR line for ${id}:\n` + run().out.slice(-1500));
  }
});

test('good synopsis produces no synopsis ERROR', () => {
  // The run exits non-zero for the bad ones (and for minimum counts), so the contrast is the ERROR line.
  assert.match(run().out, /fixture-|shows/i);
  assert.deepEqual(synopsisErrors('fixture-good-2026'), []);
});

test('pronoun-led Wikipedia lede ("It is a two-act play") is not a title mismatch', () => {
  const { ledeTitleMismatch } = require('./synopsis-fact-check.js');
  assert.equal(ledeTitleMismatch({ title: 'The Woolgatherer', synopsis: 'It is a two-act play, set entirely in a small apartment.' }), null);
});

test('a person-biography lede ("He is an American playwright") is still flagged', () => {
  const { ledeTitleMismatch } = require('./synopsis-fact-check.js');
  assert.ok(ledeTitleMismatch({ title: 'Cats', synopsis: 'He is an American playwright born in 1958.' }));
});
