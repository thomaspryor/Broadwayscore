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
const { installAffiliateArming } = require('../../src/lib/affiliate-arm');
installAffiliateArming(document);
const LotteryRushCard = require('../../src/components/LotteryRushCard.tsx').default;
const TicketLink = require('../../src/components/TicketLink.tsx').default;
const { validateImpactLink, extractImpactLinks, extractAffiliateAnchors } = require('../../scripts/lib/affiliate-link-contract.js');
const { checkPage } = require('../../scripts/verify-affiliate-links.js');

// Render the actual server page with a small catalog. Keep private data out of
// the unit suite while exercising the same markup used by the real guide.
const GUIDE_SHOWS = [
  { id: 'todaytix', title: 'A "quoted" title & more', platform: 'TodayTix', url: 'https://www.todaytix.com/nyc/shows/123' },
  { id: 'telecharge', title: 'Telecharge show', platform: 'Telecharge', url: 'https://rush.telecharge.com/' },
  { id: 'luckyseat', title: 'Lucky Seat show', platform: 'LuckySeat', url: 'https://www.luckyseat.com/shows/test' },
  { id: 'no-url', title: 'No online entry', platform: 'Box Office' },
].map(s => ({ ...s, slug: s.id, venue: 'Test Theatre', status: 'open' }));
const STAND_IN_DATA = {
  'west-end-venues': [], 'curated-historical-shows': [], 'score-gate-overrides': {}, 'city-hubs': { hubs: {} },
};
function renderGuide() {
  const Module = require('node:module');
  const originalLoad = Module._load;
  let Guide;
  try {
    Module._load = function (id, ...args) {
      if (id === '@/lib/data-core') return { getBroadwayShows: () => GUIDE_SHOWS };
      if (id === '@/lib/data-lottery') return {
        getLotteryRush: (showId) => ({ lottery: { ...GUIDE_SHOWS.find(s => s.id === showId), price: 30, time: 'Daily' } }),
        getLotteryShowCount: () => GUIDE_SHOWS.length,
        getRushShowCount: () => 0,
      };
      // Shared modules the page imports (score badge, markets) read data/*.json.
      // A small stand-in keeps a data commit from changing this test's result.
      const json = /\bdata\/([\w-]+)\.json$/.exec(id)?.[1];
      if (json in STAND_IN_DATA) return STAND_IN_DATA[json];
      return originalLoad.call(this, id, ...args);
    };
    Guide = require('../../src/app/guides/cheap-broadway-tickets/page.tsx').default;
  } finally {
    Module._load = originalLoad;
  }
  return renderToStaticMarkup(React.createElement(Guide));
}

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

// Other lottery/rush surfaces still omit data-affiliate-page, which utm platforms need.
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

for (const [name, gestures] of Object.entries({
  'left click': [['pointerdown', 'MouseEvent', {}], ['click', 'MouseEvent', {}]],
  'keyboard activation': [['keydown', 'KeyboardEvent', { key: 'Enter' }], ['click', 'MouseEvent', {}]],
  'middle click': [['pointerdown', 'MouseEvent', { button: 1 }], ['auxclick', 'MouseEvent', { button: 1 }]],
  'assistive click': [['click', 'MouseEvent', {}]],
})) {
  test(`server guide ${name} tracks each seller once and only wraps affiliates`, () => {
    const host = document.getElementById('root');
    const html = renderGuide();
    host.innerHTML = html;
    assert.deepEqual(extractImpactLinks(html), []);
    installAffiliateArming(document); // repeated installation must not double count
    window.posthog = { get_distinct_id: () => 'guide-visitor', capture() {} };
    const anchors = [...host.querySelectorAll('#shows a')].filter(a => a.textContent === 'Enter lottery →');
    assert.equal(anchors.length, 3, 'no link for a lottery without a URL');
    try {
      for (const [i, a] of anchors.entries()) {
        const show = GUIDE_SHOWS[i];
        const isAffiliate = show.platform === 'TodayTix';
        assert.equal(a.getAttribute('href'), show.url);
        assert.equal(a.dataset.affiliatePlatform, isAffiliate ? show.platform : undefined);
        assert.equal(a.rel, isAffiliate ? 'sponsored nofollow noopener noreferrer' : 'noopener noreferrer');
        beacons.length = 0;
        a.addEventListener('click', e => e.preventDefault());
        a.addEventListener('auxclick', e => e.preventDefault());
        for (const [type, ctor, init] of gestures) {
          a.dispatchEvent(new dom.window[ctor](type, { bubbles: true, cancelable: true, ...init }));
          assert.equal(beacons.length, ['click', 'auxclick'].includes(type) ? 1 : 0);
        }
        const { event, properties } = beacons[0];
        assert.equal(event, 'ticket_click');
        assert.equal(properties.show_id, show.id);
        assert.equal(properties.show_name, show.title);
        assert.equal(properties.show_status, show.status);
        assert.equal(properties.platform, show.platform);
        assert.equal(properties.page_type, 'guide');
        assert.equal(properties.placement, 'lottery');
        assert.equal(properties.is_affiliate, isAffiliate);
        assert.equal(properties.distinct_id, 'guide-visitor');
        if (isAffiliate) {
          const result = validateImpactLink(a.href, show.platform);
          assert.deepEqual(result.problems, []);
          assert.equal(result.parsed.destination, show.url);
          assert.equal(result.parsed.subId1, properties.distinct_id);
        } else assert.equal(a.getAttribute('href'), show.url);
      }
    } finally { host.innerHTML = ''; }
  });
}

