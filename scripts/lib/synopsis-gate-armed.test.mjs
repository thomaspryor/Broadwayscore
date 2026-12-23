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
// Synthetic fixture (no live data read): only the synopsis ERROR line matters here.
const base = {
  id: 'fixture-show-2026', title: 'Fixture Show', slug: 'fixture-show', status: 'open',
  venue: 'Fixture Theatre', category: 'musical', openingDate: '2026-01-01',
};

function run(synopsis) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syn-gate-'));
  const file = path.join(dir, 'shows.json');
  const show = { ...base, synopsis };
  fs.writeFileSync(file, JSON.stringify({ shows: [show] }));
  const r = spawnSync('node', ['scripts/validate-data.js'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, VALIDATE_DATA_SHOWS_JSON: file },
  });
  fs.rmSync(dir, { recursive: true, force: true });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

const synopsisErrors = (out) => out.split('\n').filter((l) => l.includes('ERROR') && /synopsis/i.test(l));

for (const [name, bad] of [
  ['accessibility text', 'A lovely musical about family. Wheelchair accessible seating and restrooms are available.'],
  ['wiki markup', 'A musical about {{family}} and friends that goes on for a good while.'],
  ['trailing comma', 'A musical about a family who travels the world and then,'],
]) {
  test(`bad synopsis (${name}) makes validate-data fail`, () => {
    const r = run(bad);
    assert.notEqual(r.code, 0);
    assert.ok(synopsisErrors(r.out).length >= 1, 'expected a synopsis ERROR line:\n' + r.out.slice(-1500));
  });
}

test('good synopsis produces no synopsis ERROR', () => {
  const r = run('A young woman leaves her village and discovers a hidden city beneath the sea, where she must choose between loyalty and freedom.');
  assert.equal(synopsisErrors(r.out).length, 0, r.out.slice(-1500));
  // validate-data exits non-zero on a 1-show fixture for unrelated reasons
  // (minimum counts), so the contrast is the synopsis ERROR line, not the exit code.
});

test('pronoun-led Wikipedia lede ("It is a two-act play") is not a title mismatch', () => {
  const { ledeTitleMismatch } = require('./synopsis-fact-check.js');
  assert.equal(ledeTitleMismatch({ title: 'The Woolgatherer', synopsis: 'It is a two-act play, set entirely in a small apartment.' }), null);
});

test('a person-biography lede ("He is an American playwright") is still flagged', () => {
  const { ledeTitleMismatch } = require('./synopsis-fact-check.js');
  assert.ok(ledeTitleMismatch({ title: 'Cats', synopsis: 'He is an American playwright born in 1958.' }));
});
