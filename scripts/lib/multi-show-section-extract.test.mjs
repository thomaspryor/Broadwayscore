// LIVE-DATA-LANE: reads data/shows.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { skipUnlessData } from './core-data-present.mjs';
const require = createRequire(import.meta.url);
const { extractShowSection, findSectionHeadings, isolateMultiShowSection, isMultiShowPostUrl, isolateMultiShowSectionForShowId, isolatedSectionWriteFields } = require('./multi-show-section-extract.js');
const { stripVenueListingsTrailer, detectTruncationSignals } = require('./content-quality.js');

// Synthetic post mirroring the real interestedbystander shape (real text is private/copyrighted).
const POST =
  'An Ark (c) Rachel Louise BrownTheater: An Ark At the Shed If you have ever gone up the Vessel the view is surreal. ' +
  'The filmed play is written by A. Writer. An Ark (c) Marc J. FranklinAN ARK (THE HAPPENING): Start with the journey to your seat. ' +
  'Try/Step/Trip (c) The Living Word ProjectTheater: Try/Step/Trip Under the Radar at A.R.T. New York Theatres The title of the piece is a dance. ' +
  'Try/Step/Trip (c) The Living Word ProjectThe story, as told, is short. ' +
  'Pen Pals (c) Russ RowlandTheater: Pen Pals At Theatre at St. Clement’s It seems two strangers write letters. The end of pen pals.';

test('keeps only the target show section', () => {
  const r = extractShowSection(POST, 'Try/Step/Trip');
  assert.ok(r);
  assert.match(r.text, /^Try\/Step\/Trip \(c\)/);
  assert.match(r.text, /story, as told/);
  assert.doesNotMatch(r.text, /Vessel|Pen Pals At|two strangers/);
});

test('first and last sections cut correctly', () => {
  const first = extractShowSection(POST, 'An Ark');
  assert.match(first.text, /^An Ark \(c\) Rachel/);
  assert.doesNotMatch(first.text, /Try\/Step|Pen Pals/);
  const last = extractShowSection(POST, 'Pen Pals');
  assert.match(last.text, /^Pen Pals \(c\)/);
  assert.doesNotMatch(last.text, /Vessel|Living Word/);
  assert.equal(last.end, POST.length);
});

test('absent or non-multi-show returns null, never the whole post', () => {
  assert.equal(extractShowSection(POST, 'Stereophonic'), null);
  assert.equal(extractShowSection('Just one review (c) Someone Theater: Just one', 'Just one'), null);
  assert.equal(findSectionHeadings(POST).length, 3);
});

test('title that is a prefix of another does not match it', () => {
  const t = 'Pen (c) A BTheater: Pen Show one body text. Pen Pals (c) C DTheater: Pen Pals Show two body.';
  assert.match(extractShowSection(t, 'Pen Pals').text, /^Pen Pals/);
  assert.equal(extractShowSection(t, 'Pen Pals').text.includes('Show one'), false);
});

const BODY = 'The production is a triumph of design and performance, and it rewards close attention across its full running time. '.repeat(2);
test('trailing venue address classifies complete', () => {
  const t = BODY + 'Hayes Theater 240 West 44th Street New York, NY 10036';
  assert.ok(!detectTruncationSignals(t).signals.includes('no_ending_punctuation'));
  assert.equal(stripVenueListingsTrailer(t).endsWith('time.'), true);
});
test('listings trailer classifies complete', () => {
  const t = BODY + 'Listings and ticket information can be found here';
  assert.ok(!detectTruncationSignals(t).signals.includes('no_ending_punctuation'));
});
test('mid-sentence truncation before an address stays flagged', () => {
  const t = BODY + 'and then the second act begins with Hayes Theater 240 West 44th Street New York, NY 10036';
  assert.ok(detectTruncationSignals(t).signals.includes('no_ending_punctuation'));
});
test('genuinely unpunctuated ending stays flagged', () => {
  assert.ok(detectTruncationSignals(BODY + 'and the cast then moves on to').signals.includes('no_ending_punctuation'));
});

test('classifyContentTier: complete review + venue address trailer is not truncated', () => {
  const { classifyContentTier } = require('./content-quality.js');
  const prose = 'A wonderfully staged evening with sharp performances and a clear point of view about ambition and loss. '.repeat(30);
  for (const trailer of ['Hayes Theater 240 West 44th Street New York, NY 10036', 'Listings and ticket information can be found here']) {
    const r = classifyContentTier({ fullText: prose + trailer });
    assert.equal(r.contentTier, 'complete', trailer);
  }
});

