// BRO-8935: the 17 cards Claude took back from the owner (decided or cleared on
// 2026-12-07) must not appear in the live Call Sheet rows. Reads the board; skips
// when Linear cannot be read (call-sheet-rows.js exits 3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TAKEN_BACK = [2255, 6250, 6380, 7049, 7236, 7866, 8372, 8923,
  2885, 3235, 3495, 5108, 8741, 7244, 7328, 7690, 8324].map((n) => `BRO-${n}`);

test('none of the 17 taken-back cards is a live owner question', (t) => {
  const r = spawnSync('node', ['scripts/call-sheet-rows.js', '--json'], { cwd: root, encoding: 'utf8', timeout: 120000 });
  if (r.status === 3) return t.skip('Linear not readable from here');
  assert.equal(r.status, 0, r.stderr);
  const rows = JSON.parse(r.stdout.slice(r.stdout.indexOf('[')));
  const ids = rows.map((x) => String(x.identifier || x.id).toUpperCase().replace(/^C-/, ''));
  const still = TAKEN_BACK.filter((id) => ids.includes(id));
  assert.deepEqual(still, [], `still listed as owner questions: ${still.join(', ')}`);
});
