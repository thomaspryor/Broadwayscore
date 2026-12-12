// BRO-9256 class guard: no script may reject a Show Score /off-off-broadway-shows/ landing
// without checking whether the show is Off-Broadway (Show Score files real OB runs there).
// Broadway-only legacy scripts opt out with `oob-reject-ok: <reason>` within 3 lines.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const GATE = /category !== 'off-broadway'|isOffBroadway|allowOffBroadway|showScoreLandingBlockReason|oob-reject-ok/;

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'archive') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(js|ts|mjs)$/.test(e.name) && !/\.test\.|test-/.test(e.name)) out.push(p);
  }
  return out;
}

test('every off-off-broadway-shows reject is gated on the show being Off-Broadway', () => {
  const offenders = [];
  for (const f of walk(path.join(ROOT, 'scripts'))) {
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (!/off-off-broadway-shows/.test(line) || !/\.(includes|test|match|startsWith)\(/.test(line)) return;
      if (/^\s*(\/\/|\*)/.test(line)) return;
      const window = lines.slice(Math.max(0, i - 3), i + 1).join('\n');
      if (!GATE.test(window)) offenders.push(`${path.relative(ROOT, f)}:${i + 1}`);
    });
  }
  assert.deepEqual(offenders, [], 'ungated off-off-broadway reject: gate it on isOffBroadway or mark oob-reject-ok');
});
