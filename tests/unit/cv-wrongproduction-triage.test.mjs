/**
 * BRO-7842: lifetime CV.wrongProduction triage.
 *
 * 1. Class guard: 9 of the 26 hits in the London Theatre / WhatsOnStage batch were
 *    WhatsOnStage reviews of the right show that the content verifier flagged
 *    because every captured WhatsOnStage page ends with a rotating site-wide promo
 *    headline about some other show ("... now officially open at the Tom Stoppard
 *    Theatre!") followed by the site's legal disclaimer. The verifier read the promo
 *    as the review's venue. stripWhatsOnStageFooter removes both, and the verifier
 *    applies it to its input only (saved text and scoring are unchanged).
 * 2. The handled classes the triage plans rely on: a written-up clear on the shipped
 *    file turns its flagged same-url copy into 'duplicate-not-shipped'.
 * 3. The plans themselves stay well formed (booleans only for the clear, and the
 *    genuine Bath review of Grace Pervades is never cleared).
 *
 * Text below is synthetic; no review text is stored in this public repo.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const { stripWhatsOnStageFooter, stripOutletTrailer } = require(path.join(ROOT, 'scripts/lib/trailer-signatures.js'));
const { handledReason } = require(path.join(ROOT, 'scripts/lib/opening-night-checks/cv-wrongproduction-unhandled.check.js'));

const DISCLAIMER = 'By providing information about entertainment and cultural events on this site, WhatsOnStage.com shall not be deemed to endorse, recommend, approve and/or guarantee such events, or any facts, views, advice and/or information contained therein. ©1999-2026 WhatsOnStage.com, Inc. All Rights Reserved. Privacy Policy & Terms of Use';
const PROMO = 'A different director’s West End revival is now officially open at the Example Theatre!';
const BODY = 'The production is staged with real care and the cast are sharp throughout. '.repeat(12) + 'It is a fine evening at the theatre.';

test('strips the WhatsOnStage disclaimer and the promo headline before it', () => {
  const out = stripWhatsOnStageFooter(`${BODY} ${PROMO} ${DISCLAIMER}`);
  assert.equal(out, BODY);
  assert.ok(!/Example Theatre/.test(out));
});

test('strips the disclaimer alone when no promo precedes it', () => {
  assert.equal(stripWhatsOnStageFooter(`${BODY} ${DISCLAIMER}`), BODY);
});

test('keeps a review that ends in an exclamation when nothing but a short body remains', () => {
  const short = 'A short capture that ends on a cheer. What a night!';
  // body before the "!" sentence is far under the minimum: keep the sentence
  assert.equal(stripWhatsOnStageFooter(`${'Word '.repeat(50)}${short} ${DISCLAIMER}`).endsWith('What a night!'), true);
});

test('text without the disclaimer is untouched', () => {
  const t = `${BODY} ${PROMO}`;
  assert.equal(stripWhatsOnStageFooter(t), t);
  assert.equal(stripWhatsOnStageFooter(''), '');
  assert.equal(stripWhatsOnStageFooter(null), null);
});

test('verifier-only: not registered for saved text or the scoring selector', () => {
  const t = `${BODY} ${PROMO} ${DISCLAIMER}`;
  assert.equal(stripOutletTrailer(t, 'whatsonstage'), t);
});

test('a long review whose own closing line ends in "!" keeps it', () => {
  const t = `${BODY} Go and see it, it is a joy to behold and the best night out of the year! ${DISCLAIMER}`;
  assert.ok(stripWhatsOnStageFooter(t).endsWith('best night out of the year!'));
});

test('a review closing line without punctuation and no promo wording is kept', () => {
  const t = `${BODY} Although the play is baggy this is a valuable chance to see it ${DISCLAIMER}`;
  assert.ok(stripWhatsOnStageFooter(t).endsWith('valuable chance to see it'));
});

test('unpunctuated promo headlines, two in a row, and the newsletter line all go', () => {
  const t = `${BODY} Performances begin at the Example Playhouse in February The hit show is heading down the river after its Example Theatre debut Stay updated with the latest productions, exclusive interviews, and behind-the-scenes insights. ${DISCLAIMER}`;
  assert.equal(stripWhatsOnStageFooter(t), BODY);
  const two = `${BODY} One revival is now officially open at the Alpha Theatre! Another production transfers to the Beta Theatre! ${DISCLAIMER}`;
  assert.equal(stripWhatsOnStageFooter(two), BODY);
});

test('a disclaimer with a long tail after it is still stripped', () => {
  assert.equal(stripWhatsOnStageFooter(`${BODY} ${PROMO} ${DISCLAIMER} ${'Footer link '.repeat(150)}`), BODY);
});

test('content verifier applies the footer strip to its input', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts/lib/content-verifier.js'), 'utf8');
  assert.match(src, /scrapedText = stripWhatsOnStageFooter\(/);
});

test('a clear on the shipped file makes its flagged same-url copy a handled duplicate', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro7842-'));
  const show = { id: 'x-west-end-2023', title: 'Example Show', openingDate: '2023-06-22' };
  const target = { url: null, outletId: 'london-theatre', criticName: 'A Critic', wrongProductionManualClear: true };
  const copy = {
    url: 'https://example.com/r', outletId: 'london-theatre', criticName: 'A Critic', duplicateOf: 'london-theatre--a-critic.json',
    wrongProduction: true, publishDate: '2023-06-23',
    contentVerification: { wrongProduction: true, confidence: 'high', reasoning: 'x', issues: [] },
  };
  fs.writeFileSync(path.join(dir, 'london-theatre--a-critic.json'), JSON.stringify(target));
  fs.writeFileSync(path.join(dir, 'london-theatre--unknown.json'), JSON.stringify(copy));
  assert.equal(handledReason(copy, show, path.join(dir, 'london-theatre--unknown.json'), { exactShipped: true }), 'duplicate-not-shipped');
  // without the clear on the target, the copy's CV is the only check on the url: still a violation
  fs.writeFileSync(path.join(dir, 'london-theatre--a-critic.json'), JSON.stringify({ ...target, wrongProductionManualClear: undefined }));
  assert.equal(handledReason(copy, show, path.join(dir, 'london-theatre--unknown.json'), { exactShipped: true }), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('BRO-7842 triage plans are well formed and keep the genuine case excluded', () => {
  const plans = ['bro-7842.json', 'bro-7842-b.json'].map((f) => JSON.parse(fs.readFileSync(path.join(ROOT, 'data/pending-fixes', f), 'utf8')));
  const actions = plans.flatMap((p) => p.plan.actions);
  assert.equal(actions.length, 27);
  for (const a of actions) {
    assert.equal(a.type, 'review-field-edit');
    if (a.field === 'wrongProductionManualClear') assert.equal(a.newValue, true, a.file);
    else assert.equal(a.field, 'duplicateOf', a.file);
    assert.match(a.description, /^BRO-7842: /);
  }
  assert.ok(!actions.some((a) => a.file === 'grace-pervades-west-end-2026/whatsonstage--kris-hallett.json'));
});
