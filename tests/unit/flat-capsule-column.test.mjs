// BRO-9027: flat (single-line) column sections. Synthetic text; the real-data rows live in multi-show-column-scores.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isolateFlatColumnSection, flatSectionReport } = require('../../scripts/lib/column-section-extract.js');

const filler = (w, n) => Array.from({ length: n }, (_, i) => `${w}${i % 7}`).join(' ');
const prose = (n) => `${filler('lively', n)}.`;
const FOOT = (n) => `At Venue ${n}, 1 Main St. About 2 hours. venue${n}.org.`;
const LEAD = `Review by Someone NEW YORK — “The Fear of 13,” a play. The Fear of 13 grips. ${prose(150)} ${FOOT(0)}`;
const intro = 'Here’s a roundup of four more productions now on Broadway.';
const KNOWN = ['The Fear of 13', 'The Rocky Horror Show', 'Fallen Angels'];
const column = (proofSection) => [
  LEAD,
  proofSection,
  `‘The Rocky Horror Show’ The Rocky Horror Show revives. The Rocky Horror Show camps. ${prose(120)} ${FOOT(2)}`,
  `‘Fallen Angels’ Fallen Angels sparkles. Fallen Angels bubbles. ${prose(120)} ${FOOT(3)}`,
  `Closing capsule about nothing in particular. ${prose(60)} ${FOOT(4)}`,
].join(' ');

test('a one-word target is isolated when its own capsule prints it as a quoted title', () => {
  const sec = `${intro} ‘Proof’ “Proof,” David Auburn’s play, returns. ${prose(150)} ${FOOT(1)}`;
  const r = isolateFlatColumnSection(column(sec), 'Proof', { knownTitles: KNOWN });
  assert.equal(r.action, 'isolated');
  assert.equal(r.flat, true);
  assert.match(r.text, /returns/);
  assert.doesNotMatch(r.text, /Rocky Horror|Fallen Angels|Fear of 13/);
});

test('an unquoted everyday word never owns a section for a one-word title', () => {
  const sec = `${intro} The proof of the pudding is in the eating. ${prose(150)} ${FOOT(1)}`;
  const r = isolateFlatColumnSection(column(sec), 'Proof', { knownTitles: KNOWN });
  assert.equal(r.action, 'refuse');
  assert.equal(r.reason, 'show-not-found');
});

test('a long roundup lead-in does not push the owner out of the opening window', () => {
  const longIntro = `Here\u2019s a roundup of four more productions now on Broadway: ${filler('and', 75)} reviews of each.`;
  const sec = `${longIntro} ‘Fallen Angels’ Fallen Angels sparkles. Fallen Angels bubbles. ${prose(150)} ${FOOT(1)}`;
  const text = column(sec).replace(/‘Fallen Angels’ Fallen Angels sparkles\. Fallen Angels bubbles\. [^.]*\. At Venue 3[^.]*\. About 2 hours\. venue3\.org\./, `‘Gone’ ${prose(100)} ${FOOT(3)}`);
  const r = isolateFlatColumnSection(text, 'Fallen Angels', { knownTitles: KNOWN });
  assert.equal(r.action, 'isolated');
});

test('a capsule that names a sibling show in its opening window is still not owned (no regression)', () => {
  const sec = `${intro} ‘Proof’ “Proof,” unlike The Rocky Horror Show, returns. Proof grips. ${prose(150)} ${FOOT(1)}`;
  const r = isolateFlatColumnSection(column(sec), 'Proof', { knownTitles: KNOWN });
  assert.equal(r.action, 'refuse');
});

test('a lead review owns its section when a standfirst naming other shows precedes the dateline', () => {
  const stand = 'John Lithgow is Tony-worthy this week, and Fallen Angels and The Rocky Horror Show also open.';
  const lead = `${stand} Review by Someone NEW YORK — The seismic “The Fear of 13” revival returns. The Fear of 13 grips. ${prose(150)} ${FOOT(0)}`;
  const text = column(`${intro} ‘Proof’ “Proof,” returns. ${prose(120)} ${FOOT(1)}`).replace(LEAD, lead);
  const r = isolateFlatColumnSection(text, 'The Fear of 13', { knownTitles: KNOWN });
  assert.equal(r.action, 'isolated');
  assert.doesNotMatch(r.text, /Tony-worthy/);
});

