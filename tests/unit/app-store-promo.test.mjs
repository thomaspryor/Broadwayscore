// BRO-9578: guard the iPhone app promotion surfaces (App Store id/link, smart banner, footer, /app page).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const ID = '6760090370';
const URL_RE = /^https:\/\/apps\.apple\.com\/us\/app\/broadway-scorecard\/id(\d+)$/;

test('App Store config has the live id and a well-formed listing link', () => {
  const cfg = read('src/config/app-store.ts');
  assert.match(cfg, new RegExp(`APP_STORE_ID = '${ID}'`));
  const url = cfg.match(/APP_STORE_URL = `([^`]+)`/)[1].replace('${APP_STORE_ID}', ID);
  const m = url.match(URL_RE);
  assert.ok(m, `malformed App Store URL: ${url}`);
  assert.equal(m[1], ID);
  assert.match(cfg, /APP_STORE_META_CONTENT = `app-id=\$\{APP_STORE_ID\}`/);
});

test('root layout renders the apple-itunes-app smart banner tag from config', () => {
  const layout = read('src/app/layout.tsx');
  assert.match(layout, /<meta name="apple-itunes-app" content=\{APP_STORE_META_CONTENT\} \/>/);
  assert.match(layout, /import \{ APP_STORE_META_CONTENT \} from '@\/config\/app-store'/);
});

test('footer carries the App Store badge and an /app link', () => {
  const footer = read('src/components/FooterBranding.tsx');
  assert.match(footer, /<AppStoreBadge placement="footer_badge"/);
  assert.match(footer, /href="\/app"/);
  const badge = read('src/components/AppStoreBadge.tsx');
  assert.match(badge, /href=\{APP_STORE_URL\}/);
  assert.match(badge, /trackPromoClick\(placement/);
  assert.ok(fs.existsSync(path.join(root, 'public/images/app/app-store-badge.svg')));
});

test('/app page has screenshots, a desktop QR code, and is in the sitemap', () => {
  const page = read('src/app/app/page.tsx');
  assert.match(page, /app-store-qr\.svg/);
  assert.match(page, /hidden md:flex/);
  assert.match(page, /\/images\/app\/diary\.jpg/);
  assert.match(page, /<AppStoreBadge placement="app_page_badge"/);
  assert.match(read('src/app/sitemap.ts'), /\$\{BASE_URL\}\/app`/);
  for (const f of ['app-store-qr.svg', 'diary.jpg', 'show.jpg', 'rate.jpg']) {
    assert.ok(fs.existsSync(path.join(root, 'public/images/app', f)), f);
  }
});

test('QR code svg is a real QR image (not empty)', () => {
  const svg = read('public/images/app/app-store-qr.svg');
  assert.match(svg, /<svg[^>]+viewBox/);
  assert.ok(svg.length > 1000);
});

// ---- Options B, C, D (BRO-9578) ----
const { shouldShowAppStrip, isPlainSafari, APP_STRIP_DISMISS_DAYS } = await import('../../src/lib/app-strip-rules.ts');
const SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const CHROME_IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0 Mobile/15E148 Safari/604.1';
const INSTAGRAM = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 300.0';
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36';
const IPAD = 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1';
const base = { standalone: false, dismissedAt: null, now: 1e12, pathname: '/' };

test('strip: iPhone non-Safari and in-app browsers only', () => {
  assert.equal(shouldShowAppStrip({ ...base, userAgent: CHROME_IOS }), true);
  assert.equal(shouldShowAppStrip({ ...base, userAgent: INSTAGRAM }), true);
  assert.equal(shouldShowAppStrip({ ...base, userAgent: SAFARI }), false); // Apple's own banner runs there
  assert.equal(isPlainSafari(SAFARI), true);
  assert.equal(shouldShowAppStrip({ ...base, userAgent: ANDROID }), false); // no Android app
  assert.equal(shouldShowAppStrip({ ...base, userAgent: IPAD }), false);
  // DuckDuckGo and Pinterest send a Safari-like UA but run no smart banner (ship-check).
  const DDG = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 DuckDuckGo/7 Safari/605.1.15';
  const PINTEREST = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari/604.1 [Pinterest/iOS]';
  assert.equal(shouldShowAppStrip({ ...base, userAgent: DDG }), true);
  assert.equal(shouldShowAppStrip({ ...base, userAgent: PINTEREST }), true);
});

