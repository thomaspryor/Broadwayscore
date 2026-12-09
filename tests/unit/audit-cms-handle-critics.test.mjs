/**
 * BRO-5317 class guard: the corpus scan finds CMS account handles stored as
 * critic names, on live and _pending rows, and leaves real critics alone.
 */
import { test, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { scan } = require('../../scripts/lib/audit-cms-handle-critics.js');

const made = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

function fixture(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-handle-'));
  made.push(dir);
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
    'show-d/deep/er/x.json': { criticName: 'Pat - Admin' },
    'show-d/odd.json': { criticName: 'Admiral Ackbar' },
  });
  const { rows, total, errors } = scan(dir);
  assert.deepStrictEqual(errors, []);
  assert.strictEqual(total, 7);
  assert.deepStrictEqual(rows.map(r => r.criticName).sort(), ['OperaWireAdmin2', 'Pat - Admin', 'Ri-admin', 'Sam - Admin', 'Vivantadmin']);
  assert.deepStrictEqual(rows.filter(r => r.live).map(r => r.criticName).sort(), ['Ri-admin', 'Sam - Admin', 'Vivantadmin']);
  assert.deepStrictEqual(rows.filter(r => r.pending).map(r => r.criticName), ['OperaWireAdmin2']);
  assert.deepStrictEqual(rows.find(r => r.criticName === 'Ri-admin').excluded, ['wrongProduction']);
});

test('an unreadable (corrupt) file is reported, not silently skipped', () => {
  const dir = fixture({});
  fs.mkdirSync(path.join(dir, 'show-a'));
  fs.writeFileSync(path.join(dir, 'show-a', 'bad.json'), '{ truncated');
  assert.strictEqual(scan(dir).errors.length, 1);
});
