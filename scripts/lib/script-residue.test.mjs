// BRO-9639: page JavaScript / CSS saved as review text. Synthetic fixtures only (no real review text).
// Requires the real functions; reverting stripScriptResidue's wiring in stripTrailingJunk fails the last tests.
import { test } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { stripScriptResidue, countScriptMarkers, stripMetroWeeklyTail, findCssRanges } = require('./script-residue.js');
const { stripTrailingJunk } = require('./text-cleaning.js');
const { detectScriptResidue, isGarbageContent } = require('./content-quality.js');

const PROSE = [
  'The made-up company opens its season with a brisk, funny staging of an invented opera.',
  'The singers fill the hall easily, and the conductor keeps the orchestra light on its feet.',
  'The second act drags a little, though the closing duet lands cleanly and earns its ovation.',
];
const REVIEW = PROSE.join('\n\n');
const INFO = 'The Invented Opera runs through Nov. 1 at the Made-Up Hall, 1 Main St. Call 555-0100 or visit example.org .';
const FORM_SCRIPT = [
  "]*>/gi, ' ') .replace(blockWrapperRegex, '') : program.requiredTemplate.replace(divRegex, '');",
  "const legalTextElement = document.createElement('p'); legalTextElement.textContent = sanitizeHtml(program.legalText || '');",
  "var smsField = Object.values({\"EMAIL\":{\"name\":\"EMAIL\",\"label\":\"Email\"}}); window.dataLayer = window.dataLayer || [];",
  "function init(e) { if (!window.formReady) { document.addEventListener('DOMContentLoaded', function () { e.push(1); }); } }",
].join(' ').repeat(6);

test('countScriptMarkers is zero for prose and high for script', () => {
  assert.equal(countScriptMarkers(REVIEW), 0);
  assert.ok(countScriptMarkers(FORM_SCRIPT) >= 20);
});

test('a script paragraph is cut and the review around it stays', () => {
  const dirty = `${REVIEW}\n\n${FORM_SCRIPT}\n\n${INFO}`;
  const out = stripScriptResidue(dirty);
  assert.equal(countScriptMarkers(out), 0, out.slice(0, 200));
  assert.ok(out.includes(PROSE[0]) && out.includes(PROSE[2]) && out.includes('visit example.org'));
  assert.ok(out.length < dirty.length / 2);
});

test('script glued to the end of a prose line is cut at the code, prose before it stays', () => {
  const out = stripScriptResidue(`${PROSE[0]} ${PROSE[1]} Visit Example.com . { const bg = getComputedStyle(this.$el.parentElement).backgroundColor; const m = bg.match(/\\d+/g); if (m && m.length >= 3) { window.dataLayer.push(m); } }`);
  assert.ok(out.endsWith('Visit Example.com .'), out.slice(-60));
});

test('prose between two script blocks is kept (no cut-to-end)', () => {
  const dirty = `${PROSE[0]}\n\n${FORM_SCRIPT}\n\n${PROSE[1]}\n\n${PROSE[2]}`;
  const out = stripScriptResidue(dirty);
  assert.ok(out.includes(PROSE[1]) && out.includes(PROSE[2]));
  assert.equal(countScriptMarkers(out), 0);
});

test('clean prose, prose with parentheses and star ratings are returned untouched', () => {
  const t = `${REVIEW}\n\nThe Invented Opera (★★★★☆) runs through Nov. 1; tickets (from $40) are limited; call 555-0100.`;
  assert.equal(stripScriptResidue(t), t);
  assert.equal(stripScriptResidue('short'), 'short');
});

test('text that is script all the way down is left alone (never cut to nothing)', () => {
  assert.equal(stripScriptResidue(FORM_SCRIPT), FORM_SCRIPT);
});

test('Metro Weekly related-review tail after the closing info line is cut, footer line too', () => {
  const teaser = 'By Some Critic on October 24, 2026 @critic\n\nA made-up lead paragraph for a different show that the page lists as related.';
  const footer = 'Follow Us: Facebook Twitter Flipboard YouTube Instagram RSS News | RSS Scene';
  const dirty = `By A Critic on September 8, 2026 @critic\n\n${REVIEW}\n\n${INFO}\n\n${teaser}\n\n${FORM_SCRIPT}\n\n${footer}`;
  const out = stripScriptResidue(dirty);
  assert.ok(out.endsWith('visit example.org .'), out.slice(-80));
  assert.ok(!/Follow Us|different show|By Some Critic/.test(out));
  assert.equal(stripMetroWeeklyTail('no footer here, nothing to cut'), 'no footer here, nothing to cut');
});

