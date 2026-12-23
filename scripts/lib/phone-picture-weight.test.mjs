import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { readReport, judge, toMarkdown, PAGES } = createRequire(import.meta.url)('./phone-picture-weight.js');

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
