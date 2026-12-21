import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const {
  decideStamp, decidePartyVote, parsePartyReply, quoteOnShowPage, pageDocTitle, pagePlainText, ibdbProducerCredits,
  creditedName, grossThroughMonth, citedUrl, needsClaimVerification, DETECTED_BY,
} = require('../../scripts/lib/pending-claim-verify.js');
const { isAutoApplyableClaim, isTrustedClaimSource, PARTY_CONFIRMED } = require('../../scripts/lib/commercial-apply-gate.js');

// A producer's per-show portfolio page, shaped like the OFFSCRIPT pages that started this (BRO-9171).
const QUOTE = 'Recouped its Broadway capitalization, December 2026';
const filler = 'Running time about two hours with one intermission. '.repeat(12);
const showPage = (title, partners) => `<html><head><title>${title} on Broadway: Running Time &mdash; Example Theatricals</title></head>
<body><h1>${title}</h1><p>${filler}</p><p>Our role Producer</p><p>Recoupment ${QUOTE}</p>
<p>In partnership with ${partners}</p><p>Previous Another Show</p></body></html>`;
const PARA_HTML = showPage('Haunted House Play', 'Neil Gooding · 11:11 Experience · Erica Katzin');
const ODC_HTML = showPage('Desert Family Drama', 'Jamie deRoy · James Trezza');
const IBDB = (names) => `<html><body><h2>Production Staff</h2><p>Produced by ${names} Written by Someone</p></body></html>`;
const PARA_CREDITS = ibdbProducerCredits(IBDB('Ken Davenport , Crooked Letter Theatricals , Gooding Agrawal / An 11:11 Experience , Seaview'));
const ODC_CREDITS = ibdbProducerCredits(IBDB('ATG Productions , Bad Robot Live , deRoy / Trezza , Klausner / Hoffman'));

const vote = (model, partners, quote = QUOTE, verdict = PARTY_CONFIRMED, date = '2026-12') => ({ model, verdict: { verdict, partners, quote, date } });
const allYes = (partners) => ['claude', 'openai', 'gemini'].map((m) => vote(m, partners));
const base = (html, title, credits, extra = {}) => ({
  votes: allYes(['Example Theatricals', 'Neil Gooding', '11:11 Experience']), pageText: pagePlainText(html), docTitle: pageDocTitle(html),
  title, ibdbCredits: credits, gross: 15e6, capitalization: 8e6, recoupedDate: '2026-12', ...extra,
});

const row = {
  recouped: true, recoupedDate: '2026-12', confidence: 'medium',
  recoupedSource: 'Example Theatricals, a co-producer (undated): "Recouped its Broadway capitalization." https://example-producer.squarespace.com/portfolio/haunted-house-play',
};
const verdict = { recouped: true, productionMatch: 'exact', confidence: 'high', recoupedDate: '2026-12' };
const show = { id: 'haunted-house-play', slug: 'haunted-house-play', title: 'Haunted House Play', status: 'open', previewsStartDate: '2026-08-14', openingDate: '2026-08-25', category: 'broadway' };

test('the cited URL is pulled out of a prose recoupedSource, so the row is tried at all', () => {
  assert.equal(citedUrl(row), 'https://example-producer.squarespace.com/portfolio/haunted-house-play');
  assert.equal(needsClaimVerification(row), true);
});

test('a producer page passes: all models agree, quote on the show page, partner billed on IBDB, grosses plausible', () => {
  const r = decidePartyVote(base(PARA_HTML, 'Haunted House Play', PARA_CREDITS));
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.party, 'Neil Gooding');
  assert.equal(r.grossRatio, 1.88);
});

test('IBDB bills partnerships by surname: "Jamie deRoy" on the page matches "deRoy / Trezza"', () => {
  const r = decidePartyVote(base(ODC_HTML, 'Desert Family Drama', ODC_CREDITS, { votes: allYes(['Example Theatricals', 'Jamie deRoy', 'James Trezza']) }));
  assert.equal(r.ok, true, r.reason);
});

