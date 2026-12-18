// BRO-4597: phone-shaped screenshot clipping for the Reddit post email.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const { clipRect, cleanCut, pageFileName, balanceLastPage, pickFitWidth, FIT_WIDTHS, OUT_WIDTH, MAX_GALLERY, padToAspect, padFileToAspect, parseRgb, MAX_ASPECT, VIEWPORT, HIDE_ALWAYS, captureShowImages, SHOTS } = require('./reddit-post-screenshots.js');

test('a short card is padded and kept whole', () => {
  const c = clipRect({ x: 16, y: 100, width: 398, height: 300 }, 430);
  assert.deepEqual(c, { x: 4, y: 88, width: 422, height: 324 });
});

test('padding never leaves the page', () => {
  const c = clipRect({ x: 0, y: 0, width: 430, height: 200 }, 430);
  assert.equal(c.x, 0);
  assert.equal(c.y, 0);
  assert.equal(c.width, 430);
});

test('a tall card ends in a gap between sections, never through text', () => {
  const box = { x: 16, y: 100, width: 398, height: 1400 };
  const blocks = [
    { top: 100, bottom: 300 }, { top: 310, bottom: 420 },
    { top: 470, bottom: 560 }, // gap 420..470
    { top: 600, bottom: 900 }, // gap 560..600
    { top: 905, bottom: 1400 },
  ];
  const c = clipRect(box, 430, { blocks });
  assert.ok(c.height / c.width <= MAX_ASPECT + 1e-9, 'within 4:5');
  assert.equal(c.y + c.height, 580, 'cut at the midpoint of the lowest gap that fits');
});

test('no clean gap: falls back to the 4:5 limit', () => {
  const c = clipRect({ x: 16, y: 0, width: 398, height: 2000 }, 430, { blocks: [{ top: 0, bottom: 2000 }] });
  assert.equal(c.height, Math.floor(c.width * MAX_ASPECT));
});

test('a gap too near the top is ignored (would leave a tiny image)', () => {
  const blocks = [{ top: 0, bottom: 40 }, { top: 100, bottom: 2000 }];
  const c = clipRect({ x: 16, y: 0, width: 398, height: 2000 }, 430, { blocks });
  assert.equal(c.height, Math.floor(c.width * MAX_ASPECT));
});

test('cleanCut: overlapping blocks are not a gap; small gaps are ignored', () => {
  assert.equal(cleanCut([{ top: 0, bottom: 100 }, { top: 50, bottom: 200 }, { top: 210, bottom: 300 }], 1000), null, '10px gap < minGap');
  assert.equal(cleanCut([{ top: 0, bottom: 100 }, { top: 50, bottom: 200 }, { top: 240, bottom: 300 }], 1000), 220);
  assert.equal(cleanCut([{ top: 0, bottom: 100 }, { top: 200, bottom: 300 }], 120), null, 'gap midpoint below the limit');
  assert.equal(cleanCut([], 1000), null);
});

test('captureShowImages never throws: a broken browser gives no images', async () => {
  const logs = [];
  const chromium = { launch: async () => { throw new Error('no browser here'); } };
  const out = await captureShowImages('http://example.invalid', '/tmp/x-shots', { chromium, log: m => logs.push(m) });
  assert.deepEqual(out, []);
  assert.match(logs.join('\n'), /screenshots skipped \(no browser here\)/);
});

// BRO-4613: a stand-in browser that records styles added/removed and screenshots taken.
function fakeBrowser({ missing = [], failing = [], pages = null, expandFails = false } = {}) {
  const styles = new Map();
  const shots = [];
  let n = 0;
  const el = sel => ({
    first: () => el(sel),
    count: async () => (missing.includes(sel) ? 0 : 1),
    waitFor: async () => { if (failing.includes(sel) || missing.includes(sel)) throw new Error(`waitFor timeout ${sel}`); },
    scrollIntoViewIfNeeded: async () => {},
    click: async () => {},
    evaluate: async (fn) => (fn && fn.name === 'planRowPages' ? pages : fn && fn.name === 'showRowPage' ? undefined : { box: { x: 0, y: 0, width: 430, height: 300 }, blocks: [] }),
  });
  const page = {
    goto: async () => {}, waitForTimeout: async () => {}, evaluate: async () => {}, waitForSelector: async () => { if (expandFails) throw new Error('reviews.json did not load'); },
    locator: el,
    addStyleTag: async ({ content }) => { const id = n++; styles.set(id, content); return { evaluate: async () => styles.delete(id) }; },
    screenshot: async ({ path }) => { shots.push({ path, live: [...styles.values()] }); },
  };
  const chromium = { launch: async () => ({ newContext: async () => ({ newPage: async () => page }), close: async () => {} }) };
  return { chromium, styles, shots };
}