test('server guide arming and context menus do not send click events', () => {
  const host = document.getElementById('root');
  host.innerHTML = renderGuide();
  const a = [...host.querySelectorAll('#shows a')].find(a => a.textContent === 'Enter lottery →');
  beacons.length = 0;
  try {
    for (const type of ['mouseover', 'focusin', 'touchstart', 'contextmenu', 'dragstart', 'auxclick']) {
      a.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, button: 2 }));
    }
    assert.equal(beacons.length, 0);
    assert.deepEqual(validateImpactLink(a.href, 'TodayTix').problems, []);
    a.dataset.ticketClick = '{invalid';
    a.addEventListener('click', e => e.preventDefault());
    a.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    assert.equal(beacons.length, 0, 'malformed optional telemetry does not affect navigation');
  } finally { host.innerHTML = ''; }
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
  for (const f of ['src/components/TicketLink.tsx', 'src/components/LotteryRushCard.tsx', 'src/components/SortableLotteryRushTables.tsx', 'src/app/discount-tickets/DiscountTicketsTable.tsx', 'src/app/guides/cheap-broadway-tickets/page.tsx']) {
    const src = readFileSync(`${root}/${f}`, 'utf8');
    const rels = src.match(/rel=\{(affiliateRel\(|link\.rel)/g).length;
    assert.equal(src.match(/data-affiliate-platform=\{/g).length, rels, f);
  }
  const callers = execFileSync('git', ['grep', '--untracked', '-lE', 'affiliateLink\\(', '--', 'src/**/*.tsx', 'src/**/*.jsx'], { cwd: root, encoding: 'utf8' }).trim().split('\n');
  assert.equal(callers.length, 5, `new affiliateLink() user: add it to the list above (${callers})`);
  assert.match(readFileSync(`${root}/src/components/AnalyticsWrapper.tsx`, 'utf8'), /^if \(typeof document !== 'undefined'\) installAffiliateArming\(document\);/m);
  assert.match(readFileSync(`${root}/src/app/layout.tsx`, 'utf8'), /<AnalyticsWrapper \/>/);
});

// The other half: a ticket, lottery or rush link rendered as a bare <a> skips
// tracking and the ticket_click count (found on the cheap-tickets guide).
test('no ticket, lottery or rush URL is rendered on a bare <a>', () => {
  const RE = /href=\{[^}]*(lottery|rush|ticket|todaytix|standing|student|special|link)[a-z?!.]*url/i;
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', 'src/**/*.tsx', 'src/**/*.jsx'], { cwd: root, encoding: 'utf8' }).trim().split('\n').filter((f) => existsSync(`${root}/${f}`));
  assert.ok(files.length > 100);
  const bare = files.filter((f) => RE.test(readFileSync(`${root}/${f}`, 'utf8')));
  assert.deepEqual(bare, []);
});
