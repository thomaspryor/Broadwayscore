// BRO-9845: crawlers running real browsers open every href on a page. While our
// Impact tracking URL was the rendered href, most of the clicks Impact counted
// were theirs. The page must carry the plain seller URL; the tracking URL goes
// on the anchor only when somebody interacts with it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../..', import.meta.url));
require('tsx/cjs/api').register();

const { JSDOM } = require('jsdom');
const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://broadwayscorecard.com/show/x' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const beacons = [];
dom.window.navigator.sendBeacon = (_url, body) => { beacons.push(JSON.parse(body)); return true; };
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });

const React = require('react');
globalThis.React = React;
const { act } = React;
const { createRoot } = require('react-dom/client');
const { renderToStaticMarkup } = require('react-dom/server');
const { installAffiliateArming } = require('../../src/lib/affiliate-arm.ts');
installAffiliateArming(document);
const LotteryRushCard = require('../../src/components/LotteryRushCard.tsx').default;
const TicketLink = require('../../src/components/TicketLink.tsx').default;
const { validateImpactLink, extractImpactLinks, extractAffiliateAnchors } = require('../../scripts/lib/affiliate-link-contract.js');
const { checkPage } = require('../../scripts/verify-affiliate-links.js');

const DEST = 'https://www.todaytix.com/nyc/shows/384-hamilton?a=1&b=2';
const el = (props = {}) => React.createElement(TicketLink, { showName: 'Hamilton', showId: 'h', url: DEST, platform: 'TodayTix', pageType: 'show', ...props }, 'Tickets');

async function mount(element) {
  const host = document.getElementById('root');
  const r = createRoot(host);
  await act(async () => r.render(element));
  return { a: host.querySelector('a'), unmount: () => act(async () => r.unmount()) };
}

test('page HTML carries the plain seller URL and never the tracking URL', () => {
  const html = renderToStaticMarkup(el())
    + renderToStaticMarkup(React.createElement(LotteryRushCard, { showId: 'h', showName: 'Hamilton', showStatus: 'open', data: { lottery: { url: DEST, platform: 'TodayTix', price: 10, time: 'x', instructions: '' } } }));
  assert.deepEqual(extractImpactLinks(html), []);
  const anchors = extractAffiliateAnchors(html);
  assert.equal(anchors.length, 2);
  for (const a of anchors) {
    assert.equal(a.href, DEST);
    assert.equal(a.platform, 'TodayTix');
    assert.match(a.rel, /sponsored nofollow/);
  }
});

test('dragging selected link text still tracks', async () => {
  const { a, unmount } = await mount(el());
  await act(async () => { a.firstChild.dispatchEvent(new dom.window.Event('dragstart', { bubbles: true })); });
  assert.deepEqual(validateImpactLink(a.href, 'TodayTix').problems, []);
  await unmount();
});

// Only TicketLink sends data-affiliate-page, which only utm platforms use.
test('every enabled platform is one the click listener fully supports', () => {
  const { platforms } = require('../../src/config/affiliate-platforms.json');
  for (const [name, p] of Object.entries(platforms)) if (p.enabled) assert.notEqual(p.type, 'utm', `${name}: add data-affiliate-page to the lottery, rush and discount links first`);
});

// Each way a person can open or copy a link, by the FIRST event it fires.
const GESTURES = {
  'left or middle press': ['pointerdown', 'MouseEvent', { button: 1 }],
  'mouse press without pointer events': ['mousedown', 'MouseEvent', {}],
  touch: ['touchstart', 'Event', {}],
  keyboard: ['keydown', 'KeyboardEvent', { key: 'Enter' }],
  'context menu (open in new tab, copy link)': ['contextmenu', 'MouseEvent', {}],
  drag: ['dragstart', 'Event', {}],
  'click with no press (assistive tech)': ['click', 'MouseEvent', {}],
};
for (const [name, [type, ctor, init]] of Object.entries(GESTURES)) {
  test(`${name} puts a valid tracking URL on the anchor`, async () => {
    window.posthog = { get_distinct_id: () => 'visitor-1', capture() {} };
    const { a, unmount } = await mount(el({ abVariant: 'v:b' }));
    assert.equal(a.getAttribute('href'), DEST);
    await act(async () => { a.dispatchEvent(new dom.window[ctor](type, { bubbles: true, cancelable: true, ...init })); });
    const res = validateImpactLink(a.href, 'TodayTix');
    assert.deepEqual(res.problems, []);
    assert.equal(res.parsed.destination, DEST);
    assert.equal(res.parsed.subId1, 'visitor-1');
    assert.equal(res.parsed.subId2, 'v:b');
    await unmount();
  });
}

