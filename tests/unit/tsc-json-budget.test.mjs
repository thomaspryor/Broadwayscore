// LIVE-DATA-LANE: reads the size of data/*.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
/**
 * BRO-10018: tsc infers a type from every row of a JSON file src/ imports, so
 * data/reviews.json growing to 53 MB ran the TypeScript Check out of memory.
 * A big import needs a hand-written data/<name>.d.json.ts, which tsc reads
 * instead of the JSON.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MAX_UNTYPED_MB = 10;
const JSON_REF = /(?:from\s+|require\()['"][^'"]*\/data\/([\w-]+)\.json['"]/g;

function importedDataFiles() {
  const names = new Set();
  for (const dir of ['src', 'tests']) {
    for (const f of fs.readdirSync(path.join(ROOT, dir), { recursive: true, withFileTypes: true })) {
      if (!f.isFile() || !/\.tsx?$/.test(f.name)) continue;
      for (const m of fs.readFileSync(path.join(f.parentPath, f.name), 'utf8').matchAll(JSON_REF)) names.add(m[1]);
    }
  }
  return [...names];
}

test('the scan sees the imports that caused BRO-10018', () => {
  const names = importedDataFiles();
  for (const n of ['reviews', 'shows', 'grosses-history', 'cast-manifest']) assert.ok(names.includes(n), n);
});

test(`every imported data file over ${MAX_UNTYPED_MB} MB has a hand-written type`, () => {
  const untyped = importedDataFiles().filter((n) => {
    const json = path.join(ROOT, 'data', `${n}.json`);
    return fs.existsSync(json) && fs.statSync(json).size > MAX_UNTYPED_MB * 1e6
      && !fs.existsSync(path.join(ROOT, 'data', `${n}.d.json.ts`));
  });
  assert.deepEqual(untyped, [], `add data/<name>.d.json.ts (copy data/reviews.d.json.ts) for: ${untyped.join(', ')}`);
});

test('every key a hand-written type declares exists in its JSON', () => {
  const dataDir = path.join(ROOT, 'data');
  for (const f of fs.readdirSync(dataDir).filter((n) => n.endsWith('.d.json.ts'))) {
    const json = path.join(dataDir, f.replace('.d.json.ts', '.json'));
    if (!fs.existsSync(json)) continue;
    const keys = [...fs.readFileSync(path.join(dataDir, f), 'utf8').matchAll(/[{;] (\w+): /g)].map((m) => m[1]).filter((k) => k !== 'lastUpdated');
    assert.ok(keys.length, `${f} declares keys`);
    const data = JSON.parse(fs.readFileSync(json, 'utf8'));
    for (const k of keys) assert.ok(k in data, `${f} declares "${k}", which data/${path.basename(json)} does not have`);
  }
});
