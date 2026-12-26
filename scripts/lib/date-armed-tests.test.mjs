// LIVE-DATA-LANE: runs other live-lane tests (linear-done-gate, recurrence-classes, root-cause-close), which read data/shows.json and the audit ledgers (BRO-7101).
// Several close-out rules are advisory until a hard-coded date, then block. A test that reads the real
// clock passes until that date and then turns main red for every landing (2026-12-22, ROOT_CAUSE_CLOSE).
// This runs those rules' tests with the clock past the LAST arming date in the code, so the break shows
// up in the change that adds the rule. The date comes from the constants, never from today.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const LIB = path.dirname(fileURLToPath(import.meta.url));
const DATE_RE = /\b[A-Z_]*BLOCK(?:ING)?_FROM = '(\d{4}-\d{2}-\d{2})/g;
// Reads another module's date, so it has no constant of its own.
const EXTRA = ['root-cause-stop.test.mjs'];

/** Every module with an arming date: its latest date and its own test file. */
function armedModules() {
  const mods = fs.readdirSync(LIB).filter((f) => /\.m?js$/.test(f) && !/\.test\./.test(f)).flatMap((f) => {
    const dates = [...fs.readFileSync(path.join(LIB, f), 'utf8').matchAll(DATE_RE)].map((m) => m[1]);
    return dates.length ? [{ test: f.replace(/\.m?js$/, '.test.mjs'), date: dates.sort().at(-1) }] : [];
  });
  assert.ok(mods.length >= 3, `found only ${mods.length} modules with an arming date; the constant names changed`);
  return mods;
}

test('close-out rule tests still pass once every rule has armed', () => {
  const mods = armedModules();
  const files = [...new Set([...mods.map((m) => m.test), ...EXTRA])];
  for (const f of files) assert.ok(fs.existsSync(path.join(LIB, f)), `${f} is missing: a module with an arming date needs its own test here`);
  const now = Math.max(Date.now(), Date.parse(`${mods.map((m) => m.date).sort().at(-1)}T00:00:00Z`) + 36 * 3600e3); // past that whole day
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'armed-')); // own TMPDIR: the stop-hook tests clear their budget files there
  try {
    const clock = path.join(dir, 'clock.cjs');
    fs.writeFileSync(clock, `const R = Date, off = ${now} - R.now();
globalThis.Date = class Date extends R { constructor(...a) { if (a.length) super(...a); else super(R.now() + off); } static now() { return R.now() + off; } };\n`);
    const env = { ...process.env, TMPDIR: dir, NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require ${clock}`.trim() };
    delete env.NODE_TEST_CONTEXT; // else the child runner reports to this one and exits 0
    const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...files.map((f) => path.join(LIB, f))], { encoding: 'utf8', env, timeout: 120000 });
    const failed = (r.stdout.match(/^\s*not ok .*$/gm) || []).join('\n');
    assert.equal(r.status, 0, `at ${new Date(now).toISOString().slice(0, 10)}:\n${failed || r.stderr}`);
    assert.match(r.stdout, /^# pass [1-9]\d/m, 'the child actually ran the tests');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
