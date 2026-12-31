// BRO-10287: content cut at the screen edge by an overflow-hidden parent is a
// finding even though the page itself never gets wider. Real Chromium.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { probeEdgeClips } from './edge-clip-probe.mjs';

let browser = null;
try { browser = await (await import('./visual-capture.mjs')).launchChromium(); } catch { /* no Chromium here */ }
after(() => browser?.close());
const opts = { skip: browser ? false : 'Chromium not available' };

async function scan(body) {
  const page = await browser.newPage({ viewport: { width: 360, height: 800 } });
  await page.setContent(`<!doctype html><style>body{margin:0}main{overflow-x:hidden}</style><main>${body}</main>`);
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  const found = await probeEdgeClips(page, { path: '/x', viewport: 360 });
  await page.close();
  return { found, scrollWidth };
}
const WIDE = (inner) => `<div style="display:grid;grid-template-columns:200px 200px">${inner}</div>`;

test('a second column past the edge is found while the page width looks fine', opts, async () => {
  const { found, scrollWidth } = await scan(WIDE('<p>One</p><div><button style="width:200px">Get Tickets</button><h2 style="white-space:nowrap">A very long show title here</h2></div>'));
  assert.equal(scrollWidth, 360);
  assert.deepEqual(found.map((f) => f.textPreview), ['Get Tickets', 'A very long show title here']);
  assert.equal(found[0].cutPx, 40);
  assert.equal(found[0].edge, 'right');
  assert.equal(found[0].clippedBy, 'main');
});

test('content that fits, scrollers, ellipsis, drawers and decoration are not findings', opts, async () => {
  const wide = '<p style="width:500px;white-space:nowrap">A long line of words that runs well past the edge of the phone screen</p>';
  for (const body of [
    '<p>Short</p><button>Buy</button>',
    `<div style="overflow-x:auto">${wide}</div>`,
    `<div style="width:300px;overflow:hidden;text-overflow:ellipsis">${wide}</div>`,
    `<div style="position:fixed;left:300px;top:0">${wide}</div>`,
    `<div style="transform:translateX(200px)">${wide}</div>`,
    `<div aria-hidden="true">${wide}</div>`,
  ]) assert.deepEqual((await scan(body)).found, [], body);
});

test('visual-qa runs the probe and a finding fails the run', () => {
  const src = readFileSync(new URL('../visual-qa.mjs', import.meta.url), 'utf8');
  assert.match(src, /edgeClipReport\.push\(\.\.\.await probeEdgeClips\(page, \{ path, viewport: width \}\)\)/);
  assert.match(src, /: edgeClipReport\.length > 0\s*\? false/);
});