test('a raw HTML dump is not cut (the article sits inside the tags)', () => {
  const html = '<div class="a"><p>' + 'Words inside a paragraph with markup. '.repeat(3) + '</p></div>'.repeat(1);
  const dump = (html + '<script>var x = window.y || document.z;</script>').repeat(40);
  assert.equal(stripScriptResidue(dump), dump);
});

test('stripTrailingJunk (every fetch and ingest path) removes the residue', () => {
  const out = stripTrailingJunk(`${REVIEW}\n\n${FORM_SCRIPT}\n\n${INFO}`);
  assert.equal(countScriptMarkers(out), 0);
  assert.ok(out.includes(PROSE[1]));
});

test('quality check: detectScriptResidue flags stored residue and says whether it can be cut', () => {
  const dirty = `${REVIEW}\n\n${FORM_SCRIPT}\n\n${INFO}`;
  const d = detectScriptResidue(dirty);
  assert.equal(d.detected, true);
  assert.equal(d.removable, true);
  assert.equal(detectScriptResidue(REVIEW).detected, false);
  const allCode = detectScriptResidue(FORM_SCRIPT);
  assert.equal(allCode.detected, true);
  assert.equal(allCode.removable, false);
});

test('quality check: a page of script with no article is garbage; a review with script around it is not', () => {
  assert.equal(isGarbageContent(FORM_SCRIPT).isGarbage, true);
  assert.equal(isGarbageContent(`${REVIEW}\n\n${REVIEW}\n\n${FORM_SCRIPT}\n\n${INFO}`).reason.includes('script'), false);
});

test('inline CSS rules (site style blocks, Word @font-face) are cut; prose with braces is not', () => {
  const css = '.css-12l7ehm-Container{width:100%;position:relative;} .css-7jz429-Credit{direction:var(--d);font-size:14px;line-height:1.4;} '
    + '@font-face {font-family:Arial; panose-1:2 11 6 4 2 2 2 2 2 4; mso-font-charset:0;} fontMetrics{cap-height:700px;ascent:800px;}';
  const dirty = `${css}\n\n${REVIEW}`;
  const out = stripScriptResidue(dirty);
  assert.ok(!/css-12l7ehm|font-face|fontMetrics/.test(out), out.slice(0, 120));
  assert.ok(out.includes(PROSE[1]));
  const braces = `${REVIEW} The set list reads {Opening: Overture; Finale: Reprise;} on the program, which is odd. ${REVIEW}`;
  assert.equal(stripScriptResidue(braces), braces);
});

test('a short ad-tag call split over several windows is cut as one', () => {
  const ad = "blogherads.adq.push(function () { blogherads .defineSlot( 'inlineoop', 'gpt-rslogo-140-article-dsk-tab-uid6' ) .setTargeting( 'pos', 'rslogo140' ) .setSubAdUnitPath(\"music\\/article\\/logo\") .addSize([[1,1]]) ; });";
  const out = stripScriptResidue(`Music ${ad} ${REVIEW}\n\n${ad}`);
  assert.equal(countScriptMarkers(out), 0);
  assert.ok(out.includes(PROSE[1]));
});

test('prose braces with word: value pairs are not CSS, and a real first sentence survives a nearby script block', () => {
  const ad = "blogherads.adq.push(function () { blogherads .defineSlot( 'a', 'b' ) .setTargeting( 'pos', 'x' ) ; });";
  const lede = 'The plot {setting: Paris} is thin and nobody in the audience cared much about it, which is a shame given how long the first act runs and how many characters wander through it without any obvious purpose.';
  const text = `${lede}\n\n${ad}\n\n${REVIEW}\n\n${ad}\n\n${ad}`;
  assert.deepEqual(findCssRanges(lede), []);
  const out = stripScriptResidue(text);
  assert.ok(out.includes('The plot {setting: Paris} is thin'), out.slice(0, 120));
  assert.equal(countScriptMarkers(out), 0);
});

