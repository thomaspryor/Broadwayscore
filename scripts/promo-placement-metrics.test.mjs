// BRO-9721: offline contract check, not proof of production clicks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, Module } from 'node:module';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const { getPromoClicks } = require('./lib/posthog-query');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const compiled = buildSync({
  absWorkingDir: root,
  entryPoints: ['src/components/AppPromoCard.tsx'],
  bundle: true, platform: 'node', format: 'cjs', packages: 'external',
  jsx: 'automatic', write: false,
}).outputFiles[0].text;
const cardModule = new Module(`${root}promo-card-test.cjs`);
cardModule.filename = `${root}promo-card-test.cjs`;
cardModule.paths = require.resolve.paths('react');
cardModule._compile(compiled, cardModule.filename);
const AppPromoCard = cardModule.exports.default;

function descendants(node) {
  if (!React.isValidElement(node)) return [];
  if (typeof node.type === 'function') return descendants(node.type(node.props));
  return [node, ...React.Children.toArray(node.props.children).flatMap(descendants)];
}

test('shared show route mounts one promo after reviews and before below-fold content', () => {
  const page = readFileSync(`${root}src/app/show/[slug]/page.tsx`, 'utf8');
  const placement = page.indexOf('<AppPromoCard show={{ id: show.id, title: show.title }} />');
  assert.ok(placement > page.indexOf('<LiveReviewsSectionIfAbsent'), 'missing post-review placement');
  assert.ok(placement < page.indexOf('<ShowPageBelowFoldLoader'), 'promo must precede lazy below-fold content');
  assert.equal((page.match(/<AppPromoCard\b/g) || []).length, 1);
});

test('show card renders context, and both links send one correctly attributed beacon', (t) => {
  const events = [];
  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const priorNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    location: { href: 'https://broadwayscorecard.com/show/the-lost-boys-2026' },
    posthog: { get_distinct_id: () => 'test-visitor' },
  } });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    sendBeacon: (_url, body) => { events.push(JSON.parse(body)); return true; },
  } });
  t.after(() => {
    delete globalThis.window;
    delete globalThis.navigator;
    if (priorWindow) Object.defineProperty(globalThis, 'window', priorWindow);
    if (priorNavigator) Object.defineProperty(globalThis, 'navigator', priorNavigator);
  });
  const show = { id: 'the-lost-boys-2026', title: 'The Lost Boys' };
  const element = React.createElement(AppPromoCard, { show });
  const html = renderToStaticMarkup(element);
  assert.match(html, /The Lost Boys/);
  assert.match(html, /app-store-qr\.svg/);
  assert.match(html, /hidden md:flex/);
  const links = descendants(element).filter(n => n.props.href);
  assert.equal(links.length, 2);
  for (const link of links) {
    assert.equal(typeof link.props.onClick, 'function', 'every promo CTA must be tracked');
    link.props.onClick();
  }
  assert.deepEqual(events.map(e => [e.event, e.properties.placement, e.properties.destination, e.properties.show_id]), [
    ['promo_click', 'show_midpage_badge', 'app_store', show.id],
    ['promo_click', 'show_midpage_link', 'app_page', show.id],
  ]);
});

test('homepage retains its badge placement and tracks the companion app link', () => {
  const links = descendants(React.createElement(AppPromoCard)).filter(n => n.props.href);
  assert.equal(links.length, 2);
  assert.ok(links.every(n => typeof n.props.onClick === 'function'));
  assert.match(renderToStaticMarkup(React.createElement(AppPromoCard)), /Log every show you see/);
});

test('weekly query preserves placement and variant counts without a top-15 cut-off', async (t) => {
  // The first two rows are the card's stated baseline, not a live verification.
  const rows = [['menu_item', null, 4], ['phone_strip', null, 2], ['show_midpage_badge', null, 1]];
  const oldKey = process.env.POSTHOG_PERSONAL_API_KEY;
  process.env.POSTHOG_PERSONAL_API_KEY = 'test-only';
  t.after(() => {
    if (oldKey === undefined) delete process.env.POSTHOG_PERSONAL_API_KEY;
    else process.env.POSTHOG_PERSONAL_API_KEY = oldKey;
  });
  let sql = '';
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    sql = JSON.parse(options.body).query.query;
    return { ok: true, json: async () => ({ results: rows }) };
  });
  assert.deepEqual(await getPromoClicks(), rows);
  assert.match(sql, /event = 'promo_click'/);
  assert.match(sql, /timestamp > now\(\) - interval 7 day/);
  assert.match(sql, /GROUP BY placement, variant/);
  assert.doesNotMatch(sql, /LIMIT 15\b/);
});

test('weekly friction summary includes low-volume slots after the eighth placement', () => {
  const { summarizePromoClicks } = require('./lib/promo-placement-metrics');
  const rows = Array.from({ length: 16 }, (_, i) => [`placement_${i}`, null, 20 - i]);
  rows.push(['show_midpage_badge', null, 1]);
  const report = summarizePromoClicks(rows);
  assert.equal(report.split('\n').length, rows.length);
  assert.match(report, /show_midpage_badge: 1/);
  assert.equal(summarizePromoClicks([['menu_item', null, 4], ['phone_strip', null, 2]]), '  menu_item: 4\n  phone_strip: 2');
  assert.match(summarizePromoClicks([]), /no promo clicks/);
});