test('a company word alone never matches ("Example Theatricals" vs "Crooked Letter Theatricals")', () => {
  assert.equal(creditedName('Example Theatricals', ` ${'crooked letter theatricals'} `), false);
  const r = decidePartyVote(base(PARA_HTML, 'Haunted House Play', PARA_CREDITS, { votes: allYes(['Example Theatricals']) }));
  assert.equal(r.ok, false);
});

test('a partner name the models give that is not on the page does not count', () => {
  const r = decidePartyVote(base(ODC_HTML, 'Desert Family Drama', ODC_CREDITS, { votes: allYes(['ATG Productions Bad Robot', 'Klausner']) }));
  assert.equal(r.ok, false);
  assert.match(r.reason, /partner name/);
});

test('only one model naming the credited partner is not enough', () => {
  const votes = [vote('claude', ['Neil Gooding']), vote('openai', ['Example Theatricals']), vote('gemini', ['Example Theatricals'])];
  assert.equal(decidePartyVote(base(PARA_HTML, 'Haunted House Play', PARA_CREDITS, { votes })).ok, false);
});

test('fewer than two answering models, or any model saying no, holds the row', () => {
  const one = [vote('openai', ['Neil Gooding']), { model: 'claude', verdict: null }, { model: 'gemini', verdict: null }];
  assert.match(decidePartyVote(base(PARA_HTML, 'Haunted House Play', PARA_CREDITS, { votes: one })).reason, /only 1 model/);
  const split = [vote('claude', ['Neil Gooding']), vote('openai', ['Neil Gooding']), vote('gemini', ['Neil Gooding'], QUOTE, 'other-production')];
  assert.match(decidePartyVote(base(PARA_HTML, 'Haunted House Play', PARA_CREDITS, { votes: split })).reason, /other-production/);
});

test('a list page with the quote far from the title, and a quote not on the page, are held', () => {
  const list = `<html><head><title>Portfolio &mdash; Example Theatricals</title></head><body><p>Haunted House Play</p><p>${filler.repeat(2)}</p><p>Other Show ${QUOTE}</p><p>Neil Gooding 11:11 Experience</p></body></html>`;
  assert.equal(decidePartyVote(base(list, 'Haunted House Play', PARA_CREDITS)).ok, false);
  const fake = allYes(['Neil Gooding']).map((v) => ({ ...v, verdict: { ...v.verdict, quote: 'Recouped its full capitalization in record time' } }));
  assert.equal(decidePartyVote(base(PARA_HTML, 'Haunted House Play', PARA_CREDITS, { votes: fake })).ok, false);
});

test('a show page that states the quote twice (a multi-show page titled with one show) is held', () => {
  const twice = PARA_HTML.replace('<p>Previous Another Show</p>', `<p>${filler}</p><p>Another Show ${QUOTE}</p>`);
  assert.equal(quoteOnShowPage({ pageText: pagePlainText(twice), docTitle: pageDocTitle(twice), quote: QUOTE, title: 'Haunted House Play' }), false);
  assert.equal(quoteOnShowPage({ pageText: pagePlainText(PARA_HTML), docTitle: pageDocTitle(PARA_HTML), quote: QUOTE, title: 'Haunted House Play' }), true);
});

test('a failed or empty IBDB fetch, missing capitalization and low grosses all hold', () => {
  assert.match(decidePartyVote(base(PARA_HTML, 'Haunted House Play', ibdbProducerCredits(''))).reason, /IBDB/);
  assert.match(decidePartyVote(base(PARA_HTML, 'Haunted House Play', PARA_CREDITS, { capitalization: NaN })).reason, /capitalization/);
  assert.match(decidePartyVote(base(PARA_HTML, 'Haunted House Play', PARA_CREDITS, { gross: 9e6 })).reason, /under 1.5x/);
});