test('strip: hidden on /app, in standalone mode, and for 30 days after dismissal', () => {
  assert.equal(shouldShowAppStrip({ ...base, userAgent: CHROME_IOS, pathname: '/app' }), false);
  assert.equal(shouldShowAppStrip({ ...base, userAgent: CHROME_IOS, standalone: true }), false);
  const day = 86400000;
  assert.equal(shouldShowAppStrip({ ...base, userAgent: CHROME_IOS, dismissedAt: base.now - 5 * day }), false);
  assert.equal(shouldShowAppStrip({ ...base, userAgent: CHROME_IOS, dismissedAt: base.now - (APP_STRIP_DISMISS_DAYS + 1) * day }), true);
  // A dismissal stamped in the future (clock change) must not hide the strip forever.
  assert.equal(shouldShowAppStrip({ ...base, userAgent: CHROME_IOS, dismissedAt: base.now + 400 * day }), true);
});

test('analytics beacons never send the raw page URL (private diary links, email tokens)', () => {
  // sendBeacon bypasses the PostHog SDK's before_send redaction, so every beacon must redact itself.
  const hits = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = path.join(dir, e.name);
      if (e.isDirectory()) walk(rel);
      else if (/\.(ts|tsx)$/.test(e.name) && /\$current_url:\s*window\.location\.href/.test(read(rel))) hits.push(rel);
    }
  };
  walk('src');
  assert.deepEqual(hits, []);
  assert.match(read('src/lib/promo-tracking.ts'), /\$current_url: redactPrivateShareUrl\(window\.location\.href\)/);
});

test('strip is mounted in the layout, phones only, in flow, with a 44px dismiss target', () => {
  assert.match(read('src/app/layout.tsx'), /<AppPromoStrip \/>/);
  const strip = read('src/components/AppPromoStrip.tsx');
  assert.match(strip, /md:hidden/);
  assert.doesNotMatch(strip, /\bfixed\b|\bsticky\b/);
  assert.match(strip, /h-11 w-11/);
  assert.match(strip, /trackPromoClick\('phone_strip'/);
});

test('homepage card has a desktop QR code and sits below the lists; menu item links /app', () => {
  const card = read('src/components/AppPromoCard.tsx');
  assert.match(card, /hidden md:flex/);
  assert.match(card, /app-store-qr\.svg/);
  assert.match(card, /placement="homepage_card_badge"/);
  const home = read('src/components/HomePageClient.tsx');
  const at = home.indexOf('<AppPromoCard />');
  assert.ok(at > home.indexOf('{/* Score Legend */}') && at < home.indexOf('{/* Featured Rows'), 'card sits below the show list and above the shelves');
  assert.match(read("src/components/HamburgerMenu.tsx"), /<MenuLink href="\/app"[^\n]*iPhone app<\/MenuLink>/);
});

test('promo and ticket beacons send a redacted URL when actually fired', async () => {
  // Runs in a child under tsx: the beacon modules use extensionless imports plain node cannot resolve.
  const { execFileSync } = await import('node:child_process');
  const script = `
    const { PRIVATE_SHARE_PREFIXES } = await import('./src/lib/analytics/redact-url.ts');
    const prefix = PRIVATE_SHARE_PREFIXES[0];
    const sent = [];
    globalThis.window = { location: { href: 'https://broadwayscorecard.com/' + prefix + '/secret-token-123?x=1' } };
    Object.defineProperty(globalThis, 'navigator', { value: { sendBeacon: (_u, b) => { sent.push(JSON.parse(b)); return true; } }, configurable: true });
    const { trackPromoClick } = await import('./src/lib/promo-tracking.ts');
    const { trackTicketClick } = await import('./src/lib/affiliate-utils.ts');
    trackPromoClick('footer_badge', { destination: 'app_store' });
    trackTicketClick({ showId: 's', showName: 'S', platform: 'p', pageType: 'show', isAffiliate: false });
    console.log(JSON.stringify({ prefix, urls: sent.map(p => p.properties.$current_url) }));
  `;
  const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: root, encoding: 'utf8' });
  const { prefix, urls } = JSON.parse(out.trim().split('\n').pop());
  assert.equal(urls.length, 2);
  for (const u of urls) {
    assert.doesNotMatch(u, /secret-token-123/);
    assert.match(u, new RegExp(`/${prefix}/:token`));
  }
});
