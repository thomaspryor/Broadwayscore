/**
 * Tests for scripts/lib/printed-byline-conflict.js (BRO-6940).
 * Run: node --test scripts/lib/printed-byline-conflict.test.mjs
 *
 * Origin: Waiting for Lefty's NYSR review was credited to Frank Scheck while the article prints
 * "By Michael Sommers". Fixtures are invented text in the same layouts (no review copy in the repo).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  findPrintedBylineConflict,
  findPrintedKnownByline,
  findUnlistedPrintedByline,
  buildKnownCriticsIndex,
  knownCriticsForOutlet,
  sameCritic,
  isPlaceholderName,
  creditedCriticPrinted,
  NO_FILL_OUTLETS,
  decidePrintedByline,
  looksLikeListingHead,
  mergeCorpusCritics,
  isMastheadLabel,
  REJECTED_FILES,
  bylineContinuesList,
  authorsAgree,
  headNameIsNotTheWriter,
} = require('./printed-byline-conflict.js');

const FILLER = ' The company plays the old protest piece straight and the room responds to it with real heat from the first scene to the last.'.repeat(3);
const NYSR = ['Michael Sommers', 'Frank Scheck', 'David Finkle', 'Rob Weinert-Kendt'];

test('NYSR one-line header: "<date> <title> By X" re-credits the queried colleague (the Lefty case)', () => {
  const text = `11/02/26 Clifford Odets' Waiting for Lefty at Classic Stage Company By Michael Sommers ★★★★${FILLER}`;
  const hit = findPrintedBylineConflict({ criticName: 'Frank Scheck', fullText: text, knownCritics: NYSR });
  assert.deepEqual(hit, { printedName: 'Michael Sommers', kind: 'known' });
});

test('no conflict when the credited critic is the one printed', () => {
  const text = `11/02/26 Waiting for Lefty at Classic Stage Company By Michael Sommers${FILLER}`;
  assert.equal(findPrintedBylineConflict({ criticName: 'Michael Sommers', fullText: text, knownCritics: NYSR }), null);
});

test('no conflict when both critics are printed (co-review or footer credit)', () => {
  const text = `By Frank Scheck and Michael Sommers. A double bill.${FILLER}`;
  assert.equal(findPrintedBylineConflict({ criticName: 'Frank Scheck', fullText: text, knownCritics: NYSR }), null);
});

test('"Written by X" (Time Out) and "by\\n\\nX" (THR) layouts are bylines', () => {
  const timeOut = `Review Written by Andrzej Lukowski${FILLER}`;
  assert.equal(
    findPrintedBylineConflict({ criticName: 'Time Out', fullText: timeOut, knownCritics: ['Andrzej Lukowski', 'Tim Bano'] })?.printedName,
    'Andrzej Lukowski',
  );
  const thr = `Waiting for Lefty\n\nby\n\nFrank Scheck\n\nNov 3, 2026${FILLER}`;
  assert.equal(
    findPrintedBylineConflict({ criticName: 'Ben Brantley', fullText: thr, knownCritics: ['Frank Scheck', 'David Rooney'] })?.printedName,
    'Frank Scheck',
  );
});

test('prose that merely names a critic is not a byline', () => {
  const cases = [
    `Reviewed for the Observer by Clare Brennan, the revival lands softly.${FILLER}`,
    `A thoughtful aside ( reviewed by Frank Scheck ) closes the notice.${FILLER}`,
    `The adaptation, written by Michael Sommers decades ago, still plays.${FILLER}`,
    `Photo By Michael Sommers shows the cast in rehearsal.${FILLER}`,
  ];
  for (const text of cases) {
    assert.equal(
      findPrintedBylineConflict({ criticName: 'Someone Else', fullText: text, knownCritics: [...NYSR, 'Clare Brennan'] }),
      null,
      text.slice(0, 40),
    );
  }
});

test('single-word and placeholder credits never conflict (their absence proves nothing)', () => {
  const text = `By Michael Sommers${FILLER}`;
  assert.equal(findPrintedBylineConflict({ criticName: 'Kathryn', fullText: text, knownCritics: NYSR }), null);
  assert.equal(findPrintedBylineConflict({ criticName: 'Unknown', fullText: text, knownCritics: NYSR }), null);
  assert.equal(findPrintedBylineConflict({ criticName: '', fullText: text, knownCritics: NYSR }), null);
});

test('spelling variants of one critic are not conflicts', () => {
  assert.ok(sameCritic('Kathleen Foley', 'F. Kathleen Foley'));
  assert.ok(sameCritic('Brian Scott Lipton', 'Brian Scott'));
  assert.ok(sameCritic('Daniel Fienberg', 'Daniel Feinberg'));
  assert.ok(!sameCritic('Frank Scheck', 'Michael Sommers'));
  assert.ok(!sameCritic('Mark Kennedy', 'Mark Lawson'));
  const text = `By F. Kathleen Foley${FILLER}`;
  assert.equal(findPrintedBylineConflict({ criticName: 'Kathleen Foley', fullText: text, knownCritics: ['F. Kathleen Foley'] }), null);
});

test('masthead labels are never a re-credit target', () => {
  const text = `By THR Staff${FILLER}`;
  assert.equal(findPrintedBylineConflict({ criticName: 'Frank Scheck', fullText: text, knownCritics: ['THR Staff', 'David Rooney'] }), null);
});

test('only the head is read: a byline deep in the body does not count', () => {
  const text = `${'The staging is spare and the pacing brisk. '.repeat(40)} By Michael Sommers`;
  assert.equal(findPrintedBylineConflict({ criticName: 'Frank Scheck', fullText: text, knownCritics: NYSR }), null);
});

test('unnamed files fill from a printed known byline, only for known critics', () => {
  const text = `Review by Ron Fassler . . . On January 6, 1935, a series of entertainments${FILLER}`;
  assert.deepEqual(findPrintedKnownByline({ fullText: text, knownCritics: ['Ron Fassler', 'Frank Scheck'] }), { printedName: 'Ron Fassler', kind: 'known' });
  assert.equal(findPrintedKnownByline({ fullText: text, knownCritics: ['Frank Scheck'] }), null);
  assert.equal(findPrintedKnownByline({ fullText: 'short', knownCritics: ['Ron Fassler'] }), null);
});

test('an unlisted printed name is reported as unlisted, never as known', () => {
  const text = `By Jane Newcomer${FILLER}`;
  const hit = findUnlistedPrintedByline({ criticName: 'Frank Scheck', fullText: text, knownCritics: NYSR });
  if (hit) assert.equal(hit.kind, 'unlisted');
});

test('registry index: outlet -> defaultCritics, and the lookup helper', () => {
  const idx = buildKnownCriticsIndex({
    outlets: { nysr: { defaultCritics: ['Michael Sommers', 'Frank Scheck'] }, nyt: { defaultCritic: 'Jesse Green' } },
  });
  assert.deepEqual(knownCriticsForOutlet(idx, 'nysr').sort(), ['Frank Scheck', 'Michael Sommers']);
  assert.deepEqual(knownCriticsForOutlet(idx, 'nyt'), ['Jesse Green']);
  assert.deepEqual(knownCriticsForOutlet(idx, 'absent'), []);
  assert.deepEqual(knownCriticsForOutlet(null, 'nysr'), []);
});

test('placeholder detection and the no-fill outlet set', () => {
  for (const n of ['Unknown', 'unknown', '', null, undefined, 'Staff']) assert.ok(isPlaceholderName(n), String(n));
  assert.ok(!isPlaceholderName('Michael Sommers'));
  assert.ok(NO_FILL_OUTLETS.has('playbill') && NO_FILL_OUTLETS.has('broadwayworld'));
  assert.ok(creditedCriticPrinted('Michael Sommers', 'By Michael Sommers'));
});

test('listing and tag pages print several bylines and are never re-credited', () => {
  const listing = `Displaying all articles tagged: A Winter Revival theater review Dec. 4, 2025 A Revival Tries Something New. Plus a second show. By Sara Holdren bah humbug Oct. 23, 2025 A Star Reportedly in Talks. By Jennifer Zhan lists Dec. 5, 2024 A Monster Returns. By Fran Hoepfner${FILLER}`;
  const known = ['Sara Holdren', 'Jackson McHenry'];
  assert.ok(looksLikeListingHead(listing));
  assert.equal(findPrintedBylineConflict({ criticName: 'Jackson McHenry', fullText: listing, knownCritics: known }), null);
  assert.equal(findPrintedKnownByline({ fullText: listing, knownCritics: known }), null);
  assert.equal(decidePrintedByline({ criticName: 'Unknown', outletId: 'vulture', fullText: listing, knownCritics: known }), null);
  // one writer's tag page repeats the same byline once per teaser
  assert.ok(looksLikeListingHead(`First Title. Subtitle line. By Sara Holdren theater review Feb. 24, 2026 Second Title. Subtitle line. By Sara Holdren theater review Feb. 22, 2026${FILLER}`));
  // a single article head with one byline is not a listing
  assert.ok(!looksLikeListingHead(`Review. A Title. By Sara Holdren ${FILLER}`));
  assert.ok(!looksLikeListingHead(''));
});

test('decidePrintedByline skips excluded files (roundup, wrong show, duplicate)', () => {
  const text = `11/02/26 Waiting for Lefty at Classic Stage Company By Michael Sommers${FILLER}`;
  const base = { outletId: 'nysr', fullText: text, knownCritics: NYSR, criticName: 'Frank Scheck' };
  assert.deepEqual(decidePrintedByline(base), { printedName: 'Michael Sommers', unnamed: false });
  assert.equal(decidePrintedByline({ ...base, excluded: true }), null);
});

test('decidePrintedByline: the pipeline decision (conflict, fill, locked, no-fill outlet)', () => {
  const text = `11/02/26 Waiting for Lefty at Classic Stage Company By Michael Sommers${FILLER}`;
  const base = { outletId: 'nysr', fullText: text, knownCritics: NYSR };
  assert.deepEqual(decidePrintedByline({ ...base, criticName: 'Frank Scheck' }), { printedName: 'Michael Sommers', unnamed: false });
  assert.deepEqual(decidePrintedByline({ ...base, criticName: 'Unknown' }), { printedName: 'Michael Sommers', unnamed: true });
  assert.equal(decidePrintedByline({ ...base, criticName: 'Michael Sommers' }), null);
  assert.equal(decidePrintedByline({ ...base, criticName: 'Frank Scheck', locked: true }), null, 'a human-set credit is never overridden');
  assert.equal(decidePrintedByline({ ...base, criticName: 'Frank Scheck', knownCritics: [] }), null);
  assert.equal(decidePrintedByline({ ...base, criticName: 'Unknown', outletId: 'playbill' }), null, 'roundup outlets are never filled');
  assert.equal(decidePrintedByline({ ...base, criticName: 'Frank Scheck', fullText: '' }), null);
});

test('BRO-6947: corpus cache covers an outlet with no registry critics; decidePrintedByline uses it', () => {
  const registry = buildKnownCriticsIndex({ outlets: { nysr: { defaultCritics: ['Michael Sommers'] } } });
  const cache = { outlets: { 'theater-pizzazz': ['Jane Rivera', 'Unknown'], nysr: ['M. Sommers', 'Frank Scheck'] } };
  const idx = mergeCorpusCritics(registry, cache);
  // registry-less outlet gets the corpus critics (placeholders dropped)
  assert.deepEqual(knownCriticsForOutlet(idx, 'theater-pizzazz'), ['Jane Rivera']);
  // registry outlet keeps registry first, adds only critics that are not the same person
  const nysr = knownCriticsForOutlet(idx, 'nysr');
  assert.equal(nysr[0], 'Michael Sommers');
  assert.ok(nysr.includes('Frank Scheck'));
  assert.ok(!nysr.includes('M. Sommers'));
  // without the cache the registry-less outlet is untouched (the pre-fix behaviour)
  assert.equal(decidePrintedByline({ criticName: 'Unknown', outletId: 'theater-pizzazz', fullText: `By Jane Rivera${FILLER}`, knownCritics: knownCriticsForOutlet(registry, 'theater-pizzazz') }), null);
  const hit = decidePrintedByline({ criticName: 'Unknown', outletId: 'theater-pizzazz', fullText: `By Jane Rivera${FILLER}`, knownCritics: knownCriticsForOutlet(idx, 'theater-pizzazz') });
  assert.deepEqual(hit, { printedName: 'Jane Rivera', unnamed: true });
});

test('BRO-6947: mergeCorpusCritics tolerates a missing or malformed cache and does not mutate the registry index', () => {
  const registry = buildKnownCriticsIndex({ outlets: { nyt: { defaultCritic: 'Jesse Green' } } });
  for (const bad of [null, undefined, {}, { outlets: null }, { outlets: { nyt: 'oops' } }]) {
    assert.deepEqual(knownCriticsForOutlet(mergeCorpusCritics(registry, bad), 'nyt'), ['Jesse Green']);
  }
  mergeCorpusCritics(registry, { outlets: { nyt: ['Someone Else'] } });
  assert.deepEqual(knownCriticsForOutlet(registry, 'nyt'), ['Jesse Green']);
  assert.equal(mergeCorpusCritics(null, null).size, 0);
});

test('BRO-6947: corpus critics fill unnamed files only, never override a named credit', () => {
  const text = `By Jane Rivera${FILLER}`;
  assert.deepEqual(decidePrintedByline({ criticName: 'Unknown', outletId: 'x', fullText: text, knownCritics: [], corpusCritics: ['Jane Rivera'] }), { printedName: 'Jane Rivera', unnamed: true });
  assert.equal(decidePrintedByline({ criticName: 'Other Person', outletId: 'x', fullText: text, knownCritics: ['Other Person'], corpusCritics: ['Jane Rivera'] }), null);
});

test('BRO-6947: masthead labels in the corpus cache never fill a credit (cache read and direct corpusCritics)', () => {
  // The four labels the live cache held on 2026-11-08, and real critics it must keep.
  const labels = ['Contributing Writer', 'Reviewer Upload', 'Time Out', 'WhatsOnStage Reviewer', 'Condé Nast'];
  const people = ['Andrzej Lukowski', 'Carey Purcell', 'Carl Woodward', 'West End Wilma', 'Sarah Crompton', 'Jane Rivera'];
  for (const l of labels) assert.equal(isMastheadLabel(l), true, l);
  for (const p of people) assert.equal(isMastheadLabel(p), false, p);
  assert.equal(isMastheadLabel(undefined), false);
  const idx = mergeCorpusCritics(new Map(), { outlets: { whatsonstage: ['WhatsOnStage Reviewer', 'Sarah Crompton'], 'kc-studio': ['Contributing Writer'] } });
  assert.deepEqual(knownCriticsForOutlet(idx, 'whatsonstage'), ['Sarah Crompton']);
  assert.equal(idx.has('kc-studio'), false);
  const text = `By WhatsOnStage Reviewer${FILLER}`;
  assert.equal(decidePrintedByline({ criticName: 'Unknown', outletId: 'whatsonstage', fullText: text, knownCritics: [], corpusCritics: ['WhatsOnStage Reviewer'] }), null);
});

test('BRO-6947: human-rejected files are never re-credited', () => {
  assert.ok(REJECTED_FILES.length >= 2);
  const text = `By Jane Rivera${FILLER}`;
  assert.equal(decidePrintedByline({ criticName: 'Unknown', outletId: 'x', fullText: text, knownCritics: ['Jane Rivera'], relPath: REJECTED_FILES[0] }), null);
  assert.ok(decidePrintedByline({ criticName: 'Unknown', outletId: 'x', fullText: text, knownCritics: ['Jane Rivera'], relPath: 'ok/file.json' }));
});

test('BRO-6947: a multi-author byline list is not a verdict (Goings On roundup)', () => {
  const list = `By Hilton Als, Brian Seibert, Helen Shaw and Vinson Cunningham${FILLER}`;
  assert.ok(bylineContinuesList(list, 'Hilton Als'));
  assert.equal(findPrintedKnownByline({ fullText: list, knownCritics: ['Hilton Als'] }), null);
  assert.ok(!bylineContinuesList(`By Hilton Als${FILLER}`, 'Hilton Als'));
  assert.ok(findPrintedKnownByline({ fullText: `By Hilton Als${FILLER}`, knownCritics: ['Hilton Als'] }));
});

test('BRO-6947: a byline followed by a title, outlet or date is a single author, not a list', () => {
  for (const tail of [', Chief Theater Critic', ', Los Angeles Times', ', Theatre Critic', ', Posted Nov 3', ', USA TODAY NEW YORK', ' , Contributing Writer']) {
    const head = `By Jesse Green${tail}${FILLER}`;
    assert.ok(!bylineContinuesList(head, 'Jesse Green'), tail);
    assert.ok(findPrintedKnownByline({ fullText: head, knownCritics: ['Jesse Green'] }), tail);
  }
  assert.ok(bylineContinuesList(`By Jesse Green and Maya Phillips${FILLER}`, 'Jesse Green'));
  assert.ok(bylineContinuesList(`By Jesse Green, Maya Phillips, Helen Shaw${FILLER}`, 'Jesse Green'));
});

// BRO-10182: Theatre and Tonic heads every page with the account that posted it and signs off with the critic.
const TT = (critic) => `Annie at Kiln Theatre Review Reviews 27 Nov Written by Emmie Newitt The show looks back.${FILLER} ★★★★ Written by ${critic} for Theatre and Tonic, November 2026.`;

test('BRO-10182: the account that posted the page is never credited over the critic the page signs off with', () => {
  const ask = (fullText, criticName = 'Unknown') => decidePrintedByline({ criticName, outletId: 'theatreandtonic', fullText, knownCritics: ['Emmie Newitt'] });
  assert.equal(ask(TT('Annie')), null);
  assert.equal(ask(TT('Annie'), 'Annie Smith'), null);
  assert.equal(headNameIsNotTheWriter('theatreandtonic', TT('Annie'), 'Emmie Newitt'), true);
  // The critic really is that person, by full name or first name alone.
  assert.equal(ask(TT('Emmie Newitt')).printedName, 'Emmie Newitt');
  assert.equal(ask(TT('Emmie')).printedName, 'Emmie Newitt');
  // An outlet with no reader of its own is judged by the head credit, as before.
  assert.equal(decidePrintedByline({ criticName: 'Unknown', outletId: 'x', fullText: `By Jane Rivera${FILLER}`, knownCritics: ['Jane Rivera'] }).printedName, 'Jane Rivera');
});

test('BRO-10182: a credit is stored only when two or more models name the same person, and none disagrees', () => {
  assert.equal(authorsAgree('Steve Dinneen', ['Steve Dinneen', 'STEVE DINNEEN', null]), true);
  assert.equal(authorsAgree('Steve Dinneen', ['Steve Dinneen', null, null]), false);
  assert.equal(authorsAgree('Steve Dinneen', ['Steve Dinneen', 'Steve Dinneen', 'Adam Bloodworth']), false);
  assert.equal(authorsAgree('Ross It', ['Ross', 'Steven Ross']), false);
  assert.equal(authorsAgree('Steve Dinneen', []), false);
});

test('BRO-10182: the audit stops listing a name the daily job has already asked about', async () => {
  const { isActionable } = require('../audit-printed-byline-conflicts.js');
  const row = { kind: 'known', locked: false, excluded: false, destExists: false, settled: false };
  assert.equal(isActionable(row), true);
  for (const k of ['locked', 'excluded', 'destExists', 'settled']) assert.equal(isActionable({ ...row, [k]: true }), false, k);
  assert.equal(isActionable({ ...row, kind: 'unlisted' }), false);
});