test('parsePartyReply reads the partners list and refuses unknown verdicts', () => {
  assert.deepEqual(parsePartyReply('x {"verdict":"party-confirmed","partners":["A B", 3, ""],"quote":"q"} y').partners, ['A B']);
  assert.equal(parsePartyReply('{"verdict":"yes","partners":[]}'), null);
});

test('grosses are summed through the end of the recoup month only', () => {
  const weeks = { '2026-11-29': { a: { gross: 1e6 } }, '2026-12-27': { a: { gross: 2e6 } }, '2027-01-03': { a: { gross: 5e6 } } };
  assert.equal(grossThroughMonth(weeks, 'a', '2026-12'), 3e6);
});

test('a party-voted stamp passes the real auto-apply gate; the trusted path is unchanged', () => {
  const party = decidePartyVote(base(PARA_HTML, 'Haunted House Play', PARA_CREDITS));
  const d = decideStamp(row, verdict, party);
  assert.equal(d.ok, true, d.reason);
  assert.equal(d.stamp.recoupedSource, citedUrl(row));
  assert.equal(d.stamp.sourceHost, 'example-producer.squarespace.com');
  assert.equal(d.stamp.claimVote.verdict, PARTY_CONFIRMED);
  assert.equal(isAutoApplyableClaim({ ...row, ...d.stamp }, [DETECTED_BY], show), true);
  const trade = { recouped: true, recoupedSource: 'https://www.playbill.com/article/x-recoups', recoupedDate: '2026-12' };
  assert.equal(decideStamp(trade, verdict).ok, true);
});

test('an untrusted host with no party vote, or a failed one, is never stamped', () => {
  assert.equal(decideStamp(row, verdict).ok, false);
  assert.equal(decideStamp(row, verdict, { ok: false, reason: 'x' }).ok, false);
});

test('a hand-written or partial claimVote does not get past the gate', () => {
  const party = decidePartyVote(base(PARA_HTML, 'Haunted House Play', PARA_CREDITS));
  const stamped = { ...row, ...decideStamp(row, verdict, party).stamp };
  assert.equal(isTrustedClaimSource(stamped), true);
  const forged = [
    { ...stamped, detectedBy: 'deep-research' },
    { ...stamped, claimVote: { ...stamped.claimVote, models: ['openai'] } },
    { ...stamped, claimVote: { ...stamped.claimVote, url: 'https://other-site.com/p' } },
    { ...stamped, claimVote: { ...stamped.claimVote, party: '' } },
    { ...stamped, claimVote: { ...stamped.claimVote, verdict: 'not-party' } },
    { ...stamped, claimVote: undefined },
  ];
  for (const f of forged) {
    assert.equal(isTrustedClaimSource(f), false);
    assert.equal(isAutoApplyableClaim(f, [DETECTED_BY, 'deep-research'], show), false);
  }
});

test('when the cited page pointed to its canonical address, the stamp and host checks use the page that was read', () => {
  const party = decidePartyVote(base(PARA_HTML, 'Haunted House Play', PARA_CREDITS));
  const d = decideStamp(row, verdict, party, { url: 'https://example-producer.com/portfolio/haunted-house-play' });
  assert.equal(d.ok, true, d.reason);
  assert.equal(d.stamp.sourceHost, 'example-producer.com');
  assert.equal(d.stamp.claimVote.url, 'https://example-producer.com/portfolio/haunted-house-play');
  assert.equal(d.stamp.claimVote.note, row.recoupedSource);
  assert.equal(isAutoApplyableClaim({ ...row, ...d.stamp }, [DETECTED_BY], show), true);
  // A page pointing at a trusted publisher is judged as that publisher's page, which needs no party vote.
  assert.equal(decideStamp(row, verdict, null, { url: 'https://www.playbill.com/article/x-recoups' }).ok, true);
});

