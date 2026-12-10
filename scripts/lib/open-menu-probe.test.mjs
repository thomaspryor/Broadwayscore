// open-menu-probe: proves the probe flags a menu painted under the next card
// (BRO-9113: show page "Add to list" behind the Critic Scorecard) and passes
// the same menu once its card is lifted. Real Chromium on static fixtures
// that copy globals.css's `.card { contain: layout style }` trap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { probeOpenMenus, isCoveredFinding, samePath, COVERED_POINT_THRESHOLD } from './open-menu-probe.mjs';

// Same launcher visual-qa uses (falls back to the preinstalled Chromium).
let launchChromium = null;
try { ({ launchChromium } = await import('./visual-capture.mjs')); } catch { /* handled per test */ }

const STYLE = (lift) => `
  body { margin: 0; background: #111; }
  .card { contain: layout style; background: #222; margin: 20px; padding: 20px; border-radius: 12px; }
  ${lift ? '.card:has([data-popover]) { position: relative; z-index: 30; }' : ''}
  .wrap { position: relative; display: inline-block; }
  .menu { position: absolute; top: 100%; left: 0; width: 220px; height: 180px; background: #335; z-index: 50; }`;
const page = (lift, body) => `<!doctype html><html><head><style>${STYLE(lift)}</style></head><body>${body}
  <div class="card" style="height:400px">Critic Scorecard</div></body></html>`;

// Menu mounts on click (the real Add to list pattern).
const mounting = (lift) => page(lift, `<div class="card" style="height:80px"><div class="wrap">
  <button aria-haspopup="true" aria-expanded="false" aria-label="Add to list"
    onclick="const o=this.getAttribute('aria-expanded')==='true';this.setAttribute('aria-expanded',String(!o));
      if(o){document.getElementById('m')?.remove()}else{const m=document.createElement('div');m.id='m';m.className='menu';m.setAttribute('data-popover','');m.textContent='menu';this.parentNode.appendChild(m)}">Add to list</button>
</div></div>`);

// Menu always mounted, only its visibility toggles: must still be judged.
const toggling = page(false, `<div class="card" style="height:80px"><div class="wrap">
  <button aria-haspopup="listbox" aria-expanded="false" aria-label="Sort"
    onclick="const o=this.getAttribute('aria-expanded')==='true';this.setAttribute('aria-expanded',String(!o));document.getElementById('lb').style.display=o?'none':'block'">Sort</button>
  <div id="lb" role="listbox" class="menu" style="display:none">options</div>
</div></div>`);

// Click mounts an invisible popover (opacity 0): not painted, so not judged.
const invisible = page(false, `<div class="card" style="height:80px"><div class="wrap">
  <button aria-expanded="false" aria-label="Info"
    onclick="this.setAttribute('aria-expanded','true');const m=document.createElement('div');m.className='menu';m.setAttribute('data-popover','');m.style.opacity='0';this.parentNode.appendChild(m)">Info</button>
</div></div>`);

test('isCoveredFinding: needs enough sampled and covered points', () => {
  assert.equal(isCoveredFinding({ sampled: 16, covered: COVERED_POINT_THRESHOLD }), true);
  assert.equal(isCoveredFinding({ sampled: 16, covered: COVERED_POINT_THRESHOLD - 1 }), false);
  assert.equal(isCoveredFinding({ sampled: 2, covered: 2 }), false); // mostly off screen: not judged
});

test('samePath: "/" is not a prefix match for every page', () => {
  assert.equal(samePath('http://localhost:3000/', '/'), true);
  assert.equal(samePath('http://localhost:3000/show/six', '/'), false);
  assert.equal(samePath('http://localhost:3000/show/six?x=1#a', '/show/six'), true);
  assert.equal(samePath('http://localhost:3000/show/six', '/show/six-the-musical'), false);
});

// Skips where no browser is installed (the scripts/lib unit shard has none, as in
// email-templates-mobile.test.mjs); the probe itself runs in every visual-qa and nightly ux-walkthrough run.
const mustRun = false;
for (const [name, html, expected] of [
  ['mount-on-click menu under next card', mounting(false), 1],
  ['mount-on-click menu, card lifted', mounting(true), 0],
  ['always-mounted listbox toggled visible, under next card', toggling, 1],
  ['invisible popover is not judged', invisible, 0],
]) {
  test(`probe: ${name} -> ${expected} finding(s)`, async (t) => {
    if (!launchChromium) { if (mustRun) assert.fail('playwright not installed'); t.skip('playwright not installed'); return; }
    let browser;
    try { browser = await launchChromium(); } catch (err) {
      if (mustRun) throw err;
      t.skip(`chromium unavailable: ${err.message.split('\n')[0]}`); return;
    }
    try {
      const p = await browser.newPage({ viewport: { width: 800, height: 900 } });
      await p.setContent(html);
      const findings = await probeOpenMenus(p, { path: 'about:blank', viewport: 800 });
      assert.equal(findings.length, expected, JSON.stringify(findings));
    } finally { await browser.close(); }
  });
}