test('mounting, hovering and tabbing past leave the plain URL in place', async () => {
  const { a, unmount } = await mount(el());
  for (const type of ['mouseover', 'mousemove', 'focusin']) {
    await act(async () => { a.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true })); });
  }
  await act(async () => { a.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true })); });
  assert.equal(a.getAttribute('href'), DEST);
  await unmount();
});

test('a tracked click also fires ticket_click, with the same visitor id', async () => {
  beacons.length = 0;
  window.posthog = { get_distinct_id: () => 'visitor-2', capture() {} };
  const { a, unmount } = await mount(React.createElement(TicketLink, { showName: 'Hamilton', showId: 'h', platform: 'TodayTix', url: DEST, pageType: 'show' }, 'x'));
  await act(async () => { a.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })); });
  assert.equal(beacons.length, 1);
  assert.equal(beacons[0].event, 'ticket_click');
  assert.equal(beacons[0].properties.is_affiliate, true);
  assert.equal(beacons[0].properties.distinct_id, validateImpactLink(a.href, 'TodayTix').parsed.subId1);
  await unmount();
});

test('pressing twice, or after the seller changes, tracks the right page once', async () => {
  const host = document.getElementById('root');
  const r = createRoot(host);
  const press = () => act(async () => { host.querySelector('a').dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true })); });
  const dest = () => validateImpactLink(host.querySelector('a').href, 'TodayTix').parsed.destination;
  await act(async () => r.render(el()));
  await press(); await press();
  assert.equal(dest(), DEST);
  const other = 'https://www.todaytix.com/nyc/shows/7-other';
  await act(async () => r.render(el({ url: other })));
  await press();
  assert.equal(dest(), other);
  await act(async () => r.unmount());
});

test('non-affiliate sellers stay untracked', async () => {
  for (const props of [{ platform: 'Telecharge', url: 'https://www.telecharge.com/x' }]) {
    const { a, unmount } = await mount(el(props));
    await act(async () => { a.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })); });
    assert.equal(a.getAttribute('href'), props.url);
    assert.equal(a.rel, 'noopener noreferrer');
    assert.equal(a.hasAttribute('data-affiliate-platform'), false);
    await unmount();
  }
});

test('the production probe passes the new markup and fails an exposed tracking URL', () => {
  const page = { status: 'open', todaytixId: '384', expectLinks: true };
  const good = renderToStaticMarkup(el());
  assert.deepEqual(checkPage(page, good).problems, []);
  assert.equal(checkPage(page, good).linksFound, 1);
  assert.match(checkPage(page, `${good}<a href="https://todaytix.pxf.io/c/1/2/3?u=x">t</a>`).problems.join(), /exposed/);
  assert.match(checkPage({ ...page, todaytixId: '9' }, good).problems.join(), /showId 384 != /);
  assert.match(checkPage({ ...page, status: 'closed', expectLinks: false }, good).problems.join(), /still renders 1/);
  // The probe fetches what it collects, so a marked tracking URL must never get in.
  const leak = checkPage(page, `<a data-affiliate-platform="TodayTix" rel="sponsored nofollow" href="https://todaytix.pxf.io/c/1/2/3?u=${DEST.split('?')[0]}">t</a>`);
  assert.deepEqual(leak.destinations, []);
  assert.match(leak.problems.join(), /not todaytix\.com/);
  // A ticket link that skips affiliateLink() earns nothing and goes uncounted.
  assert.match(checkPage(page, `${good}<a class="x" href="${DEST.replace('&', '&amp;')}">t</a>`).problems.join(), /1 TodayTix ticket link\(s\) bypass/);
  assert.deepEqual(checkPage(page, `${good}<a href="https://www.todaytix.com">t</a>`).problems, []);
  // The show's data alone does not count: a page can carry it and show no button.
  assert.match(checkPage(page, `<script>"${DEST}"</script>`).problems.join(), /no affiliate ticket button/);
  // Attribute order is React's business, not ours.
  assert.equal(extractAffiliateAnchors(`<a data-affiliate-platform="TodayTix" href="${DEST}" rel="x">t</a>`).length, 1);
});

