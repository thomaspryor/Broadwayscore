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

// Realistic values where the allowed shape constrains the argument; anything else becomes 1.
const SAMPLE = { provider: 'scrapingbee', city: 'chicago', night: '2026-12-01', check: 'hamilton-2015', key: '0123456789abcdef0123456789abcdef' };

/** Pure: the commands a source file writes, each ${...} replaced with a sample value. */
function generatedCommands(source) {
  const out = [];
  for (const line of source.split('\n')) {
    if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) continue;
    for (const m of line.matchAll(VERIFY_RE)) {
      out.push(m[1].replace(/\.js\$\{.*$/, '.js')
        .replace(/--([\w-]+)=\$\{.*?\}/g, (_, flag) => `--${flag}=${SAMPLE[flag] || 1}`)
        .replace(/\$\{.*?\}/g, '1').replace(/=$/, (_, i, c) => `=${SAMPLE[(/--([\w-]+)=$/.exec(c) || [])[1]] || 1}`).trim());
    }
  }
  return out;
}

const files = execFileSync('git', ['ls-files', '--', 'scripts/*.js', 'scripts/*.mjs'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 32 << 20 })
  .split('\n').filter((f) => f && !/\.test\.m?js$/.test(f) && fs.existsSync(path.join(ROOT, f)));
const found = new Map();
for (const f of files) {
  const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
  if (!src.includes('VERIFY: node scripts/')) continue;
  for (const cmd of generatedCommands(src)) if (!found.has(cmd)) found.set(cmd, f);
}
// Checks the gate refuses by shape. Each entry is a card waiting for a real checker; remove it with the fix.
const KNOWN_UNRUNNABLE = new Map([
  ['scripts/lib/landed-change-proof.mjs', 'BRO-9897'],
  ['scripts/lib/session-retro.js', 'BRO-9897'],
]);
const refusedShape = [...found].filter(([cmd]) => !explainUnsafeCheckCommand(cmd).ok);
const sandboxed = [...found].filter(([cmd]) => explainUnsafeCheckCommand(cmd).sandbox);

test('the scan sees the generators it exists for', () => {
  const cmds = [...found.keys()];
  for (const want of ['check-mac-disk-free.js --app-tests', `check-app-parity-resolved.js --key=${SAMPLE.key}`, 'verify-data-backfill.js --show=1']) {
    assert.ok(cmds.some((c) => c.endsWith(want)), `${want} not found in: ${cmds.join(' | ')}`);
  }
  assert.deepEqual(generatedCommands("  // `VERIFY: node scripts/a.js`"), []);
  assert.deepEqual(generatedCommands('  `VERIFY: node scripts/a.js${x ? \'\' : ` --m=${y}`}`,'), ['node scripts/a.js']);
});

test('every generated VERIFY is a command shape the Done gate will run', () => {
  assert.deepEqual([...new Set(refusedShape.map(([, file]) => file))].sort(), [...KNOWN_UNRUNNABLE.keys()].sort(),
    `refused: ${refusedShape.map(([cmd, file]) => `${file}: ${cmd}`).join(' | ')}`);
});

for (const [cmd, file] of sandboxed) {
  test(`${file}: \`${cmd}\` is not refused by the Done gate's sandbox`, (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gen-verify-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const w = wrapIfSandboxed(cmd, cmd.split(' '));
    assert.ok(w.argv && w.sandboxed, w.error || 'not sandboxed');
    const r = spawnSync(process.execPath, w.argv.slice(1), { cwd: ROOT, encoding: 'utf8', env: checksEnv({ home }), timeout: 60000 });
    assert.ok(!r.error && Number.isInteger(r.status), `no exit status: ${r.error || r.signal}`);
    assert.doesNotMatch(r.stderr, /MODULE_NOT_FOUND|SyntaxError/);
    assert.ok(!sandboxDenied(`${r.stderr}${r.stdout}`, r.status),
      `a card with this VERIFY can never close: the check needs the network or a program the gate refuses. Read local evidence instead.\n${`${r.stderr}${r.stdout}`.slice(0, 600)}`);
  });
}
