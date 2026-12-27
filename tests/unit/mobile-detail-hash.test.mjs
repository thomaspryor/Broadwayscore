// BRO-9111: the per-show skip gate of generate-mobile-show-details.js must see
// every input a show's file depends on. Requires the real scripts/lib/mobile-detail-hash.js.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const { GLOBAL_INPUT_FILES, computeGlobalHash, computePerShowHash } = require('../../scripts/lib/mobile-detail-hash.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// data/*.json imported by a hashed TS module but deliberately not global.
const NOT_GLOBAL = {
  'data/cast-changes.json': 'hashed per show (castChangesByShow slice)',
  'data/actor-images.json': 'person photos, not in the detail feed; people sections are hashed as output',
};

test('every data file a hashed TS module imports is a global input (or hashed per show)', () => {
  for (const rel of GLOBAL_INPUT_FILES.filter(f => f.endsWith('.ts'))) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const m of src.matchAll(/from\s+'(?:\.\.\/)+(data\/[^']+\.json)'/g)) {
      assert.ok(GLOBAL_INPUT_FILES.includes(m[1]) || NOT_GLOBAL[m[1]], `${rel} imports ${m[1]}, which is not in GLOBAL_INPUT_FILES`);
    }
  }
  assert.ok(GLOBAL_INPUT_FILES.includes('data/slug-redirects-compact.json'));
});

test('a .ts file in scripts/lib changes the global hash', () => {
  const dir = makeTmpDir(after, 'mdh-');
  const lib = path.join(dir, 'lib');
  fs.mkdirSync(lib);
  const script = path.join(dir, 'gen.js');
  fs.writeFileSync(script, '// gen');
  fs.writeFileSync(path.join(lib, 'helper.ts'), 'export const a = 1;');
  const o = { root: dir, schemaVersion: 6, scriptFile: script, libDir: lib, inputFiles: [] };
  const before = computeGlobalHash(o);
  fs.writeFileSync(path.join(lib, 'helper.ts'), 'export const a = 2;');
  assert.notEqual(computeGlobalHash(o), before);
});

const emptyCtx = () => ({
  reviewsByShow: {}, audienceBuzz: {}, showScoreUrls: {}, tonyByShow: {}, awardsShows: {}, criticConsensus: {},
  showSchedules: {}, grossesData: {}, lotteryRush: {}, theaterMeta: {}, videoReviewsByShow: {},
  coverageVerdictByShow: {}, castChangesByShow: {},
});
const show = { id: 'no-such-show-xyz', slug: 'no-such-show-xyz', venue: 'X' };

test('people sections (date-dependent About credits, resolved slugs) reach the per-show hash', () => {
  const ctx = emptyCtx();
  let abc = ['Directed by A. Starring B.'];
  ctx.peopleExtrasFor = () => ({ sections: {}, ctp: [{ n: 'C', r: 'Director', p: 'c-2' }], abc });
  const h1 = computePerShowHash(show, 'g', ctx, { root: ROOT });
  abc = ['Directed by A.']; // a year after opening the opening cast is no longer "starring"
  assert.notEqual(computePerShowHash(show, 'g', ctx, { root: ROOT }), h1);
  const h2 = computePerShowHash(show, 'g', ctx, { root: ROOT });
  ctx.peopleExtrasFor = () => ({ sections: {}, ctp: [{ n: 'C', r: 'Director' }], abc });
  assert.notEqual(computePerShowHash(show, 'g', ctx, { root: ROOT }), h2, 'a slug change alone moves the hash');
});

test('generate-mobile-show-details.js passes peopleExtrasFor into the hash context', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts/generate-mobile-show-details.js'), 'utf8');
  const ctx = /const HASH_CTX = \{([\s\S]*?)\};/.exec(src);
  assert.ok(ctx && /\bpeopleExtrasFor\b/.test(ctx[1]), 'HASH_CTX must include peopleExtrasFor');
});