test('a TodayTix lottery scraped under another name is still a TodayTix link', () => {
  const { nameTodayTixOptions } = require('../../src/lib/data-lottery.ts');
  const out = nameTodayTixOptions({
    lottery: { platform: 'show website', url: 'https://www.todaytix.com/london/shows/40713', price: 25 },
    rush: { platform: 'Telecharge', url: 'https://rush.telecharge.com/', price: 40 },
  });
  assert.equal(out.lottery.platform, 'TodayTix');
  assert.equal(out.rush.platform, 'Telecharge');
});

// The class guard: a new surface that builds a tracking URL at render time
// would put it back in the HTML.
test('only affiliate-arm and the click-time browse card build tracking URLs', () => {
  const RE = /buildAffiliateUrl\(|https?:\/\/[a-z.-]*(pxf\.io|evyy\.net|sjv\.io)/;
  const files = execFileSync('git', ['grep', '--untracked', '-lE', 'buildAffiliateUrl\\(|https?://[a-z.-]*(pxf\\.io|evyy\\.net|sjv\\.io)', '--', 'src/**/*.ts', 'src/**/*.tsx', 'src/**/*.jsx'], { cwd: root, encoding: 'utf8' })
    .trim().split('\n')
    .filter((f) => readFileSync(`${root}/${f}`, 'utf8').split('\n').some((l) => RE.test(l) && !/^\s*(\/\/|\*|\/\*)/.test(l)));
  assert.deepEqual(files.sort(), [
    'src/components/show-cards/ShowListCard.tsx', // builds inside its click handler, then window.open()
    'src/lib/affiliate-arm.ts',
    'src/lib/affiliate-utils.ts',
  ]);
});

// A link rendered through affiliateLink() but without its marker looks fine and
// earns nothing.
test('every affiliateLink() anchor carries its marker, and the listener is installed site-wide', () => {
  for (const f of ['src/components/TicketLink.tsx', 'src/components/LotteryRushCard.tsx', 'src/components/SortableLotteryRushTables.tsx', 'src/app/discount-tickets/DiscountTicketsTable.tsx']) {
    const src = readFileSync(`${root}/${f}`, 'utf8');
    const rels = src.match(/rel=\{(affiliateRel\(|link\.rel)/g).length;
    assert.equal(src.match(/data-affiliate-platform=\{/g).length, rels, f);
  }
  const callers = execFileSync('git', ['grep', '--untracked', '-lE', 'affiliateLink\\(', '--', 'src/**/*.tsx', 'src/**/*.jsx'], { cwd: root, encoding: 'utf8' }).trim().split('\n');
  assert.equal(callers.length, 4, `new affiliateLink() user: add it to the list above (${callers})`);
  assert.match(readFileSync(`${root}/src/components/AnalyticsWrapper.tsx`, 'utf8'), /^if \(typeof document !== 'undefined'\) installAffiliateArming\(document\);/m);
  assert.match(readFileSync(`${root}/src/app/layout.tsx`, 'utf8'), /<AnalyticsWrapper \/>/);
});

// The other half: a ticket, lottery or rush link rendered as a bare <a> skips
// tracking and the ticket_click count (found on the cheap-tickets guide).
const GUIDE_EXCEPTION = 'src/app/guides/cheap-broadway-tickets/page.tsx'; // BRO-9949
test('no ticket, lottery or rush URL is rendered on a bare <a>', () => {
  const RE = /href=\{[^}]*(lottery|rush|ticket|todaytix|standing|student|special|link)[a-z?!.]*url/i;
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', 'src/**/*.tsx', 'src/**/*.jsx'], { cwd: root, encoding: 'utf8' }).trim().split('\n').filter((f) => existsSync(`${root}/${f}`));
  assert.ok(files.length > 100);
  const bare = files.filter((f) => RE.test(readFileSync(`${root}/${f}`, 'utf8')));
  assert.deepEqual(bare, [GUIDE_EXCEPTION]);
});