test('SHOTS: scorecard, compact review list, audience card (optional)', () => {
  assert.deepEqual(SHOTS.map(s => s.name), ['scorecard.png', 'reviews.png', 'audience.png']);
  const reviews = SHOTS.find(s => s.name === 'reviews.png');
  // Owner 2026-12-15: "Why no pull quotes??" The critic's own quote shows
  // (clamped to the site's 3 lines); only its "more" toggle and the
  // fallback summary text (dimmer gray-400 paragraph) are hidden.
  assert.doesNotMatch(reviews.css, /data-testid="review-body"\]/, 'pull quotes must show');
  // No display:none selector may target a real quote (gray-300) itself.
  const hiddenSelectors = [...reviews.css.matchAll(/([^{}]+)\{[^}]*display:\s*none/g)]
    .flatMap(m => { const out = []; let depth = 0, cur = '';
      for (const ch of m[1]) { if (ch === '(') depth++; if (ch === ')') depth--; if (ch === ',' && !depth) { out.push(cur.trim()); cur = ''; } else cur += ch; }
      return [...out, cur.trim()]; });
  for (const sel of hiddenSelectors) {
    assert.doesNotMatch(sel, /\[data-testid="review-(quote|body)"\](\.text-gray-300)?$/, `real quotes are never hidden: ${sel}`);
  }
  assert.match(reviews.css, /\[data-testid="review-quote-toggle"\]/, 'the "more" toggle is hidden');
  assert.match(reviews.css, /\[data-testid="review-quote"\]\.text-gray-400/, 'summary fallback text is hidden');
  // Owner 2026-12-17: the images must hold every review the "N reviews"
  // count promises. No css may hide a whole review row.
  for (const sel of hiddenSelectors) assert.doesNotMatch(sel, /article(:not\([^)]*\)+)?$/, `a whole review row is hidden: ${sel}`);
  assert.equal(SHOTS.find(s => s.name === 'audience.png').optional, true);
  // Placeholders ("Audience data will be added", "Reviews coming after press night") never match.
  assert.match(SHOTS.find(s => s.name === 'audience.png').selector, /audience-scorecard-heading/);
  assert.match(reviews.selector, /:has\(article\)/);
});

