// BRO-9344: every email draws shows, scores, stars and buttons the site's way,
// through scripts/lib/email-components.js. Tom found a welcome email with a
// green "82 CRITICS" box that matched nothing on the site; an audit then found
// five separate hand-rolled score badges (CSS boxes at 40/56/72/80px, one with
// a caption), image tiles built from square thumbnails next to tall posters,
// object-fit (Gmail ignores it, so posters were squashed) and a white, Arial,
// off-palette settings email. This guard reads every email generator's source
// and fails on any of those patterns outside the shared kit.
//
// A line that must break a rule on purpose carries `email-design-ok: <why>`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// email-templates looks shows up by id: an empty fixture keeps this test off live data.
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([]));
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// The shared kit and the badge renderer are where these things are allowed.
const KIT = new Set([
  'scripts/lib/email-components.js',
  'scripts/lib/email-poster.js',
  'scripts/newsletter/badge-render.mjs',
  'src/app/api/newsletter-badge/route.tsx',
]);

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!/node_modules|fixtures|__tests__/.test(e.name)) walk(p, out); }
    else out.push(p);
  }
  return out;
}

/** Source files that build email HTML: found by content, so a new generator is covered without editing this list. */
export function emailSourceFiles() {
  const files = [...walk(path.join(ROOT, 'scripts')), ...walk(path.join(ROOT, 'src', 'app', 'api')), ...walk(path.join(ROOT, 'src', 'lib'))]
    .filter((f) => /\.(m?js|ts|tsx)$/.test(f) && !/\.test\.|\.spec\./.test(f));
  return files
    .map((f) => ({ rel: path.relative(ROOT, f).split(path.sep).join('/'), src: fs.readFileSync(f, 'utf8') }))
    .filter(({ rel, src }) => !KIT.has(rel)
      && /<table|<td|<div style=|<a href/.test(src)
      && (/(email|newsletter|digest|broadcast|money-monthly)/i.test(rel) || /api\.resend\.com|['"`]\/emails['"`]|resend\.emails\.send/.test(src)));
}

/** Rule hits in one source: [{ rule, line, text }]. Exported for the red-then-green fixture test. */
export function findDrift(src) {
  const RULES = [
    // A score badge is a colored box holding the number: tier hex or a tier
    // variable as a background. The tier *label* (text color) is fine.
    // (Breakdown bars and approve/reject buttons use tier colors without a fixed square, so they pass.)
    { rule: 'hand-rolled score badge (use scoreBadge)', re: /^(?=.*(width:\s*\d+px|width="\d+"))(?=.*(height:\s*\d+px|height="\d+")).*(background(-color)?:\s*|bgcolor=")(\$\{\s*(\w+\.bg|\w*[bB]g(Color)?)\s*\}|#(22c55e|14b8a6|d97706|ef4444|DAA520)\b|linear-gradient\(135deg,\s*#DAA520)/i },
    { rule: 'caption inside a score badge (the site badge is the number only)', re: /text-transform:\s*uppercase[^>]*>\s*critics\s*</i },
    { rule: 'object-fit (Gmail ignores it; use posterImg)', re: /object-fit\s*:/i },
    { rule: 'image tile from images.thumbnail (use posterImg / emailPosterUrl)', re: /images\??\.thumbnail\b/ },
    { rule: 'stars not in the site star colors (use starRow)', re: /color:\s*#(?!FFD700|ffd700|6B7280|6b7280)[0-9a-f]{3,6}[^>]*>\s*(★|&#9733;|&starf;)/i },
    { rule: 'badge image built outside the kit (use scoreBadge, which picks the market)', re: /\b(badgeImg|buildBadgeUrl)\(/ },
    { rule: 'off-palette button (use button())', re: /<a [^>]*background(-color)?:\s*#(c99a6b|0066cc)\b/i },
  ];
  const hits = [];
  src.split('\n').forEach((text, i) => {
    if (/email-design-ok:/.test(text)) return;
    for (const r of RULES) if (r.re.test(text)) hits.push({ rule: r.rule, line: i + 1, text: text.trim().slice(0, 140) });
  });
  return hits;
}

test('the guard catches each drift it is meant to catch (red cases)', () => {
  const red = [
    '<td bgcolor="${sc.bg}" style="width:72px;height:72px;background-color:${sc.bg};">',
    '<div style="width:56px;height:56px;background:#22c55e;border-radius:12px">82</div>',
    '<div style="display:block;width:80px;height:80px;border-radius:12px;background:${badgeBg};">',
    '<div style="font-size:9px;text-transform:uppercase;">CRITICS</div>',
    '<img style="width:56px;height:56px;object-fit:cover">',
    'const img = show.images?.thumbnail;',
    '<span style="color:#9ca3af">★★★★</span>',
    '<a href="x" style="background:#c99a6b;color:#fff">Open</a>',
  ];
  for (const line of red) assert.ok(findDrift(line).length > 0, `should flag: ${line}`);
  const green = [
    '<p style="color:${sc.bg}">Recommended</p>',
    '<td style="width:${posW}%;height:8px;background-color:#22c55e;"></td>',
    '<span style="color:#FFD700">★</span>',
    '<a href="x" style="background:#d4a574;color:#0f0f14">Open</a>',
    'const img = show.images?.poster; // email-design-ok: fixture',
  ];
  for (const line of green) assert.deepEqual(findDrift(line), [], `should pass: ${line}`);
});

test('no email generator hand-rolls badges, posters, stars or buttons (BRO-9344)', () => {
  const files = emailSourceFiles();
  assert.ok(files.length >= 8, `found the email generators (${files.length})`);
  const problems = [];
  for (const { rel, src } of files) for (const h of findDrift(src)) problems.push(`${rel}:${h.line} ${h.rule}\n    ${h.text}`);
  assert.deepEqual(problems, [], `Email design drift. Build these with scripts/lib/email-components.js instead:\n${problems.join('\n')}`);
});

test('the shared badge is the site badge: number only, PNG, market-aware Gold', () => {
  const c = require('./email-components.js');
  const html = c.scoreBadge(82, 'broadway');
  assert.match(html, /^<img [^>]*api\/newsletter-badge\?tier=rec&score=82&/);
  assert.match(html, /width="56" height="56"/);
  assert.doesNotMatch(html, /critics/i);
  assert.match(c.scoreBadge(84, 'west-end'), /tier=rec&score=84/, 'West End Gold starts at 85');
  assert.match(c.scoreBadge(84, 'broadway'), /tier=gold&score=84/);
  assert.match(c.scoreBadge(null, 'broadway'), /alt="TBD"/);
});

test('poster tiles: a crop fills a 2:3 box; anything else keeps its shape; never a thumbnail', () => {
  const c = require('./email-components.js');
  const tile = c.posterImg({ id: 'no-such-show', title: 'X', images: { poster: '/images/shows/x/poster.jpg', thumbnail: '/images/shows/x/thumbnail.jpg' } }, { width: 64 });
  assert.match(tile, /poster\.jpg/);
  assert.doesNotMatch(tile, /thumbnail/);
  assert.doesNotMatch(tile, /height="96"/, 'an uncropped picture must not be forced into 2:3 (Gmail would stretch it)');
  assert.match(tile, /height:auto/);
});

// Mac job worktrees are sparse and leave the show images out; without the skip
// this one test refused every landing from them (BRO-9646). CI has the images,
// so there a missing folder still fails.
const NO_SHOW_IMAGES = !process.env.CI && !fs.existsSync(path.join(ROOT, 'public/images/shows'))
  && 'sparse checkout without public/images/shows';
test('a crop is tied to the poster it was cut from', { skip: NO_SHOW_IMAGES }, async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const os = await import('node:os');
  const ep = require('./email-poster.js');
  const c = require('./email-components.js');
  // A show built from the committed image folders, not live data: the first
  // folder whose crop matches one of its own image files.
  const imgRoot = new URL('../../public/images/shows/', import.meta.url).pathname;
  let show = null;
  for (const id of fs.readdirSync(imgRoot)) {
    const emailDir = path.join(imgRoot, id, 'email');
    if (!fs.existsSync(emailDir)) continue;
    for (const f of fs.readdirSync(path.join(imgRoot, id))) {
      const m = /^(poster|thumbnail|hero)\.(webp|jpe?g|png)$/.exec(f);
      if (!m) continue;
      const cand = { id, title: id, images: { [m[1]]: `/images/shows/${id}/${f}` } };
      if (ep.currentCropAbs(cand)) { show = cand; break; }
    }
    if (show) break;
  }
  assert.ok(show, 'at least one show has a current crop');
  assert.match(c.posterImg(show, { width: 64 }), new RegExp(`/images/shows/${show.id}/email/poster-[0-9a-f]{8}\\.jpg"[^>]*width="64" height="96"`));
  // Same show, different poster bytes: the old crop no longer applies.
  const tmp = path.join(os.tmpdir(), `ep-${process.pid}.png`);
  fs.writeFileSync(tmp, Buffer.from('not the same poster'));
  try {
    const publicDir = new URL('../../public/', import.meta.url).pathname;
    const moved = { ...show, images: { poster: '/' + path.relative(publicDir, tmp) } };
    assert.ok(ep.sourceAbsPath(moved), 'the replaced poster resolves to a real file');
    assert.equal(ep.currentCropAbs(moved), null);
  } finally { fs.rmSync(tmp, { force: true }); }
});

test('stars use the site star icons', () => {
  const c = require('./email-components.js');
  const row = c.starRow(3.5);
  assert.equal((row.match(/stars\/full\.png/g) || []).length, 3);
  assert.equal((row.match(/stars\/half\.png/g) || []).length, 1);
  assert.equal((row.match(/stars\/empty\.png/g) || []).length, 1);
  assert.equal(c.STAR_COLORS.filled, '#FFD700');
});

test('every star icon the kit links to ships in public/', async () => {
  const fs = await import('node:fs');
  const c = require('./email-components.js');
  const urls = c.starRow(2.5).match(/https:\/\/broadwayscorecard\.com\/[^"]+\.png/g);
  for (const u of new Set(urls)) {
    const p = new URL('../../public' + new URL(u).pathname, import.meta.url);
    assert.ok(fs.existsSync(p), `missing ${p.pathname}`);
  }
});

test('market tiers: West End and AU regional Gold starts at 85, Broadway at 83', () => {
  const c = require('./email-components.js');
  const tierOf = (score, market) => (c.scoreBadge(score, market).match(/tier=(\w+)/) || [])[1];
  assert.equal(tierOf(84, 'west-end'), 'rec');
  assert.equal(tierOf(84, 'regional-au'), 'rec');
  assert.equal(tierOf(85, 'west-end'), 'gold');
  assert.equal(tierOf(84, 'broadway'), 'gold');
  assert.equal(tierOf(84, undefined), 'gold');
});

test('follow email never squashes a wide hero into the 2:3 poster tile', () => {
  const t = require('./email-templates.js');
  const html = t.buildEmailHtml('Nowhere Show', [], 'https://x', 'no-such-show-zz', 'a@b.c', 'broadway',
    { imageUrl: 'https://broadwayscorecard.com/images/shows/x/hero.webp', score: 70 });
  const img = html.match(/<img[^>]*hero\.webp[^>]*>/)[0];
  assert.doesNotMatch(img, /height="96"|height:96px/);
});

test('a show with no picture gets an "Image coming soon" box in every email slot, never a gap', async () => {
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const kit = req('./email-components.js');
  const tpl = req('./email-templates.js');
  assert.match(kit.posterImg({ title: 'X', images: {} }, { width: 64 }), /Image coming soon/);
  const show = { showTitle: 'HOLE!', score: 83, reviewCount: 12, newReviewCount: 12, rave: 6, positive: 4, mixed: 2, negative: 0, consensusText: 'x', showType: 'Musical', venue: 'V', showUrl: 'https://broadwayscorecard.com/show/hole', imageUrl: null };
  const html = tpl.buildBroadcastOpeningNightHtml([show], 'a@b.c', 'broadway');
  assert.equal(typeof html, 'string');
  assert.match(html, /<a href="[^"]*#critic-reviews"[^>]*><table data-no-image="HOLE!"[^>]*>.*Image coming soon/s);
  const single = tpl.buildOpeningNightHtml('HOLE!', { type: 'opening', score: 83 }, [], 'https://broadwayscorecard.com/show/hole', 'not-a-real-show-id', 'a@b.c', null, 'broadway');
  assert.match(String(single), /data-no-image="HOLE!".*Image coming soon/s);
  const update = tpl.buildEmailHtml('HOLE!', [], 'https://broadwayscorecard.com/show/hole', 'not-a-real-show-id', 'a@b.c', 'broadway', { imageUrl: null });
  assert.match(String(update), /data-no-image="HOLE!"/);
  // The smallest slot (40px compact digest row) still fits the words.
  assert.match(kit.posterImg({ title: 'X', images: {} }, { width: 40 }), /font-size:9px;.*Image coming soon/);
});

test('newsletter blank tiles use the shared box and still name the show for pre-send-check', async () => {
  const { findBlankImageTiles } = await import('../newsletter/copy-bans.mjs');
  const { createRequire } = await import('node:module');
  const kit = createRequire(import.meta.url)('./email-components.js');
  const html = kit.posterImg({ title: 'Rock & Roll', images: {} }, { width: 48 });
  assert.deepEqual(findBlankImageTiles(html), ['Rock & Roll']);
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../newsletter/generate.mjs'), 'utf8');
  assert.match(src, /function noImageTile[\s\S]{0,200}emailComponents\.noImageBox\(/, 'newsletter must draw blank tiles with the shared box');
});
