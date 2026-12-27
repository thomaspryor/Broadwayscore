// BRO-9314: real compactEmailHtml / clipCheck, no copied logic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compactEmailHtml, clipCheck, effectiveStyle, estimateDeliveredBytes, TRACKED_LINK_EXTRA_BYTES } from './compact-html.mjs';

const card = (i) => `<table bgcolor="#1a1a24" data-show-card="1" style="background:#1a1a24;border-radius:16px;margin-bottom:10px;">
    <tr><td style="padding:12px 6px 12px 10px;overflow-wrap:anywhere;">
      <span class="gp" style="display:inline-block;padding:2px 8px;margin-right:4px;background:rgba(1,2,3,.1);color:#a78bfa">PLAY</span> <b>Show ${i}</b>
    </td></tr></table>`;
const doc = (body) => `<!DOCTYPE html><html><head><style>
  .gp{display:inline-block}
</style></head><body>
<div style="font-size:14px;line-height:1.55;color:#d1d5db;">lede</div>
<!-- BODY_SECTIONS_START -->
${body}
</body></html>`;

test('hoists repeated styles to classes, keeps colours inline, shrinks the HTML', () => {
  const src = doc([1, 2, 3, 4].map(card).join('\n'));
  const out = compactEmailHtml(src);
  assert.ok(out.length < src.length * 0.85, `${out.length} vs ${src.length}`);
  assert.match(out, /<span class="gp z\w+" style="background:rgba\(1,2,3,\.1\);color:#a78bfa">/);
  assert.match(out, /<table class="z\w+" bgcolor="#1a1a24" data-show-card="1" style="background:#1a1a24">/);
  // generated rules sit at the end of the <style> block, after .gp
  assert.ok(out.indexOf('.gp{') < out.indexOf('.z0{') && out.indexOf('.z0{') < out.indexOf('</style>'));
  // nothing above the body marker is touched (the lede finder reads its inline style)
  assert.match(out, /<div style="font-size:14px;line-height:1\.55;color:#d1d5db;">lede<\/div>/);
  // a space between inline elements survives
  assert.match(out, /PLAY<\/span> <b>Show 1<\/b>/);
});

test('effectiveStyle sees a hoisted margin (pre-send pill check)', () => {
  const out = compactEmailHtml(doc([1, 2, 3].map(card).join('')));
  const pill = out.match(/<span class="gp[" ][^>]*>/)[0];
  assert.ok(!/style="[^"]*margin-right/.test(pill));
  assert.match(effectiveStyle(out, pill), /margin-right:4px/);
});

test('styles used fewer than 3 times, and !important ones, stay inline', () => {
  const src = doc(card(1) + card(2) + '<div style="display:none !important;max-height:0;overflow:hidden;">x</div>'.repeat(3));
  const out = compactEmailHtml(src);
  assert.match(out, /style="background:#1a1a24;border-radius:16px;margin-bottom:10px;"/);
  assert.match(out, /style="display:none !important"/);
});

test('no marker: whitespace only, no hoisting', () => {
  const src = '<style></style>\n    <p style="color:red;padding:1px 2px 3px 4px;margin:0">a</p>'.repeat(4);
  assert.ok(!compactEmailHtml(src).includes('class="z'));
});

test('clipCheck: hard over 102 KB of HTML, soft when tracked links push it over, quiet when small', () => {
  const pad = (n) => '<p>' + 'x'.repeat(n) + '</p>';
  assert.equal(clipCheck(pad(110 * 1024)).hard.length, 1);
  const links = '<a href="https://x.y/">a</a>'.repeat(100);
  const near = pad(100 * 1024 - links.length) + links;
  const c = clipCheck(near);
  assert.equal(c.hard.length, 0);
  assert.equal(c.soft.length, 1);
  assert.equal(c.deliveredBytes, c.htmlBytes + 100 * TRACKED_LINK_EXTRA_BYTES);
  const small = clipCheck(pad(10 * 1024));
  assert.deepEqual([small.hard.length, small.soft.length], [0, 0]);
  assert.equal(estimateDeliveredBytes('<a href="http://a">').links, 1);
});

test('NEWSLETTER_COMPACT_DISABLED=1 returns the HTML untouched (rollback switch)', () => {
  const src = doc([1, 2, 3].map(card).join('\n'));
  process.env.NEWSLETTER_COMPACT_DISABLED = '1';
  try { assert.equal(compactEmailHtml(src), src); } finally { delete process.env.NEWSLETTER_COMPACT_DISABLED; }
});

test('hoisted CSS stays inside the <style> budget; data: urls and single-quoted classes are safe', async () => {
  const { CSS_BUDGET_BYTES } = await import('./compact-html.mjs');
  const many = Array.from({ length: 400 }, (_, i) => `<p style="padding:${i}px 1px 2px 3px;margin:0 0 ${i}px 0;font-size:12px">a</p>`.repeat(3)).join('');
  const out = compactEmailHtml(doc(many));
  const css = out.slice(out.indexOf('<style>'), out.indexOf('</style>'));
  assert.ok(css.length <= CSS_BUDGET_BYTES, `${css.length}`);
  assert.ok(out.includes('style="padding:'), 'over-budget styles stay inline');
  const dataUrl = '<i style="background-image:url(data:image/png;base64,AAAA);width:10px;height:10px">x</i>'.repeat(3);
  assert.ok(compactEmailHtml(doc(dataUrl)).includes('url(data:image/png;base64,AAAA)'));
  const sq = `<b class='k' style="font-size:12px;padding:1px 2px 3px 4px">x</b>`.repeat(3);
  assert.match(compactEmailHtml(doc(sq)), /<b class="k z0">/);
});

test('clipCheck flags an oversized <style> block', () => {
  const c = clipCheck(`<style>${'a'.repeat(17 * 1024)}</style>`);
  assert.equal(c.soft.length, 1);
  assert.match(c.soft[0], /style> block/);
});

test('a </style> below the body marker never gets CSS spliced into the body', () => {
  const src = '<!-- BODY_SECTIONS_START -->' + '<p style="padding:1px 2px 3px 4px;margin:0;font-size:12px">x</p>'.repeat(3) + '<style>b{}</style>';
  const out = compactEmailHtml(src);
  assert.ok(!out.includes('.z0{'));
});