// The selectors and hide rules lean on site markup. A component change would
// not crash the capture, it would silently drop an image or bring the quotes
// back, so fail here instead.
test('site markup still carries what the screenshot selectors rely on', () => {
  const read = p => fs.readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
  const page = read('src/app/show/[slug]/page.tsx');
  const list = read('src/components/ReviewsList.tsx');
  const audience = read('src/components/AudienceBuzzCard.tsx');
  assert.match(page, /id="critic-reviews"/);
  assert.match(list, /<article\b/, 'review rows are <article>s');
  assert.match(list, /<p className="[^"]*\bleading-snug\b/, 'pull quote <p> has leading-snug');
  assert.match(list, /data-testid="review-body"/, 'quote + byline block is marked review-body');
  assert.match(list, /data-testid="review-quote-toggle"/, 'quote toggle is marked review-quote-toggle');
  // The summary fallback is the only text-gray-400 quote; real quotes are gray-300.
  assert.match(list, /review\.summary \? \(\s*<ClampedQuote className=\{`\$\{quoteClass\} text-gray-400`\}/);
  assert.match(list, /review\.quote \? \(\s*<ClampedQuote className=\{`\$\{quoteClass\} text-gray-300`\}/);
  assert.match(list, /review\.pullQuote \? \(\s*<ClampedQuote className=\{`\$\{quoteClass\} text-gray-300`\}/, 'pullQuote fallback is a real quote (gray-300)');
  // The critic name leads the quote (leadIn), so the 3-line clamp never cuts it.
  assert.match(list, /\{leadIn\}&ldquo;\{nestQuotes\(review\.quote\)\}/);
  // The "earlier run" tag must sit OUTSIDE the hidden block, so it is kept.
  const tag = list.indexOf('review.priorRunLabel && (');
  const body = list.indexOf('data-testid="review-body"');
  assert.ok(tag > 0 && body > tag, '"earlier run" tag renders before (outside) the review-body block');
  assert.match(audience, /aria-labelledby="audience-scorecard-heading"/);
  // Furniture hidden under the review rows (owner 2026-12-15 round).
  assert.match(list, /data-testid="tier-scale"/);
  assert.match(list, /aria-expanded=\{isExpanded\}/);
  assert.match(page, /<Link href="\/methodology"[^>]*>\s*How this score works/);
  assert.match(reviewsCss(), /tier-scale/);
  assert.equal(SHOTS.find(s => s.name === 'reviews.png').pageRows, 'article', 'whole rows only, split across images, never a sliced card');
  // "Show N more reviews" is the list's own aria-controls button; it is tapped first.
  assert.match(list, /aria-expanded=\{isExpanded\}\s*aria-controls=\{listId\}/);
  assert.match(SHOTS.find(s => s.name === 'reviews.png').expand, /aria-expanded="false"\]\[aria-controls\]/);
});
const reviewsCss = () => SHOTS.find(s => s.name === 'reviews.png').css;

test('a page without an audience card still gets the other two images', async () => {
  const audience = SHOTS.find(s => s.name === 'audience.png').selector;
  const fb = fakeBrowser({ missing: [audience] });
  const logs = [];
  const out = await captureShowImages('http://x', '/tmp/x-shots', { chromium: fb.chromium, log: m => logs.push(m) });
  assert.deepEqual(out.map(o => o.name), ['scorecard.png', 'reviews.png']);
  assert.match(logs.join('\n'), /audience\.png skipped \(not on this page\)/);
});

test('a shot css applies to that shot only, and is removed even when the shot fails', async () => {
  const reviews = SHOTS.find(s => s.name === 'reviews.png');
  const ok = fakeBrowser();
  await captureShowImages('http://x', '/tmp/x-shots', { chromium: ok.chromium, log: () => {} });
  const live = Object.fromEntries(ok.shots.map(s => [s.path.split('/').pop(), s.live]));
  assert.ok(live['reviews.png'].includes(reviews.css));
  assert.ok(!live['audience.png'].includes(reviews.css), 'review css leaked into the audience shot');

  const bad = fakeBrowser({ failing: [reviews.selector] });
  const out = await captureShowImages('http://x', '/tmp/x-shots', { chromium: bad.chromium, log: () => {} });
  assert.deepEqual(out.map(o => o.name), ['scorecard.png', 'audience.png']);
  assert.ok(![...bad.styles.values()].includes(reviews.css), 'review css left on the page after a failure');
});

// Owner 2026-12-15: every image in a post is the same 4:5 shape (the Reddit
// gallery crops the others to the first one's shape).
test('padToAspect brings a short image to exactly 4:5, centered', () => {
  assert.deepEqual(padToAspect(1000, 1250), { top: 0, bottom: 0, trim: 0 });
  assert.deepEqual(padToAspect(1000, 1252), { top: 0, bottom: 0, trim: 2 });
  const p = padToAspect(1146, 900);
  assert.equal(900 + p.top + p.bottom, Math.round(1146 * MAX_ASPECT));
  assert.ok(Math.abs(p.top - p.bottom) <= 1);
});

test('every image comes out padded to the same shape', () => {
  const src = fs.readFileSync(new URL('./reddit-post-screenshots.js', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('async function shootOne('), src.indexOf('async function shootAt('));
  assert.match(body, /await shootAt\([\s\S]*await padFileToAspect\(file, \{ background: pageBg, width: OUT_WIDTH \}\)/, 'padFileToAspect runs after each screenshot, to one output size');
  assert.match(body, /finally \{[\s\S]*setViewportSize\(VIEWPORT\)/, 'the standard width comes back even when a shot fails');
});

test('narrower than the old 430px shots (owner 2026-12-15)', () => {
  assert.ok(VIEWPORT.width < 430);
});

// Owner 2026-12-15: AI-written text never goes in a Reddit image. Each hidden
// selector must still match the site's markup, or a rename brings it back.
test('AI summaries are hidden in every shot, and the selectors still match the site', () => {
  const read = p => fs.readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
  const hero = read('src/components/show-page/ShowHeroRedesign.tsx');
  const consensus = read('src/components/CriticConsensusCard.tsx');
  const takes = read('src/components/show-page/TakeLists.tsx');
  const pills = read('src/components/show-page/HeroPillRow.tsx');
  const all = HIDE_ALWAYS.join(',');
  assert.match(all, /hero-critics-take/);
  assert.match(hero, /data-testid="hero-critics-take"/);
  assert.match(all, /aria-label="Critics\\?' Take"/);
  assert.match(consensus, /aria-label="Critics' Take"/);
  assert.match(all, /\[data-testid\^="take-"\]/);
  assert.match(takes, /data-testid=\{`take-\$\{view\.kind\}`\}/);
  // The Audience Grade row stays visible in the header shot.
  assert.match(hero, /data-testid="hero-audience-row"/);
  assert.doesNotMatch(all, /hero-audience-row/);
  for (const id of ['hero-action-cluster', 'hero-list-caption', 'your-rating']) assert.match(hero, new RegExp(`data-testid="${id}"`));
  // The pills across the top stay on one line.
  assert.match(pills, /data-testid="hero-pill-row"/);
  assert.match(SHOTS.find(s => s.name === 'scorecard.png').css, /hero-pill-row"\] \{ flex-wrap: nowrap/);
});

test('the AI-text hide rules are live during every screenshot', async () => {
  const fb = fakeBrowser();
  await captureShowImages('http://x', '/tmp/x-shots', { chromium: fb.chromium, log: () => {} });
  assert.equal(fb.shots.length, 3);
  for (const s of fb.shots) assert.ok(s.live.some(c => c.includes('hero-critics-take')), `${s.path} taken with Critics' Take visible`);
});

// A real PNG through sharp: short ones padded with the given colour, a tall
// one a few px over trimmed, both ending at the same pixel size.
test('padFileToAspect: real PNGs end exactly 4:5 with the page colour', async (t) => {
  let sharp;
  try { sharp = require('sharp'); } catch { t.skip('sharp not installed here'); return; }
  const path = await import('node:path');
  const { makeTmpDir } = require('./tmpdir-for-tests.js');
  const dir = makeTmpDir(t, 'pad-');
  const short = path.join(dir, 'short.png');
  const tall = path.join(dir, 'tall.png');
  await sharp({ create: { width: 1170, height: 900, channels: 3, background: { r: 200, g: 0, b: 0 } } }).png().toFile(short);
  await sharp({ create: { width: 1170, height: 1465, channels: 3, background: { r: 200, g: 0, b: 0 } } }).png().toFile(tall);
  await padFileToAspect(short, { background: { r: 15, g: 15, b: 20 } });
  await padFileToAspect(tall);
  const a = await sharp(short).metadata(), b = await sharp(tall).metadata();
  assert.deepEqual([a.width, a.height], [1170, 1463]);
  assert.deepEqual([b.width, b.height], [1170, 1463]);
  const { data } = await sharp(short).extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([...data.slice(0, 3)], [15, 15, 20], 'padding is the page background');
  const mid = await sharp(short).extract({ left: 0, top: 700, width: 1, height: 1 }).raw().toBuffer();
  assert.deepEqual([...mid.slice(0, 3)], [200, 0, 0], 'the image itself is untouched');
});

test('parseRgb reads computed colours and rejects the rest', () => {
  assert.deepEqual(parseRgb('rgb(15, 15, 20)'), { r: 15, g: 15, b: 20 });
  assert.deepEqual(parseRgb('rgba(1, 2, 3, 0.5)'), { r: 1, g: 2, b: 3 });
  assert.equal(parseRgb(''), null);
});

// Owner 2026-12-17: "Why is this reddit post email image only showing three
// reviews when there are six on the site??" Rows that don't fit one 4:5
// image continue on more images instead of being dropped.
test('reviews that do not fit one image continue on reviews-2.png, reviews-3.png', async () => {
  const fb = fakeBrowser({ pages: [[0, 1, 2], [3, 4], [5]] });
  const out = await captureShowImages('http://x', '/tmp/x-shots', { chromium: fb.chromium, log: () => {} });
  assert.deepEqual(out.map(o => o.name), ['scorecard.png', 'reviews.png', 'reviews-2.png', 'reviews-3.png', 'audience.png']);
  assert.deepEqual(out.filter(o => o.name.startsWith('reviews')).map(o => o.label), ['Critic reviews (1 of 3)', 'Critic reviews (2 of 3)', 'Critic reviews (3 of 3)']);
});

test('a short review list stays one image with its plain label', async () => {
  const fb = fakeBrowser({ pages: [[0, 1]] });
  const out = await captureShowImages('http://x', '/tmp/x-shots', { chromium: fb.chromium, log: () => {} });
  assert.deepEqual(out.map(o => [o.name, o.label]), [['scorecard.png', 'Score card'], ['reviews.png', 'Critic reviews'], ['audience.png', 'Audience grade']]);
});

test('a huge review list stops at the Reddit gallery limit', async () => {
  const fb = fakeBrowser({ pages: Array.from({ length: 40 }, (_, i) => [i]) });
  const logs = [];
  const out = await captureShowImages('http://x', '/tmp/x-shots', { chromium: fb.chromium, log: m => logs.push(m) });
  assert.equal(out.length, MAX_GALLERY);
  assert.match(logs.join('\n'), /Reddit gallery limit/);
});

test('pageFileName numbers the extra pages', () => {
  assert.equal(pageFileName('reviews.png', 2), 'reviews-2.png');
  assert.equal(pageFileName('reviews.png', 12), 'reviews-12.png');
});

test('a list that would not open says so in the email instead of passing as complete', async () => {
  const fb = fakeBrowser({ pages: [[0, 1, 2]], expandFails: true });
  const out = await captureShowImages('http://x', '/tmp/x-shots', { chromium: fb.chromium, log: () => {} });
  const reviews = out.find(o => o.name === 'reviews.png');
  assert.match(reviews.note, /Only the first few reviews/);
  assert.equal(out.find(o => o.name === 'scorecard.png').note, undefined);
  const { buildHtml } = require('./reddit-post-email.js');
  const html = buildHtml({ showTitle: 'X', url: 'https://x' }, 'first', out.map((o, i) => ({ cid: `shot${i + 1}`, label: o.label, note: o.note })));
  assert.match(html, /Heads up:<\/strong> Only the first few reviews/);
  assert.equal(html.match(/Heads up:/g).length, 1, 'one note per problem, not one per image');
});

test('the gallery cap is said in the email', async () => {
  const fb = fakeBrowser({ pages: Array.from({ length: 30 }, (_, i) => [i]) });
  const out = await captureShowImages('http://x', '/tmp/x-shots', { chromium: fb.chromium, log: () => {} });
  assert.match(out.find(o => o.name === 'reviews.png').note, /Reddit allows 20 pictures/);
});

test('a page that fails part way drops that shot whole, never a "1 of 3" alone', async () => {
  const fb = fakeBrowser({ pages: [[0], [1], [2]] });
  let n = 0;
  const realLaunch = fb.chromium.launch;
  fb.chromium.launch = async () => {
    const b = await realLaunch();
    const ctx = await b.newContext(); const page = await ctx.newPage();
    const shot = page.screenshot;
    page.screenshot = async (o) => { if (o.path.endsWith('reviews-2.png')) throw new Error('boom'); n++; return shot(o); };
    return { newContext: async () => ({ newPage: async () => page }), close: async () => {} };
  };
  const out = await captureShowImages('http://x', '/tmp/x-shots', { chromium: fb.chromium, log: () => {} });
  assert.deepEqual(out.map(o => o.name), ['scorecard.png', 'audience.png']);
});

// Owner 2026-12-17: "These are wasting space at the top and bottom of the
// image. And why is the Audience Grade cut off on the top image?" A card is
// laid out at the width that fills 4:5 instead of being padded or cut.
test('pickFitWidth: the narrowest width whose card fits 4:5', () => {
  // Penelope's header card: too tall at 390 (the grade was cut), fits wider.
  assert.equal(pickFitWidth([{ width: 360, ratio: 1.57 }, { width: 390, ratio: 1.45 }, { width: 420, ratio: 1.18 }, { width: 412, ratio: 1.22 }, { width: 408, ratio: 1.27 }]), 412);
  // A short card (audience): the narrowest tried, so it is padded least.
  assert.equal(pickFitWidth([{ width: 320, ratio: 1.12 }, { width: 390, ratio: 0.86 }]), 320);
  // Nothing fits: the widest, then clipRect ends it at a clean gap.
  assert.equal(pickFitWidth([{ width: 400, ratio: 1.6 }, { width: 460, ratio: 1.4 }]), 460);
  assert.ok(FIT_WIDTHS.min >= 300 && FIT_WIDTHS.max <= 480, 'stays phone-like, so text keeps its size');
});

test('every image is scaled to the same output size', async (t) => {
  let sharp;
  try { sharp = require('sharp'); } catch { t.skip('sharp not installed here'); return; }
  const path = await import('node:path');
  const { makeTmpDir } = require('./tmpdir-for-tests.js');
  const dir = makeTmpDir(t, 'fit-');
  const wide = path.join(dir, 'wide.png');
  await sharp({ create: { width: 1236, height: 1545, channels: 3, background: { r: 1, g: 2, b: 3 } } }).png().toFile(wide);
  await padFileToAspect(wide, { width: OUT_WIDTH });
  const m = await sharp(wide).metadata();
  assert.deepEqual([m.width, m.height], [OUT_WIDTH, Math.round(OUT_WIDTH * MAX_ASPECT)]);
});

test('padFileToAspect: a short image laid out narrow is padded, then scaled to the output size', async (t) => {
  let sharp;
  try { sharp = require('sharp'); } catch { t.skip('sharp not installed here'); return; }
  const path = await import('node:path');
  const { makeTmpDir } = require('./tmpdir-for-tests.js');
  const dir = makeTmpDir(t, 'fit2-');
  const f = path.join(dir, 'short.png');
  await sharp({ create: { width: 1200, height: 900, channels: 3, background: { r: 9, g: 9, b: 9 } } }).png().toFile(f);
  await padFileToAspect(f, { width: OUT_WIDTH });
  const m = await sharp(f).metadata();
  assert.deepEqual([m.width, m.height], [OUT_WIDTH, Math.round(OUT_WIDTH * MAX_ASPECT)]);
  const over = path.join(dir, 'over.png');
  await sharp({ create: { width: 1600, height: 2400, channels: 3, background: { r: 9, g: 9, b: 9 } } }).png().toFile(over);
  await padFileToAspect(over, { width: OUT_WIDTH });
  assert.equal((await sharp(over).metadata()).width, OUT_WIDTH, 'an overshoot keeps its shape but still comes out at the output width');
});

test('a failed shot still puts the page back to the standard width', async () => {
  const fb = fakeBrowser();
  const sizes = [];
  const launch = fb.chromium.launch;
  fb.chromium.launch = async () => {
    const b = await launch(); const page = await (await b.newContext()).newPage();
    page.setViewportSize = async (v) => { sizes.push(v.width); };
    const shot = page.screenshot;
    page.screenshot = async (o) => { if (o.path.endsWith('scorecard.png')) throw new Error('boom'); return shot(o); };
    return { newContext: async () => ({ newPage: async () => page }), close: async () => {} };
  };
  const out = await captureShowImages('http://x', '/tmp/x-shots', { chromium: fb.chromium, log: () => {} });
  assert.deepEqual(out.map(o => o.name), ['reviews.png', 'audience.png']);
  // Every shot ends on the standard width, the failed first one included.
  assert.equal(sizes.filter(w => w === VIEWPORT.width).length >= 3, true);
});

test('balanceLastPage: no lonely last row behind a full page', () => {
  assert.deepEqual(balanceLastPage([[0, 1, 2], [3, 4, 5], [6]]), [[0, 1, 2], [3, 4], [5, 6]]);
  assert.deepEqual(balanceLastPage([[0, 1, 2], [3, 4]]), [[0, 1, 2], [3, 4]], 'off by one is left alone');
  assert.deepEqual(balanceLastPage([[0, 1, 2, 3], [4]]), [[0, 1, 2], [3, 4]]);
  assert.deepEqual(balanceLastPage([[0, 1]]), [[0, 1]]);
  assert.deepEqual(balanceLastPage([[0, 1, 2], [3, 4], [5]]).flat(), [0, 1, 2, 3, 4, 5], 'every row kept, in order');
});
