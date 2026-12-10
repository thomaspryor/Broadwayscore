// open-menu-probe: proves the probe flags a menu painted under the next card
// (BRO-9113: show page "Add to list" behind the Critic Scorecard) and passes
// the same menu once its card is lifted. Real Chromium on a static fixture
// that copies globals.css's `.card { contain: layout style }` trap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { probeOpenMenus, isCoveredFinding, COVERED_POINT_THRESHOLD } from './open-menu-probe.mjs';

// Same launcher visual-qa uses (falls back to the preinstalled Chromium).
let launchChromium = null;
try { ({ launchChromium } = await import('./visual-capture.mjs')); } catch { /* no playwright: browser cases skip */ }

const fixture = (lift) => `<!doctype html><html><head><style>
  body { margin: 0; background: #111; }
  .card { contain: layout style; background: #222; margin: 20px; padding: 20px; border-radius: 12px; }
  ${lift ? '.card:has([data-popover]) { position: relative; z-index: 30; }' : ''}
  .wrap { position: relative; display: inline-block; }
  .menu { position: absolute; top: 100%; left: 0; width: 220px; height: 180px; background: #335; z-index: 50; }
</style></head><body>
  <div class="card" style="height:80px"><div class="wrap">
    <button id="b" aria-haspopup="true" aria-expanded="false" aria-label="Add to list"
      onclick="const o=this.getAttribute('aria-expanded')==='true';this.setAttribute('aria-expanded',String(!o));
        if(o){document.getElementById('m')?.remove()}else{const m=document.createElement('div');m.id='m';m.className='menu';m.setAttribute('data-popover','');m.textContent='Add to list menu';this.parentNode.appendChild(m)}">Add to list</button>
  </div></div>
  <div class="card" style="height:400px">Critic Scorecard</div>
</body></html>`;

test('isCoveredFinding: needs enough sampled and covered points', () => {
  assert.equal(isCoveredFinding({ sampled: 16, covered: COVERED_POINT_THRESHOLD }), true);
  assert.equal(isCoveredFinding({ sampled: 16, covered: COVERED_POINT_THRESHOLD - 1 }), false);
  assert.equal(isCoveredFinding({ sampled: 2, covered: 2 }), false); // mostly off screen: not judged
});

for (const [lift, expected] of [[false, 1], [true, 0]]) {
  test(`probe on contained cards, lift=${lift}: ${expected} covered menu(s)`, { skip: !launchChromium && 'playwright not installed' }, async (t) => {
    let browser;
    try { browser = await launchChromium(); } catch (err) { t.skip(`chromium unavailable: ${err.message.split('\n')[0]}`); return; }
    try {
      const page = await browser.newPage({ viewport: { width: 800, height: 900 } });
      await page.setContent(fixture(lift));
      const findings = await probeOpenMenus(page, { path: 'about:blank', viewport: 800 });
      assert.equal(findings.length, expected, JSON.stringify(findings));
      if (expected) assert.equal(findings[0].button, 'Add to list');
    } finally { await browser.close(); }
  });
}
