// BRO-8633 class guard: markup-only star ratings beside the show's <h1>, for outlets with no own extractor.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { extractScore, extractTitleAdjacentStarAttr: adj } = require('./score-extractors.js');

const BODY = '<p>' + 'An evening of theatre with fine performances. '.repeat(20) + '</p>';

test('unknown outlet: title attr beside this show h1 is read (would have caught UKTW)', () => {
  const html = `<h1>The Silence and the Noise</h1><span class="stars" title="5 stars">5</span>${BODY}`;
  const r = extractScore(html, 'prose', 'some-new-outlet', 'The Silence and the Noise');
  assert.equal(r.normalizedScore, 100);
  assert.equal(r.source, 'title-adjacent-star-attr');
});

test('aria-label "4 out of 5 stars" and half stars', () => {
  assert.equal(extractScore(`<h1>Show A</h1><div aria-label="4 out of 5 stars"></div>${BODY}`, 'x', 'new-outlet', 'Show A').normalizedScore, 80);
  assert.equal(extractScore(`<h1>Show A</h1><div aria-label="Rated 3.5 out of 5 stars"></div>${BODY}`, 'x', 'new-outlet', 'Show A').normalizedScore, 70);
});

test('h1 naming another show, far-away stars, or no show title: abstain', () => {
  assert.equal(adj(`<h1>Other Show</h1><span title="5 stars"></span>${BODY}`, 'Show A'), null);
  assert.equal(adj(`<h1>Show A</h1>${BODY}<span title="5 stars"></span>`, 'Show A'), null);
  assert.equal(adj(`<h1>Show A</h1><span title="5 stars"></span>${BODY}`, ''), null);
});

test('two different ratings beside the title: abstain', () => {
  assert.equal(adj(`<h1>Show A</h1><span title="2 stars"></span><span title="5 stars"></span>${BODY}`, 'Show A'), null);
});

test('outlets that publish no critic rating are never read', () => {
  assert.equal(extractScore(`<h1>Show A</h1><span title="5 stars"></span>${BODY}`, 'x', 'london-theatre', 'Show A'), null);
});

test('labels that are not a bare critic rating are ignored', () => {
  assert.equal(adj(`<h1>Show A</h1><span title="5 star cast"></span>${BODY}`, 'Show A'), null);
  assert.equal(adj(`<h1>Show A</h1><div aria-label="4 stars from 120 audience members"></div>${BODY}`, 'Show A'), null);
  assert.equal(adj(`<h1>Show A</h1><div aria-label="4 out of 10 stars"></div>${BODY}`, 'Show A'), null);
});

test('two rating elements, even with equal values, abstain (critic + audience)', () => {
  assert.equal(adj(`<h1>Show A</h1><span title="4 stars"></span><span title="4 stars"></span>${BODY}`, 'Show A'), null);
});

test('stars inside a comment or script are not read', () => {
  assert.equal(adj(`<h1>Show A</h1><!-- <span title="5 stars"></span> -->${BODY}`, 'Show A'), null);
  assert.equal(adj(`<h1>Show A</h1><script>x='<span title="5 stars">'</script>${BODY}`, 'Show A'), null);
});

test('critic text stars that disagree with the markup: abstain, never take the markup', () => {
  const html = `<h1>Show A</h1><span title="5 stars"></span>${BODY}`;
  assert.equal(extractScore(html, 'A muddled night. ★★★☆☆ ' + 'x '.repeat(50), 'new-outlet', 'Show A'), null);
});
