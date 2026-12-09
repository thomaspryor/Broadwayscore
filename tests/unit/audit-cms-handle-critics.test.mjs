/**
 * BRO-5317 class guard: the corpus scan finds CMS account handles stored as
 * critic names, on live and _pending rows, and leaves real critics alone.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { scan } = require('../../scripts/audit-cms-handle-critics.js');

function fixture(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-handle-'));
  for (const [file, body] of Object.entries(rows)) {
    const p = path.join(dir, file);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(body));
  }
  return dir;
}

test('flags admin handles on live and _pending rows, not real critics', () => {
  const dir = fixture({
    'show-a/atd--sam-admin.json': { criticName: 'Sam - Admin', outlet: 'ATD', fullText: 'x' },
    'show-a/pi--ri-admin.json': { criticName: 'Ri-admin', wrongProduction: true },
    'show-b/burgh--v.json': { criticName: 'Vivantadmin' },
    '_pending/show-c/x--op.json': { criticName: 'OperaWireAdmin2' },
    'show-d/nyt--real.json': { criticName: 'Jesse Green' },
    'show-d/odd.json': { criticName: 'Admiral Ackbar' },
  });
  const { rows, total } = scan(dir);
  assert.strictEqual(total, 6);
  assert.deepStrictEqual(rows.map(r => r.criticName).sort(), ['OperaWireAdmin2', 'Ri-admin', 'Sam - Admin', 'Vivantadmin']);
  assert.deepStrictEqual(rows.find(r => r.criticName === 'Ri-admin').excluded, ['wrongProduction']);
});
