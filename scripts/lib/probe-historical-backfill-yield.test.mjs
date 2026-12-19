// BRO-8323: with no review data the probe must refuse, not print "low-yield"
// (a stop-the-backfill verdict drawn from zero files).
// Run: node --test scripts/lib/probe-historical-backfill-yield.test.mjs
// LIVE-DATA-LANE: spawns the real probe, which reads the bot-written data/audit/historical-backfill-cursor.json.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const probe = new URL('../probe-historical-backfill-yield.js', import.meta.url).pathname;
const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-empty-'));
after(() => fs.rmSync(empty, { recursive: true, force: true }));

test('missing review data exits 2 with no verdict', () => {
  for (const dir of [empty, path.join(empty, 'absent')]) {
    const r = spawnSync(process.execPath, [probe], { env: { ...process.env, REVIEW_TEXTS_DIR: dir }, encoding: 'utf8' });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /low-yield|keep/);
    assert.match(r.stderr, /No review data/);
  }
});

test('a partial checkout (unrelated shows only) exits 2 with no verdict', () => {
  const partial = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-partial-'));
  try {
    fs.mkdirSync(path.join(partial, 'some-unrelated-show-2026'));
    fs.writeFileSync(path.join(partial, 'some-unrelated-show-2026', 'x.json'), '{}');
    const r = spawnSync(process.execPath, [probe], { env: { ...process.env, REVIEW_TEXTS_DIR: partial }, encoding: 'utf8' });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /low-yield|keep/);
    assert.match(r.stderr, /covers only 0 of \d+ backfill shows/);
  } finally { fs.rmSync(partial, { recursive: true, force: true }); }
});

test('boundary: real backfill shows present for just under half refuses; half gets a verdict', () => {
  const batches = JSON.parse(fs.readFileSync(new URL('../backfill-batches.json', import.meta.url), 'utf8'));
  const all = [...new Set(batches.flat())];
  const half = Math.ceil(all.length / 2);
  for (const [count, wantRefuse] of [[half - 1, true], [half, false]]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-boundary-'));
    try {
      for (const id of all.slice(0, count)) fs.mkdirSync(path.join(dir, id));
      const r = spawnSync(process.execPath, [probe], { env: { ...process.env, REVIEW_TEXTS_DIR: dir }, encoding: 'utf8' });
      if (wantRefuse) {
        assert.equal(r.status, 2, `${count}/${all.length}: ${r.stdout}${r.stderr}`);
        assert.match(r.stderr, new RegExp(`covers only ${count} of ${all.length}`));
      } else {
        assert.equal(r.status, 0, `${count}/${all.length}: ${r.stdout}${r.stderr}`);
        assert.match(r.stdout, /net yield/);
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});