test('accented show titles match whole, not shredded at the accent', () => {
  const t = 'Les Misérables (c) A BTheater: Les Misérables Body one text here. Pen Pals (c) C DTheater: Pen Pals Body two.';
  const r = extractShowSection(t, 'Les Miserables');
  assert.ok(r && /Body one/.test(r.text) && !/Body two/.test(r.text));
});

// Shared gate used by collect-review-texts.js AND ingest-review-from-url.js.
const IB_URL = 'https://theinterestedbystander.com/2026/03/01/an-ark-try-step-trip-pen-pals/';

test('isolateMultiShowSection: multi-show host keeps only the section', () => {
  const r = isolateMultiShowSection(IB_URL, POST, 'Pen Pals');
  assert.equal(r.action, 'isolated');
  assert.match(r.text, /^Pen Pals \(c\)/);
  assert.doesNotMatch(r.text, /Vessel|Try\/Step\/Trip Under/);
});

test('isolateMultiShowSection: section not found in a multi-section post refuses (stores nothing)', () => {
  const r = isolateMultiShowSection(IB_URL, POST, 'Stereophonic');
  assert.equal(r.action, 'refuse');
  assert.equal(r.text, null);
});

test('isolateMultiShowSection: a misspelled section heading matches only via an alias (BRO-4658 "Toera")', () => {
  const post = 'Punch (c) Matthew MurphyBroadway: Punch At the Samuel Friedman Theatre A play about a punch. ' +
    'Toera (c) Joan MarcusTheater: Toera At the WP Theater The debut play, Torera, is a family drama.';
  assert.equal(isolateMultiShowSection(IB_URL, post, 'Torera').action, 'refuse');
  const r = isolateMultiShowSection(IB_URL, post, 'Torera', ['Toera']);
  assert.equal(r.action, 'isolated');
  assert.match(r.text, /^Toera \(c\)/);
  assert.doesNotMatch(r.text, /Samuel Friedman/);
});

test('isolatedSectionWriteFields: an isolated section may share the post URL only with differently titled shows (BRO-4834)', { skip: skipUnlessData('data/shows.json') }, () => {
  const iso = isolateMultiShowSection(IB_URL, POST, 'Pen Pals');
  const other = 'the-invention-of-love-off-broadway-2026';
  assert.deepEqual(isolatedSectionWriteFields(iso, 'Pen Pals', [other]), { allowCrossShowUrl: true });
  // nobody else holds the URL: nothing to waive
  assert.deepEqual(isolatedSectionWriteFields(iso, 'Pen Pals', []), {});
  // a same-title sibling isolates the same section: Guard I still decides
  assert.deepEqual(isolatedSectionWriteFields(iso, 'The Invention of Love', [other]), {});
  // unknown holder show: no waiver
  assert.deepEqual(isolatedSectionWriteFields(iso, 'Pen Pals', ['no-such-show-1999']), {});
  // refused or non-multi-show text: no waiver
  assert.deepEqual(isolatedSectionWriteFields(isolateMultiShowSection(IB_URL, POST, 'Stereophonic'), 'Stereophonic', [other]), {});
  assert.deepEqual(isolatedSectionWriteFields(isolateMultiShowSection('https://example.com/r', POST, 'Pen Pals'), 'Pen Pals', [other]), {});
});

test('isolateMultiShowSection: single-section post on the host and other hosts pass text through', () => {
  const one = 'Giulia (c) PhotogTheater: Giulia At the Mint A whole review of one show.';
  assert.deepEqual(isolateMultiShowSection(IB_URL, one, 'Giulia'), { action: 'single-section', text: one });
  assert.deepEqual(isolateMultiShowSection('https://www.nytimes.com/x.html', POST, 'Pen Pals'), { action: 'not-multi-show', text: POST });
  assert.equal(isMultiShowPostUrl('https://www.theinterestedbystander.com/x'), true);
});

// The corpus spelling (69 review-texts files, all 20 reviews.json rows): www.interestedbystander.com.
test('isMultiShowPostUrl matches the real www.interestedbystander.com host', () => {
  assert.equal(isMultiShowPostUrl('https://www.interestedbystander.com/2024/04/stereophonic/'), true);
  assert.equal(isolateMultiShowSection('https://www.interestedbystander.com/2026/03/post/', POST, 'Pen Pals').action, 'isolated');
  assert.equal(isMultiShowPostUrl('https://notinterestedbystander.com/x'), false);
});

test('isolateMultiShowSectionForShowId looks the title up in shows.json (unknown id => refuse, never the whole post)', () => {
  const r = isolateMultiShowSectionForShowId('https://www.interestedbystander.com/p/', POST, 'no-such-show-id-9999');
  assert.equal(r.action, 'refuse');
  assert.equal(isolateMultiShowSectionForShowId('https://www.nytimes.com/x', POST, 'x').action, 'not-multi-show');
});

