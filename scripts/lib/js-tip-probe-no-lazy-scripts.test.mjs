// BRO-10261: local commit probes must not fetch missing objects.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
for (const [file, pattern, expected] of [
  ['scripts/autonomous-merge.js', /gitOrNull\(\['cat-file', '-e', baseSha\].*/g, 2],
  ['scripts/audit-orphan-inprogress.js', /execFileSync\('git', \['cat-file', '-t', hash\].*/g, 1],
]) {
  test(`${file} disables lazy fetching on each local commit probe`, () => {
    const probes = fs.readFileSync(path.join(root, file), 'utf8').match(pattern) || [];
    assert.equal(probes.length, expected);
    for (const probe of probes) assert.match(probe, /GIT_NO_LAZY_FETCH: '1'/);
  });
}
