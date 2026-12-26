// BRO-8626: WeekendNotes bodies are bare <br>-split text with no <p>/<article>/content class,
// so every generic fallback returned 0 chars and the review could never be ingested.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { extractArticleTextFromUrl, extractWeekendNotesBody, hasOutletExtractor, isExclusiveExtractorHost } = require('./article-extractor.js');

const prose = (lead) => `${lead} synthetic sentence about a touring musical, its cast and its staging. `.repeat(3).trim();

// Shape of weekendnotes.com (AU): byline div, then prose, then %city/#tag footer and the id-timestamp div.
const auPage = `<html><body><nav><a href="/">Home</a></nav>
<div class="w3-border w3-padding w3-margin-top" style="max-width: 800px;">
<h1>Show - Theatre Review</h1>
<p>
</p><div class="w3-margin-bottom">
Posted 2026-11-07 by
<a href="/melbourne/writer/1/"><b class="w3-text-blue">A Writer</b></a>
 &rArr; <a href="/melbourne/follow/1/"><b class="w3-text-blue">follow</b></a>
</div>${prose('First <i>para</i>')}
<br>

<br>
${prose('Second para')}
<br>

<br>
 <a href="https://www.weekendnotes.com/melbourne/">%wnmelbourne</a> <br>
 <a href="https://www.weekendnotes.com/melbourne/theatre-shows/">#theatre_shows</a>
<br>
 <div class="w3-margin-top w3-small">1 - 2026-11-06 14:10:54</div>
</div>
<div class="w3-margin-top"><a href="/other/"><b>Unrelated listing</b></a><p>Related teaser paragraph that is long enough to look like prose to a fallback.</p></div>
</body></html>`;

// Shape of weekendnotes.co.uk: <h3> run dates, image block mid-body, RATING glyph line, !date tag line.
const ukPage = `<html><body><div class="w3-margin-bottom">Posted 2019-02-25 by <a href="/x/writer/2/"><b>B Writer</b></a></div><h3>Thu 14 Feb 2019 - Sat 31 Aug 2019</h3>${prose('Opening para')} <br> <br> <div class=""><a href="https://images.example/x.jpg"><img class="w3-image" src="https://images.example/x.jpg"></a> <div><i>Photo caption</i></div> </div> <br> <br> ${prose('Closing para')}<br><br>
RATING: &amp; <a href="https://www.weekendnotes.co.uk/x/9733/">#9733</a> ;<br>
 <a href="https://www.weekendnotes.co.uk/x/theatre/">#theatre</a> -reviews<br>
 !date 14/02/2019 -- 31/08/2019<br>
 <a href="https://www.weekendnotes.co.uk/x/">%wnx</a> <br>
 <div class="w3-margin-top w3-small">69791 - 2023-01-26 01:42:16</div></div></body></html>`;

test('AU page: extracts the <br>-split prose and nothing else', () => {
  const t = extractArticleTextFromUrl(auPage, 'https://www.weekendnotes.com/show-theatre-review/');
  assert.ok(t, 'expected text, got null (the BRO-8626 0-char failure)');
  assert.match(t, /^First para synthetic/);
  assert.match(t, /Second para/);
  assert.equal(t.split('\n\n').length, 2);
  assert.doesNotMatch(t, /Posted|follow|%wn|#theatre|Unrelated|Related teaser|Home|<\w/);
});

test('UK page: drops run-dates h3, image caption and tag footer; keeps the star rating', () => {
  const t = extractArticleTextFromUrl(ukPage, 'https://www.weekendnotes.co.uk/x-review/');
  assert.match(t, /^Opening para/);
  assert.match(t, /Closing para[^]*staging\.\n\nRating: 1\/1 stars$/);
  assert.doesNotMatch(t, /Feb 2019|Photo caption|RATING|-reviews|!date|%wn|#\d/);
});

test('star line counts filled (9733) vs empty (9734) stars', () => {
  const stars = '<a href="/x/9733/">#9733</a> ;&amp; '.repeat(4) + '<a href="/x/9734/">#9734</a> ;';
  const t = extractWeekendNotesBody(ukPage.replace(/RATING: &amp; <a[^]*?;<br>/, `RATING: &amp; ${stars}<br>`));
  assert.match(t, /Rating: 4\/5 stars$/);
});

test('an inline #tag link mid-review does not truncate the body (ship-check BRO-8626)', () => {
  const html = auPage.replace(/(<br>\s*<br>\s*)(Second para)/, '$1See <a href="/t/">#Fiddler</a> news.<br><br>$2');
  const t = extractWeekendNotesBody(html);
  assert.match(t, /#Fiddler news/);
  assert.match(t, /Second para/);
});

test('a w3-small photo credit mid-body is not taken for the footer', () => {
  const html = auPage.replace(/(<br>\s*<br>\s*)(Second para)/, '$1<div class="w3-small w3-margin-top">Photo: Jeff Busby</div><br>$2');
  assert.match(extractWeekendNotesBody(html), /Second para/);
});

test('WeekendNotes is an outlet + exclusive host (generic pass saved the cookie wall)', () => {
  for (const u of ['https://www.weekendnotes.com/a/', 'https://www.weekendnotes.co.uk/b/']) {
    assert.equal(hasOutletExtractor(u), true);
    assert.equal(isExclusiveExtractorHost(u), true);
  }
  assert.equal(isExclusiveExtractorHost('https://notweekendnotes.com/a/'), false);
});

test('returns null without the byline or footer anchors', () => {
  assert.equal(extractWeekendNotesBody(`<div>${prose('x')}</div>`), null);
  assert.equal(extractWeekendNotesBody(`<div class="w3-margin-bottom">Posted 2026-01-01 by <a>X</a></div>${prose('x')}`), null);
});

test('returns null when the body is too short to be a review', () => {
  assert.equal(extractWeekendNotesBody('<div class="w3-margin-bottom">Posted 2026-01-01 by X</div>Short.<div class="w3-margin-top w3-small">1</div>'), null);
});
