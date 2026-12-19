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