test('a lead whose standfirst quotes another title is owned through the dateline on a single mention', () => {
  const stand = 'Elsewhere, the barnburner “Downstate” is the best new play.';
  const lead = `${stand} Review by Someone NEW YORK — It’s already clear that this “Fallen Angels” won’t please everyone. ${prose(150)} ${FOOT(0)}`;
  const text = column(`${intro} ‘Proof’ “Proof,” returns. ${prose(120)} ${FOOT(1)}`).replace(LEAD, lead).replace(/‘Fallen Angels’ Fallen Angels sparkles\. Fallen Angels bubbles\./, 'Other show.');
  const r = isolateFlatColumnSection(text, 'Fallen Angels', { knownTitles: KNOWN });
  assert.equal(r.action, 'isolated');
});

// Ship-check findings (two reviewers): contamination guards for the BRO-9027 widening.
test('a sibling one-word capsule that quotes phrases starting with the target word is not owned by the target', () => {
  const sec = `${intro} ‘Giant’ “Giant” returns. Critics say “Proof positive” and “Proof enough” of its pull. ${prose(150)} ${FOOT(1)}`;
  const r = isolateFlatColumnSection(column(sec), 'Proof', { knownTitles: [...KNOWN, 'Giant'] });
  assert.equal(r.action, 'refuse');
});

test('the dateline cut applies to the lead section only', () => {
  const sec = `‘Fallen Angels’ Fallen Angels dazzles. Fallen Angels bubbles. Review by Someone NEW YORK — ‘Proof’ “Proof,” and “Proof,” again. ${prose(150)} ${FOOT(1)}`;
  const r = isolateFlatColumnSection(column(sec), 'Proof', { knownTitles: KNOWN });
  assert.notEqual(r.action, 'isolated');
});

test('a roundup lead-in that names another show is not stripped', () => {
  const sec = `Here are reviews of Fallen Angels. ‘Proof’ “Proof,” returns, and “Proof,” again. ${prose(150)} ${FOOT(1)}`;
  const r = isolateFlatColumnSection(column(sec), 'Proof', { knownTitles: KNOWN });
  assert.notEqual(r.action, 'isolated');
});

test('a capitalized unquoted word and a quoted phrase starting with it never own a one-word-title section', () => {
  const sec = `${intro} Proof of the pudding is in the eating, and \u201cProof is elusive,\u201d says one critic. Proof of the pudding again. ${prose(150)} ${FOOT(1)}`;
  const r = isolateFlatColumnSection(column(sec), 'Proof', { knownTitles: KNOWN });
  assert.equal(r.action, 'refuse');
});

test('a roundup lead-in that runs on to a colon (no full stop before the first review) is still stripped', () => {
  const sec = `Here’s a roundup of four more productions now on Broadway, with ${filler('and', 75)} reviews of each: ‘Proof’ “Proof,” returns. ${prose(150)} ${FOOT(1)}`;
  const r = isolateFlatColumnSection(column(sec), 'Proof', { knownTitles: KNOWN });
  assert.equal(r.action, 'isolated');
});

test('BRO-9027: corpus sweep fetches a missing baseline sha on a shallow checkout', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../../scripts/flat-column-corpus-sweep.js', import.meta.url), 'utf8');
  assert.match(src, /'fetch'[^\n]*sha/, 'loadBaseline must git fetch the sha when git show fails');
});

// Ship-check round 2 (three reviewers): a bare comma or period after a quoted word is not a closing quote.
test('a quoted clause that merely starts with the target word and a comma is not a title mention', () => {
  const sec = `${intro} \u201cGiant\u201d returns. One critic: \u201cProof, however, is elusive.\u201d Another: \u201cProof. Nothing more.\u201d ${prose(150)} ${FOOT(1)}`;
  const r = isolateFlatColumnSection(column(sec), 'Proof', { knownTitles: [...KNOWN, 'Giant'] });
  assert.equal(r.action, 'refuse');
});

test('a genuinely quoted one-word title with a comma inside the quotes still counts', () => {
  const sec = `${intro} \u2018Proof\u2019 \u201cProof,\u201d returns. ${prose(150)} ${FOOT(1)}`;
  const r = isolateFlatColumnSection(column(sec), 'Proof', { knownTitles: KNOWN });
  assert.equal(r.action, 'isolated');
});

test('flatSectionReport defines one-word siblings the same way the isolator does', () => {
  const sec = `${intro} \u2018Giant\u2019 \u201cGiant\u201d returns. ${prose(150)} ${FOOT(1)}`;
  const rep = flatSectionReport(column(sec), 'Proof', { knownTitles: [...KNOWN, 'Giant'] });
  const hit = rep.sections.find((x) => Object.keys(x.counts).some((k) => /giant/i.test(k)));
  assert.ok(hit, 'the one-word sibling shows up in the report counts');
});
