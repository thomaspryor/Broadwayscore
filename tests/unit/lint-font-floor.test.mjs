// BRO-6567: advisory web font-floor lint. Requires the real function (CLAUDE.md §15).
import { test } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { findViolations, run, cleanFileRegressions, CLEAN_FILES } = require('../../scripts/lib/font-floor.js');
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('flags 9/10/11px, not 12px or text-xs', () => {
  const src = '<a className="text-[9px]"/>\n<b className="text-[10px] text-[11px]"/>\n<c className="text-[12px] text-xs text-[14px]"/>';
  const v = findViolations(src);
  assert.deepStrictEqual(v.map(x => [x.line, x.px]), [[1, 9], [2, 10], [2, 11]]);
});

test('font-floor-ok on the same or previous line exempts', () => {
  const src = '{/* font-floor-ok: decorative tick */}\n<a className="text-[9px]"/>\n<b className="text-[10px]"/> // font-floor-ok: logo';
  assert.deepStrictEqual(findViolations(src), []);
});

test('run() counts sub-floor uses on the real tree without throwing', () => {
  const res = run(REPO);
  assert.ok(Number.isInteger(res.total) && res.total >= 0);
});

test('files already raised to the floor stay there (BRO-7049 ratchet)', () => {
  assert.ok(CLEAN_FILES.length > 0);
  assert.deepStrictEqual(cleanFileRegressions(REPO), []);
});

test('--json output is complete when piped (no process.exit truncation past 64KB)', async () => {
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, [path.join(REPO, 'scripts/lint-font-floor.js'), '--json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.strictEqual(r.status, 0);
  const j = JSON.parse(r.stdout);
  assert.ok(Number.isInteger(j.total) && Array.isArray(j.cleanFileRegressions));
});

test('cleanFileRegressions catches a reintroduced sub-floor use', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-'));
  const rel = CLEAN_FILES[0];
  fs.mkdirSync(path.join(tmp, path.dirname(rel)), { recursive: true });
  try {
    fs.writeFileSync(path.join(tmp, rel), '<a className="text-xs"/>\n<b className="text-[10px]"/>');
    const got = cleanFileRegressions(tmp).filter(r => r.file === rel);
    assert.deepStrictEqual(got.map(r => [r.file, r.line, r.px]), [[rel, 2, 10]]);
    // the other CLEAN_FILES are absent from tmp, so each is reported missing
    assert.strictEqual(cleanFileRegressions(tmp).filter(r => /missing/.test(r.text)).length, CLEAN_FILES.length - 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
