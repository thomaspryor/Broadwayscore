// BRO-10287: on a phone the second show of a Compare page ran past the card and
// was cut off, because a bare 1fr column grows to fit its ticket button. Renders
// the page's real header components; with Chromium, measures them at phone widths.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const unregister = require('tsx/cjs/api').register();
const React = require('react');
const previousReact = globalThis.React;
globalThis.React = React;
after(() => {
  unregister();
  if (previousReact === undefined) delete globalThis.React;
  else globalThis.React = previousReact;
});
const { renderToStaticMarkup } = require('react-dom/server');
const { JSDOM } = require('jsdom');
const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const page = read('src/app/compare/[shows]/page.tsx');
// Loaded lazily so a missing component fails the tests by name.
const parts = () => require('../../src/components/compare/CompareShowHeader.tsx');

const show = (title, extra = {}) => ({
  id: 'x', slug: 'x', title, status: 'open', type: 'musical', category: 'broadway', venue: 'Example Theatre',
  images: {}, criticScore: { score: 91, reviewCount: 49, tier1Count: 10, tier2Count: 10 },
  ticketLinks: [{ platform: 'TodayTix', url: 'https://www.todaytix.com/nyc/shows/1-example', priceFrom: 112 }],
  ...extra,
});
const header = (a, b) => {
  const { default: CompareShowHeader, COMPARE_GRID } = parts();
  return renderToStaticMarkup(React.createElement('div', { className: COMPARE_GRID, id: 'grid' },
    React.createElement('div'),
    React.createElement(CompareShowHeader, { show: a }), React.createElement(CompareShowHeader, { show: b })));
};

test('every block of the page sits on the one shared grid, whose show columns cannot grow', () => {
  const { COMPARE_GRID } = parts();
  assert.doesNotMatch(page, /grid-cols-\[/, 'a hand-written grid can drift from the header');
  assert.ok(page.match(/COMPARE_GRID/g).length >= 5, 'header, rows, footer buttons and critics');
  const templates = COMPARE_GRID.match(/grid-cols-\[[^\]]+\]/g);
  assert.equal(templates.length, 2);
  for (const t of templates) assert.match(t, /px_minmax\(0,1fr\)_minmax\(0,1fr\)\]$/);
  assert.equal(page.match(/<CompareShowHeader show=/g)?.length, 2);
  assert.equal(page.match(/<CompareTicketButton show=\{show[AB]\} variant="footer"/g)?.length, 2);
});

test('the button reads in order and its price is one unit, in the show\'s own currency', () => {
  const doc = new JSDOM(header(show('Hamilton'), show('SIX', { category: 'west-end' }))).window.document;
  const [a, b] = doc.querySelectorAll('a[target=_blank]');
  assert.equal(a.textContent, 'Get Tickets from $112');
  assert.equal(b.textContent, 'Get Tickets from £112');
  const price = [...a.querySelectorAll('span')].find((s) => s.textContent === 'from $112');
  assert.ok(price.classList.contains('whitespace-nowrap') && price.classList.contains('block'));
});

test('a closed show has no ticket button', () => {
  const doc = new JSDOM(header(show('Chess', { status: 'closed' }), show('Hamilton'))).window.document;
  assert.equal(doc.querySelectorAll('a[target=_blank]').length, 1);
});

test('dark partner text only ever sits on the gold fill', () => {
  const { ticketLinkClass } = require('../../src/lib/ticket-link-class');
  const pill = ticketLinkClass('bg-white/[0.06] text-gray-300 hover:text-white', true, 0);
  assert.match(pill, /\btext-gray-300\b/);
  assert.doesNotMatch(pill, /text-gray-900/);
  const button = ticketLinkClass('px-3 bg-surface-overlay text-gray-300 text-xs', true, 0);
  assert.match(button, /bg-accent-gold /);
  assert.match(button, /text-gray-900/);
  assert.equal(ticketLinkClass('text-gray-300', false, 0), 'text-gray-300');
  // Later partners: 70% gold on a card measured 4.0:1, under the 4.5:1 floor.
  const alpha = Number(ticketLinkClass('text-gray-300', true, 1).match(/text-accent-gold\/(\d+)/)[1]);
  assert.ok(alpha >= 80, `text-accent-gold/${alpha}`);
});

const hasChromium = existsSync('/opt/pw-browsers/chromium') || existsSync(require('playwright').chromium.executablePath());
test('measured at 360 and 390px: both columns stay in the card and the label takes at most two lines',
  { skip: hasChromium ? false : 'Chromium not available' }, async () => {
    const pairs = [
      [show('Hamilton'), show('Wicked')],
      [show('Harry Potter and the Cursed Child'), show('Stranger Things: The First Shadow')],
      [show('Schmigadoon!'), show('Supercalifragilisticexpialidocious')],
    ];
    const body = pairs.map(([a, b]) => header(a, b)).join('');
    const config = { ...require('../../tailwind.config').default, content: [{ raw: body, extension: 'html' }] };
    const { css } = await require('postcss')([require('tailwindcss')(config)])
      .process('@tailwind base;@tailwind utilities;', { from: fileURLToPath(import.meta.url) });
    const { launchChromium } = await import('../../scripts/lib/visual-capture.mjs');
    const browser = await launchChromium();
    try {
      for (const width of [360, 390]) {
        const p = await browser.newPage({ viewport: { width, height: 900 } });
        // Page gutter 16px + card border 1px + card padding 16px per side.
        await p.setContent(`<style>${css}</style><div id="card" style="margin:0 33px">${body}</div>`);
        const out = await p.evaluate(() => [...document.querySelectorAll('#grid')].map((grid) => {
          const card = grid.getBoundingClientRect();
          const cols = [...grid.children].slice(1).map((c) => c.getBoundingClientRect());
          const past = [...grid.children].slice(1).flatMap((c, i) => [...c.querySelectorAll('h2, img, a, a *')]
            .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && (r.right > cols[i].right + 1 || r.left < cols[i].left - 1); })
            .map((e) => e.textContent));
          const lines = [...grid.querySelectorAll('a[target=_blank] > span')].map((s) => {
            const r = document.createRange(); r.selectNodeContents(s);
            const tops = [...r.getClientRects()].filter((q) => q.width > 1).map((q) => q.top).sort((x, y) => x - y);
            return tops.filter((t, i) => i === 0 || t - tops[i - 1] > 6).length;
          });
          return { equal: Math.abs(cols[0].width - cols[1].width) < 1, inside: cols[1].right <= card.right + 1, past, lines };
        }));
        assert.equal(out.length, pairs.length);
        for (const o of out) assert.deepEqual(o, { equal: true, inside: true, past: [], lines: [2, 2] }, `${width}px`);
        await p.close();
      }
    } finally { await browser.close(); }
  });