// Corpus sweep decision (scripts/isolate-multi-show-sections.js planIsolation).
const { planIsolation } = require('./multi-show-isolation-plan.js');
const SB_POST = 'DRAG (c) PhotogOff-Broadway: DRAG: The Musical At New World Stages A drag review. ' +
  'Sunset Blvd (c) Marc BrennerBroadway: Sunset Blvd At the St. James Theatre I have seen it. The end.';

test('planIsolation: whole post reduced to the section, CV whole-post verdict auto-cleared, rescore queued', { skip: skipUnlessData('data/shows.json') }, () => {
  const data = { url: 'https://www.interestedbystander.com/2024/11/capsule.html', fullText: SB_POST,
    wrongShow: true, wrongShowReason: 'CV-promoted: The scraped content reviews "DRAG: The Musical"',
    contentVerification: { wrongArticle: true } };
  const p = planIsolation(data, 'sunset-boulevard-2024', '2026-09-29T00:00:00.000Z');
  assert.ok(p && p.data);
  assert.match(p.data.fullText, /^Sunset Blvd \(c\)/);
  assert.doesNotMatch(p.data.fullText, /DRAG/);
  assert.equal(p.data.wrongShow, false);
  assert.ok(p.data.wrongShowAutoCleared);
  assert.equal(p.data.contentVerification.wrongArticle, false);
  assert.equal(p.data.contentVerification.staleWholePostVerdict, true);
  assert.equal(p.data.needsRescore, true);
  assert.deepEqual(p.clearedFlags, ['wrongShow']);
  // idempotent: the isolated section is a single-section text
  assert.equal(planIsolation(p.data, 'sunset-boulevard-2024', '2026-09-29T00:00:00.000Z'), null);
});

test('planIsolation: a human/other-reason wrongShow is left alone; other hosts untouched', { skip: skipUnlessData('data/shows.json') }, () => {
  const data = { url: 'https://www.interestedbystander.com/x.html', fullText: SB_POST, wrongShow: true, wrongShowReason: 'manual: wrong show' };
  const p = planIsolation(data, 'sunset-boulevard-2024', '2026-09-29T00:00:00.000Z');
  assert.equal(p.data.wrongShow, true);
  assert.equal(planIsolation({ url: 'https://www.nytimes.com/x', fullText: SB_POST }, 'sunset-boulevard-2024', 'x'), null);
});

// BRO-6742: files rejected on the whole post before isolation existed (empty
// fullText, or already one section) were never re-judged. every-brilliant-thing-2026
// was flagged on the "Giant" section; data-off-broadway-2026 kept its reason only in
// incompleteDetail; chess-2025's verdict came from 'Retroactive LLM verify'.
const { planRefetchedIsolation, needsRefetch } = require('./multi-show-isolation-plan.js');
const AT = '2026-11-01T00:00:00.000Z';
test('BRO-6742 planRefetchedIsolation: empty-text file judged on another section is cleared from the refetched post', { skip: skipUnlessData('data/shows.json') }, () => {
  const data = { url: 'https://www.interestedbystander.com/2024/11/capsule.html', fullText: '',
    wrongProduction: true, incompleteReason: 'wrong_content', incompleteDetail: 'CV-promoted: The scraped content reviews "DRAG: The Musical", not Sunset Blvd' };
  assert.equal(needsRefetch(data), true);
  const p = planRefetchedIsolation(data, 'sunset-boulevard-2024', SB_POST, AT);
  assert.ok(p);
  assert.match(p.data.fullText, /^Sunset Blvd \(c\)/);
  assert.equal(p.data.wrongProduction, false);
  assert.equal(p.data.multiShowRefetchedAt, AT);
  assert.equal(p.data.incompleteReason, undefined);
  assert.equal(p.data.needsRescore, true);
  const retro = { ...data, incompleteDetail: undefined, wrongProductionReason: "Retroactive LLM verify: a review of 'DRAG: The Musical' at New World Stages" };
  assert.deepEqual(planRefetchedIsolation(retro, 'sunset-boulevard-2024', SB_POST, AT).clearedFlags, ['wrongProduction']);
});

