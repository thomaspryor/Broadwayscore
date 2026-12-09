import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { diagnose } = require('../../scripts/lib/column-section-diagnose.js');
const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'lib', 'column-section-diagnose.js');

const shows = [
  { id: 'proof-x', title: 'Proof', openingDate: '2026-04-10' },
  { id: 'cats-x', title: 'Cats: The Jellicle Ball', openingDate: '2026-04-12' },
];

test('BRO-9027: diagnose lists paragraphs and which show titles each names', () => {
  const d = diagnose('Proof opens at the theater.\nA second paragraph about nothing.', shows[0], shows);
  assert.equal(d.paragraphs, 2);
  assert.deepEqual(d.lines[0].names, ['Proof']);
});

test('BRO-9027: CLI prints the reason for a washingtonpost row and exits 0; missing show exits 1', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-diag-'));
  try {
    fs.mkdirSync(path.join(dir, 'proof-x'));
    fs.writeFileSync(path.join(dir, 'proof-x', 'washingtonpost--a-b.json'), JSON.stringify({ url: 'https://www.washingtonpost.com/x', fullText: 'Proof opens.\nCats: The Jellicle Ball runs.' }));
    fs.writeFileSync(path.join(dir, 'shows.json'), JSON.stringify(shows));
    const env = { ...process.env, REVIEW_TEXTS_DIR: dir, SHOWS_PATH: path.join(dir, 'shows.json') };
    const ok = spawnSync('node', [SCRIPT, 'proof-x'], { env, encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /## proof-x\/washingtonpost--a-b\.json title="Proof" chars=\d+ => [\w-]+/);
    const miss = spawnSync('node', [SCRIPT, 'nope'], { env, encoding: 'utf8' });
    assert.equal(miss.status, 1);
    assert.match(miss.stdout, /show not in shows\.json/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