test('a note written before the recoupment gets one dated update line; other notes are left alone', () => {
  const { noteRecoupmentReported } = require('../../scripts/lib/commercial-apply-gate.js');
  const e = { recouped: true, recoupedDate: '2026-12', notes: 'Closing February 2027. No weekly running cost or recoupment has been reported.' };
  noteRecoupmentReported(e, { claimVote: { verdict: PARTY_CONFIRMED } });
  assert.match(e.notes, /Update: a producer's own website reported that it recouped its Broadway capitalization \(December 2026\)\.$/);
  const once = e.notes;
  noteRecoupmentReported(e, { claimVote: { verdict: PARTY_CONFIRMED } });
  assert.equal(e.notes, once);
  const t = { recouped: true, recoupedDate: '2025-06', notes: 'Has not recouped.' };
  assert.match(noteRecoupmentReported(t, { sourceHost: 'playbill.com' }).notes, /Update: playbill\.com reported .*June 2025/);
  const fine = { recouped: true, recoupedDate: '2025-06', notes: 'A hit revival.' };
  assert.equal(noteRecoupmentReported(fine, {}).notes, 'A hit revival.');
});

test('surname billing: a partnership unit matches, a different person with the same surname does not', () => {
  const credits = ibdbProducerCredits(IBDB('Will Smith , deRoy / Trezza , Gooding Agrawal / An 11:11 Experience'));
  assert.equal(creditedName('Mark Smith', credits), false);
  assert.equal(creditedName('Will Smith', credits), true);
  assert.equal(creditedName('Jamie deRoy', credits), true);
  assert.equal(creditedName('Neil Gooding', credits), true);
  assert.equal(creditedName('Ankit Agrawal', credits), false);
  assert.equal(creditedName('Foo Holdings', ibdbProducerCredits(IBDB('Bar Holdings'))), false);
});

test('IBDB producer credits stop at the next credit heading', () => {
  const credits = ibdbProducerCredits(IBDB('Ken Davenport , Seaview Written by Jane Writerperson Directed by Sam Directorson'));
  assert.equal(creditedName('Jane Writerperson', credits), false);
  assert.equal(creditedName('Ken Davenport', credits), true);
});

test('a canonical address is followed only to an https public host', () => {
  const { publicHttpsUrl } = require('../../scripts/lib/pending-claim-verify.js');
  assert.equal(publicHttpsUrl('https://offscripttheatricals.com/portfolio/x'), true);
  for (const u of ['http://example.com/x', 'https://169.254.169.254/latest', 'https://localhost/x', 'https://[::1]/', 'https://intranet/x', 'https://db.internal/x', 'not a url']) assert.equal(publicHttpsUrl(u), false, u);
});

test('an out-of-range recoup month never writes "undefined" into notes', () => {
  const { noteRecoupmentReported } = require('../../scripts/lib/commercial-apply-gate.js');
  const e = { recouped: true, recoupedDate: '2026-13', notes: 'No recoupment has been reported.' };
  assert.equal(noteRecoupmentReported(e, {}).notes, 'No recoupment has been reported.');
});

test('every voter must read the same recoup month the classifier gave, and a year-only date is held', () => {
  const votes = [vote('claude', ['Neil Gooding']), vote('openai', ['Neil Gooding']), vote('gemini', ['Neil Gooding'], QUOTE, PARTY_CONFIRMED, '2026-06')];
  assert.match(decidePartyVote(base(PARA_HTML, 'Haunted House Play', PARA_CREDITS, { votes })).reason, /read the recoup month as 2026-06/);
  assert.match(decidePartyVote(base(PARA_HTML, 'Haunted House Play', PARA_CREDITS, { recoupedDate: '2026' })).reason, /no recoup month/);
});

test('too few model answers is retryable, a real disagreement is not', () => {
  const one = [vote('openai', ['Neil Gooding']), { model: 'claude', verdict: null }];
  assert.equal(decidePartyVote(base(PARA_HTML, 'Haunted House Play', PARA_CREDITS, { votes: one })).retryable, true);
  const no = [vote('claude', ['Neil Gooding']), vote('openai', ['Neil Gooding'], QUOTE, 'not-party')];
  assert.equal(decidePartyVote(base(PARA_HTML, 'Haunted House Play', PARA_CREDITS, { votes: no })).retryable, undefined);
});