// BRO-9650: CSS-only residue with fewer than 3 script markers (Word style blocks, WSJ emotion CSS).
const WORD_STYLE = '<!-- /* Font Definitions */ @font-face {font-family:"Cambria Math"; panose-1:2 4 5 3 5 4 6 3 2 4; mso-font-charset:0;} '
  + '/* Style Definitions */ p.MsoNormal, li.MsoNormal, div.MsoNormal {mso-style-unhide:no; mso-style-qformat:yes; margin:0in; font-size:12.0pt;} '
  + 'table.MsoNormalTable {mso-style-name:"Table Normal"; mso-tstyle-rowband-size:0; mso-para-margin:0in;} -->';
const WSJ_CSS = 'style[data-emotion]{display:none;} A Made-Up Caption Photo: Someone.css-1akm6h5-Paragraph{color:var(--primary-text-color);direction:var(--article-direction);font-size:18px;}';

test('BRO-9650: a Word style block ahead of a review is cut (fewer than 3 markers)', () => {
  const out = stripScriptResidue(`${WORD_STYLE}\n\n${REVIEW}`);
  assert.equal(out, REVIEW);
});

test('BRO-9650: WSJ emotion CSS after a caption is cut, the caption stays', () => {
  const out = stripScriptResidue(`${WSJ_CSS}\n\n${REVIEW}`);
  assert.ok(!/css-1akm6h5|data-emotion|--primary-text-color/.test(out), out.slice(0, 120));
  assert.ok(out.includes('A Made-Up Caption') && out.includes(PROSE[1]));
});

test('BRO-9650: prose with an ordinary parenthetical or brace is untouched', () => {
  const prose = `${REVIEW}\n\nThe set (a {rotating} cube; half mirror) works well, and the score: bright, brisk, and loud.`;
  assert.equal(stripScriptResidue(prose), prose);
});

test('BRO-9650: prose with a CSS-shaped brace pair is untouched, a URL with ".css-" is not a selector', () => {
  const p1 = `${REVIEW}\n\nThe verdict:great {font-size: 12px; color: red;} stays as printed prose.`;
  assert.equal(stripScriptResidue(p1), p1);
  const p2 = `${REVIEW}\n\nSee example.com/a.css-foo{margin:0;padding:0;} for the program.`;
  assert.equal(stripScriptResidue(p2), p2);
});

test('BRO-9650: the glued caption word survives, and a prose mention of p.MsoNormal{...} is untouched', () => {
  const out = stripScriptResidue(`${WSJ_CSS}\n\n${REVIEW}`);
  assert.ok(out.includes('Photo: Someone'), out.slice(0, 80));
  const p = `${REVIEW}\n\nThe designer wrote p.MsoNormal{color:red; margin:0;} in the program.`;
  assert.equal(stripScriptResidue(p), p);
});

test('prose between two ad calls survives, a bare prose word before braces is not a selector, a capitalised lede is not a fragment', () => {
  const ad = "blogherads.adq.push(function () { blogherads .defineSlot( 'a', 'b' ) .setTargeting( 'pos', 'x' ) ; });";
  const verdict = 'The acting is magnificent, but the production itself is a complete failure.';
  const out = stripScriptResidue(`${ad} ${verdict} ${ad}\n\n${REVIEW}\n\n${ad}`);
  assert.ok(out.includes(verdict), 'one-sentence paragraph between ad calls kept');
  const css = findCssRanges('The program lists color {shade: black; font-size: 12px;} as a joke about its design in the long run.');
  assert.deepEqual(css, [], 'plain prose word + braces is not a CSS rule');
  const lede = 'Well, (the acting) is wonderful; (the production) is a complete disaster, despite the undeniable strength of its talented cast.';
  const out2 = stripScriptResidue(`${lede}\n\n${ad}\n\n${REVIEW}\n\n${ad}\n\n${ad}`);
  assert.ok(out2.includes('is a complete disaster'), 'real opening verdict kept');
});

test('two leftover Word section rules at the head both go (BRO-10352)', () => {
  const prose = 'The revival at the Booth is a warm, precise evening that earns every laugh it gets from a happy crowd. '.repeat(2);
  const text = `div.WordSection1 { page: WordSection1; } div.WordSection2 { page: WordSection2; } --> ${prose}`;
  assert.equal(stripScriptResidue(text), prose);
});
