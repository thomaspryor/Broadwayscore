// The opening-night email's score badge must be square (owner 2026-11-17, The
// Fantasticks email rendered 72x77). Since BRO-9344 the badge is the shared
// email badge: a 72x72 PNG (email-components scoreBadge) in a cell with
// font-size/line-height 0, so no text line box can stretch the cell. The
// static rule checks that shape; a browser measurement runs when Chromium is
// available (cloud containers and the Mac).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const t = require('../../scripts/lib/email-templates.js');

const SHOW = { showTitle: 'Test Show', showUrl: 'https://broadwayscorecard.com/show/test-show', score: 79, reviewCount: 22, rave: 5, positive: 16, mixed: 1, negative: 0 };
const broadcast = (market) => t.buildBroadcastOpeningNightHtml([SHOW], 'a@b.com', market);
const follower = (market) => t.buildOpeningNightHtml(SHOW.showTitle, SHOW, [], SHOW.showUrl, 'test-show', 'a@b.com', null, market);
const TEMPLATES = { broadcast, follower };

function badgeCells(html) {
  const out = [];
  const re = /<td width="72" height="72"[^>]*>([\s\S]*?)<\/td>/g;
  let m;
  while ((m = re.exec(html))) out.push(m[0]);
  return out;
}

for (const [name, build] of Object.entries(TEMPLATES)) for (const market of ['broadway', 'west-end']) {
  test(`badge cell is one 72x72 badge image with no text line box (${name}, ${market})`, () => {
    const cells = badgeCells(build(market));
    assert.ok(cells.length >= 1, 'no score badge found');
    for (const cell of cells) {
      assert.match(cell, /font-size:0;line-height:0/, `cell can grow: ${cell.slice(0, 120)}`);
      assert.match(cell, /<img src="https:\/\/broadwayscorecard\.com\/api\/newsletter-badge\?[^"]*size=72[^"]*" width="72" height="72"/);
      assert.doesNotMatch(cell.replace(/<[^>]+>/g, ''), /\S/, 'no loose text in the badge cell');
    }
  });
}

const CHROMIUM = '/opt/pw-browsers/chromium';
test('badge renders exactly 72x72 in a browser', { skip: !existsSync(CHROMIUM) && !process.env.EMAIL_BADGE_BROWSER }, async () => {
  const { chromium } = require('playwright');
  const browser = await chromium.launch(existsSync(CHROMIUM) ? { executablePath: CHROMIUM } : {});
  try {
    for (const [name, build] of Object.entries(TEMPLATES)) for (const width of [390, 700]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await page.setContent(build('broadway'));
      const size = await page.evaluate(() => {
        const r = document.querySelector('td[width="72"]').getBoundingClientRect();
        return [Math.round(r.width), Math.round(r.height)];
      });
      assert.deepEqual(size, [72, 72], `${name} badge at ${width}px viewport`);
    }
  } finally { await browser.close(); }
});
