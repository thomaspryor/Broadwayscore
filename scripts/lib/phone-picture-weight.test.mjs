import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const { readReport, judge, toMarkdown, PAGES } = createRequire(import.meta.url)('./phone-picture-weight.js');

const script = fileURLToPath(new URL('./phone-picture-weight.js', import.meta.url));

const report = (sizesKB, statusCode = 200) => ({
  audits: {
    'network-requests': { details: { items: [
      { resourceType: 'Document', statusCode, transferSize: 60000, url: 'https://x.com/' },
      { resourceType: 'Script', statusCode: 200, transferSize: 900 * 1024, url: 'https://x.com/a.js' },
      ...sizesKB.map((kb, i) => ({ resourceType: 'Image', statusCode: 200, transferSize: kb * 1024, url: `https://x.com/p${i}.webp?v=1` })),
    ] } },
    metrics: { details: { items: [{ observedLoad: 7600.4 }] } },
  },
});

test('adds up pictures only and names the heaviest without host or query', () => {
  const r = readReport(report([40, 120, 80]));
  assert.equal(r.pictureKB, 240);
  assert.equal(r.finishedMs, 7600);
  assert.equal(r.heaviest[0], '/p1.webp (120 KB)');
});

test('an error page, a crash or a page without pictures is no reading', () => {
  for (const bad of [null, {}, { runtimeError: { code: 'NO_FCP' }, ...report([1]) }, report([500], 500), report([])]) {
    assert.equal(readReport(bad), null);
  }
});

test('a redirect is followed, and a page of broken pictures is no reading', () => {
  const moved = report([200]);
  moved.audits['network-requests'].details.items.unshift({ resourceType: 'Document', statusCode: 308, transferSize: 300, url: 'https://x.com/old' });
  assert.equal(readReport(moved).pictureKB, 200);
  const broken = report([1, 1, 1]);
  broken.audits['network-requests'].details.items.slice(-2).forEach((i) => { i.statusCode = 404; });
  assert.equal(readReport(broken), null);
});

test('the command exits 0, 10 or 1 from what Lighthouse reports', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fake-lighthouse-'));
  try {
    const cli = (json) => {
      writeFileSync(join(dir, 'fixture.json'), JSON.stringify(json));
      writeFileSync(join(dir, 'lighthouse'), `#!/bin/sh\nfor a in "$@"; do case "$a" in --output-path=*) cp "${dir}/fixture.json" "\${a#--output-path=}";; esac; done\n`, { mode: 0o755 });
      return spawnSync(process.execPath, [script], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } }).status;
    };
    assert.equal(cli(report([600])), 0);
    assert.equal(cli(report([1353])), 10);
    assert.equal(cli(report([10], 500)), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readings from the live site: Dec 16 is over, Dec 23 is not', () => {
  const at = (kb) => readReport(report([kb]));
  for (const kb of [1353, 1617, 1209]) assert.equal(judge({ '/': at(kb) }).over, true, `${kb}`);
  const now = judge({ '/': at(677), '/off-broadway': at(661), '/west-end': at(558) });
  assert.deepEqual([now.over, now.unmeasured], [false, false]);
});

test('a page that could not be measured is never a pass', () => {
  const v = judge({ '/': null });
  assert.equal(v.unmeasured, true);
  assert.match(toMarkdown(v), /not measured/);
  assert.equal(judge({}).unmeasured, true);
});

test('the pages the normal Lighthouse run skips stay covered', () => {
  assert.ok(PAGES.includes('/off-broadway') && PAGES.includes('/west-end'));
});
