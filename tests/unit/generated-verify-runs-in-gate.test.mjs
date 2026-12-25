/**
 * BRO-9661: a card filed by code carries a VERIFY the code wrote. The Done gate runs it with no
 * credentials in a read-only sandbox (no network, no gh). Four generators wrote a check that needs the
 * network, so their cards could never close: one was reported done three times, reclaimed and dispatched again.
 *
 * Every `VERIFY: node scripts/...` a script writes is found here, and each one the gate sandboxes is RUN under
 * that sandbox. Any verdict is fine (pass, fail, cannot tell); being refused is not.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const { explainUnsafeCheckCommand } = require('../../scripts/lib/check-paths.js');
const { wrapIfSandboxed, sandboxDenied } = require('../../scripts/lib/readonly-check-sandbox.js');
const { checksEnv } = require('../../scripts/lib/autonomous-checks.js');

// A VERIFY written in a string, up to the end of the literal. Comment lines are prose.
const VERIFY_RE = /VERIFY: (node scripts\/[\w./-]+\.js(?:\$\{[^\n]*?\}(?=[`\s])|\$\{[^}\n]*\}|[^`'"\n$])*)/g;

/** Pure: the commands a source file writes, each ${...} replaced with a plain value. */
function generatedCommands(source) {
  const out = [];
  for (const line of source.split('\n')) {
    if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) continue;
    for (const m of line.matchAll(VERIFY_RE)) {
      out.push(m[1].replace(/\.js\$\{.*$/, '.js').replace(/\$\{.*?\}/g, '1').replace(/=$/, '=1').trim());
    }
  }
  return out;
}

const files = execFileSync('git', ['ls-files', '--', 'scripts/*.js'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 32 << 20 })
  .split('\n').filter((f) => f && !/\.test\.js$/.test(f) && fs.existsSync(path.join(ROOT, f)));
const found = new Map();
for (const f of files) {
  const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
  if (!src.includes('VERIFY: node scripts/')) continue;
  for (const cmd of generatedCommands(src)) if (!found.has(cmd)) found.set(cmd, f);
}
const sandboxed = [...found].filter(([cmd]) => explainUnsafeCheckCommand(cmd).sandbox);

test('the scan sees the generators it exists for', () => {
  const cmds = [...found.keys()];
  for (const want of ['check-mac-disk-free.js --app-tests', 'check-app-parity-resolved.js --key=1', 'verify-data-backfill.js --show=1']) {
    assert.ok(cmds.some((c) => c.endsWith(want)), `${want} not found in: ${cmds.join(' | ')}`);
  }
  assert.deepEqual(generatedCommands("  // `VERIFY: node scripts/a.js`"), []);
  assert.deepEqual(generatedCommands('  `VERIFY: node scripts/a.js${x ? \'\' : ` --m=${y}`}`,'), ['node scripts/a.js']);
});

for (const [cmd, file] of sandboxed) {
  test(`${file}: \`${cmd}\` is not refused by the Done gate's sandbox`, (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gen-verify-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const w = wrapIfSandboxed(cmd, cmd.split(' '));
    assert.ok(w.argv, w.error);
    const r = spawnSync(process.execPath, w.argv.slice(1), { cwd: ROOT, encoding: 'utf8', env: checksEnv({ home }), timeout: 60000 });
    assert.ok(!sandboxDenied(`${r.stderr}${r.stdout}`, r.status),
      `a card with this VERIFY can never close: the check needs the network or a program the gate refuses. Read local evidence instead.\n${`${r.stderr}${r.stdout}`.slice(0, 600)}`);
  });
}