test('BRO-6742 planRefetchedIsolation: a verdict not naming another section, an unflagged file or a missing section leaves the file alone', () => {
  const base = { url: 'https://www.interestedbystander.com/x.html', fullText: '' };
  // prior-production verdict (gypsy-2003): names no other section of the post
  assert.equal(planRefetchedIsolation({ ...base, wrongProduction: true, incompleteDetail: 'Wrong production' }, 'sunset-boulevard-2024', SB_POST, AT), null);
  assert.equal(needsRefetch({ ...base }), false);
  assert.equal(needsRefetch({ ...base, url: 'https://www.nytimes.com/x', wrongShow: true }), false);
  // stored text is still the whole post: planIsolation handles it, not the refetch
  assert.equal(needsRefetch({ ...base, fullText: SB_POST, wrongShow: true }), false);
  // the show has no section in the post: refused, never another show's text
  assert.equal(planRefetchedIsolation({ ...base, wrongShow: true, wrongShowReason: 'CV-promoted: reviews "DRAG: The Musical"' }, 'hamilton-2015', SB_POST, AT), null);
});

test('BRO-6742 second opinion: the refetch path and fallback reasons clear only on a QUOTED other-section title', { skip: skipUnlessData('data/shows.json') }, () => {
  const base = { url: 'https://www.interestedbystander.com/x.html', fullText: '' };
  // cabaret-2024 shape: names words of another heading in passing, unquoted. Must stand.
  const loose = { ...base, wrongProduction: true, wrongProductionReason: 'CV-promoted: the review is about the drag the musical cast in London, not Broadway' };
  assert.equal(planRefetchedIsolation(loose, 'sunset-boulevard-2024', SB_POST, AT), null);
  // the same unquoted mention via the incompleteDetail fallback is not enough on the daily sweep either
  const fallback = { url: base.url, fullText: SB_POST, wrongProduction: true, incompleteDetail: 'CV-promoted: the review is about the drag the musical cast in London' };
  const p = planIsolation(fallback, 'sunset-boulevard-2024', AT);
  assert.ok(p && !p.refused);
  assert.deepEqual(p.clearedFlags, []);
  assert.equal(p.data.wrongProduction, true);
  // quoted title clears
  const quoted = { ...base, wrongShow: true, wrongShowReason: 'CV-promoted: The review is for “DRAG: The Musical” at New World Stages' };
  assert.deepEqual(planRefetchedIsolation(quoted, 'sunset-boulevard-2024', SB_POST, AT).clearedFlags, ['wrongShow']);
});

test('BRO-6742 quotedTitles reads straight, curly and single quotes, not apostrophes', () => {
  const { quotedTitles } = require('./multi-show-isolation-plan.js');
  assert.deepEqual(quotedTitles("a play called 'Initiative' at The Public, not 'Chess' on Broadway"), ['Initiative', 'Chess']);
  assert.deepEqual(quotedTitles('is for "The Other Place" at The Shed'), ['The Other Place']);
  assert.deepEqual(quotedTitles("reviewing Eddie Redmayne's West End Olivier-winning performance"), []);
});

// ---- BRO-6744: a rejection made on the whole post, text since cut to one section ----
{
  const { planIsolation } = (await import('node:module')).createRequire(import.meta.url)('./multi-show-isolation-plan.js');
  const { test: t2 } = await import('node:test');
  const assertMod = (await import('node:assert/strict')).default;
  const jesa = {
    url: 'https://www.interestedbystander.com/2026/03/theater-reviews-jesa-uniquely-focuses.html',
    fullText: 'Jesa (c) Joan Marcus Theater: Jesa At the Public Theater ' + 'A patient family drama. '.repeat(60),
    multiShowSectionIsolatedAt: '2026-09-29T22:55:53Z', rejectedAt: '2026-04-26T01:47:41Z', rejectedBy: 'ensemble-scoreability-check',
    rejectionReason: 'not_a_review', rejectionReasoning: 'claude: This is a multi-show roundup covering three different productions',
  };
  t2('stale whole-post rejection is cleared once the text is one section', () => {
    const plan = planIsolation(jesa, 'jesa-off-broadway-2026', '2026-11-01T00:00:00Z');
    assertMod.ok(plan && plan.clearedFlags.includes('rejection'));
    assertMod.equal(plan.data.rejectionReason, undefined);
    assertMod.ok(plan.data.needsRescoreReason || plan.data.rescoreFlaggedAt);
  });
  t2('rejections made after the cut, by a human, or not about a multi-show post stand', () => {
    const at = '2026-11-01T00:00:00Z';
    assertMod.equal(planIsolation({ ...jesa, rejectedAt: '2026-10-05T00:00:00Z' }, 'x', at), null);
    assertMod.equal(planIsolation({ ...jesa, rejectedBy: 'human-admin' }, 'x', at), null);
    assertMod.equal(planIsolation({ ...jesa, rejectionReasoning: 'claude: the text is cookie boilerplate' }, 'x', at), null);
    assertMod.equal(planIsolation({ ...jesa, humanReviewScore: 80 }, 'x', at), null);
  });
}
