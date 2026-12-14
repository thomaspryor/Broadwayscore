// BRO-9313 design pass: readable footers, follow updates with poster and score, plain wording.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// The follow-email header looks shows up by id (headerImageHtml): use an empty
// fixture so this test never reads live data (live-data-lane).
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([]));
const t = require('./email-templates.js');

// Every font-size and white-text alpha in a footer block.
function footerStyles(html) {
  const sizes = [...html.matchAll(/font-size:(\d+)px/g)].map((m) => Number(m[1]));
  const alphas = [...html.matchAll(/color:rgba\(255,255,255,([\d.]+)\)/g)].map((m) => Number(m[1]));
  return { sizes, alphas };
}

test('reader email footers are at least 13px and readable (white at 0.6+ on the dark background)', () => {
  const blocks = {
    follow: t.buildEmailHtml('Hamilton', [{ type: 'new-reviews', message: '3 new reviews added' }], 'https://broadwayscorecard.com/show/hamilton', 'hamilton', 'a@b.com', 'broadway'),
    broadcast: t.buildBroadcastOpeningNightHtml([{ showTitle: 'HOLE!', score: 83, reviewCount: 12, rave: 6, positive: 4, mixed: 2, negative: 0 }], null, 'broadway'),
  };
  for (const [name, html] of Object.entries(blocks)) {
    // The footer paragraph: from the last <p> before "You're receiving this" to the end of its link.
    const at = html.indexOf("You're receiving this");
    assert.ok(at > 0, `${name}: footer found`);
    const footer = html.slice(html.lastIndexOf('<p ', at), html.indexOf('</p>', at));
    const { sizes, alphas } = footerStyles(footer);
    assert.ok(sizes.length >= 1 && alphas.length >= 2, `${name}: footer styles read (${sizes}, ${alphas})`);
    for (const s of sizes) assert.ok(s >= 13, `${name}: ${s}px footer text`);
    for (const a of alphas) assert.ok(a >= 0.6, `${name}: white at ${a}`);
  }
});

test('follow update shows the poster and whole-number score badge, and plain lines with no underlines', () => {
  const html = t.buildEmailHtml('Downstate', [
    { type: 'score-change', message: 'Score changed: 82.4 → 86.6 (+4.2)' },
    { type: 'status-change', message: 'Status changed: previews → open' },
  ], 'https://broadwayscorecard.com/show/downstate', 'downstate', 'a@b.com', 'broadway', { imageUrl: 'https://broadwayscorecard.com/p.webp', score: 86.6 });
  assert.match(html, /<img src="https:\/\/broadwayscorecard\.com\/p\.webp"/);
  assert.match(html, /api\/newsletter-badge\?tier=gold&score=87&size=72/);
  assert.match(html, /Critic Score went from 82 to 87/);
  assert.match(html, /Now open/);
  assert.doesNotMatch(html, /→|82\.4|text-decoration:underline/);
  // No score: no badge, still renders.
  const bare = t.buildEmailHtml('X', [{ type: 'new-reviews', message: '3 new reviews added' }], 'https://x', 'x', 'a@b.com', 'broadway');
  assert.doesNotMatch(bare, /width:72px;height:72px/);
});

test('change wording: whole numbers, plain status words, other lines untouched', () => {
  assert.equal(t.tidyChangeMessage('Score changed: 72.35 → 74.1 (+1.75)'), 'Critic Score went from 72 to 74');
  assert.equal(t.tidyChangeMessage('Audience score changed: 80 → 86.5 (+6.5)'), 'Audience score went from 80 to 87');
  assert.equal(t.tidyChangeMessage('Status changed: open → closed'), 'Has closed');
  assert.equal(t.tidyChangeMessage('4 new reviews added'), '4 new reviews added');
});

test('sign-in code email is dark and branded, code only, readable', async () => {
  const fs = await import('node:fs');
  const html = fs.readFileSync(new URL('../../supabase/templates/sign-in-code.html', import.meta.url), 'utf8');
  assert.match(html, /#0f0f14/);
  assert.match(html, /\{\{ \.Token \}\}/);
  assert.doesNotMatch(html, /href=|ConfirmationURL/);
  for (const s of [...html.matchAll(/font-size:(\d+)px/g)].map((m) => Number(m[1]))) assert.ok(s >= 13, `${s}px`);
});
