// BRO-9171: an SEC Form D names the producing company and is filed before opening, so the general figure rule
// never confirmed one (21 of 22 rejected Form D citations stated the figure). These pin the Form D rule, including
// the review findings: metadata from the page (never the URL), sold only when fully sold, no shared-word links,
// no generic company cores, no forum link pages, and a link page that fails to load is retried, not rejected.
import { createRequire } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const F = require('../../scripts/lib/sec-form-d-page');
const { createSourceVerifier, showTitleForms } = require('../../scripts/lib/commercial-source-verify');
const { applyFigureEvidence } = require('../../scripts/lib/commercial-apply-gate');
const { capitalizationBasisFromText } = require('../../scripts/lib/public-source-text');

// Rendered (xsl) page, the shape EDGAR serves: CIK after "CIK (Filer ID Number)", the date in the signature block.
const XSL = (issuer, offering, sold, { cik = '0002153516', sig = '2026-09-14', firstSale = '2026-09-01' } = {}) => `<html><title>SEC FORM D</title><body>
 Issuer's Identity CIK (Filer ID Number) Previous Names X None Entity Type ${cik} Corporation Limited Liability Company
 Name of Issuer ${issuer} Jurisdiction of Incorporation/Organization DELAWARE
 Filing X New Notice Date of First Sale ${firstSale} First Sale Yet to Occur
 13. Offering and Sales Amounts Total Offering Amount $ ${offering} USD or Indefinite Total Amount Sold $ ${sold} USD
 Minimum investment accepted from any outside investor $ 25,000 USD
 Issuer Signature Name of Signer Title Date ${issuer} Jane Producer Jane Producer Managing Member ${sig}</body></html>`;
const XML = (issuer, offering, sold, sig, cik = '0002037632') => `<edgarSubmission><primaryIssuer><cik>${cik}</cik><entityName>${issuer}</entityName></primaryIssuer>
 <offeringSalesAmounts><totalOfferingAmount>${offering}</totalOfferingAmount><totalAmountSold>${sold}</totalAmountSold></offeringSalesAmounts>
 <signatureDate>${sig}</signatureDate></edgarSubmission>`;
const xslUrl = 'https://www.sec.gov/Archives/edgar/data/2153516/000215351626000001/xslFormDX01/primary_doc.xml';
const xmlUrl = 'https://www.sec.gov/Archives/edgar/data/2037632/000203763224000001/primary_doc.xml';

test('reads issuer, CIK and filing year from the page, never from the URL', () => {
  assert.equal(F.secIssuer(XSL('Paranormal Broadway Ltd Liability Co', '8,000,000', '7,910,000')), 'Paranormal Broadway Ltd Liability Co');
  assert.equal(F.secIssuer(XML('PR Musical LLC', 29500000, 0, '2024-09-18')), 'PR Musical LLC');
  assert.deepEqual(F.secFilingMeta(xslUrl, XSL('X LLC', '1', '0')), { cik: '2153516', filedYear: 2026 });
  assert.deepEqual(F.secFilingMeta(xmlUrl, XML('X LLC', 1, 0, '2025-01-22')), { cik: '2037632', filedYear: 2025 }, 'the page says 2025; the URL says 24');
  assert.deepEqual(F.secFilingMeta(xslUrl, '<html>no filing here</html>'), { cik: null, filedYear: null }, 'a URL alone gives nothing');
  // No signature block: the date of first sale stands in.
  assert.equal(F.secFilingMeta(null, XSL('X LLC', '1', '0', { sig: '' , firstSale: '2023-05-02' }).replace(/Name of Signer[\s\S]*$/, '')).filedYear, 2023);
});

test('the offering amount always counts; the sold amount only once the offering is fully sold', () => {
  const ctx = { titleForms: showTitleForms('Paranormal Activity'), year: '2026' };
  const partial = XSL('Paranormal Broadway Ltd Liability Co', '8,000,000', '7,910,000');
  assert.equal(F.confirmFormD(25000, partial, ctx).found, false, 'a minimum investment is not a capitalization');
  const offer = F.confirmFormD(8000000, partial, ctx);
  assert.equal(offer.found, true);
  assert.equal(capitalizationBasisFromText(offer.quote), 'maximum');
  assert.equal(F.confirmFormD(7910000, partial, ctx).found, false, 'a partial raise is not the budget');
  const full = F.confirmFormD(8000000, XSL('Paranormal Broadway Ltd Liability Co', '8,000,000', '8,000,000'), ctx);
  assert.equal(full.found, true);
  assert.match(full.quote, /\$8,000,000 sold of a \$8,000,000 offering/);
  assert.equal(capitalizationBasisFromText(full.quote), 'sold');
});

test('the company name ties a filing to a show only through the title or a distinctive word plus a stage word', () => {
  const t = (s) => showTitleForms(s);
  assert.equal(F.issuerNamesShow('Paranormal Broadway Ltd Liability Co', t('Paranormal Activity')), true);
  assert.equal(F.issuerNamesShow('Gatsby Broadway LLC', t('The Great Gatsby')), true);
  assert.equal(F.issuerNamesShow('INTER ALIA BROADWAY Ltd LIABILITY Co', t('Inter Alia')), true);
  assert.equal(F.issuerNamesShow('PR Musical LLC', t('Purple Rain')), false);
  assert.equal(F.issuerNamesShow('Great Broadway Musical LLC', t('The Great Gatsby')), false, 'a generic shared word is not a link');
  assert.equal(F.issuerNamesShow('Little Dancer Broadway LLC', t('Little Shop of Horrors')), false);
  assert.equal(F.issuerNamesShow('Sweet Home Productions LLC', t('Sweet Charity')), false);
  assert.equal(F.issuerNamesShow('Water Street LLC', t('Water for Elephants')), false);
  assert.equal(F.issuerNamesShow('Future Partners LLC', t('Back to the Future')), false);
});

test('a filing outside the production window, or by an unnamed company, does not confirm', () => {
  const page = XML('Gatsby Broadway LLC', 25000000, 0, '2024-03-14', '0002015566');
  assert.equal(F.confirmFormD(25000000, page, { titleForms: showTitleForms('The Great Gatsby'), year: '2024' }).found, true);
  assert.equal(F.confirmFormD(25000000, page, { titleForms: showTitleForms('The Great Gatsby'), year: '2027' }).found, false, 'three years early is another production');
  assert.equal(F.confirmFormD(25000000, page, { titleForms: showTitleForms('The Great Gatsby'), year: '2022' }).found, false, 'two years late is another production');
  const pr = F.confirmFormD(29500000, XML('PR Musical LLC', 29500000, 0, '2024-09-18'), { titleForms: showTitleForms('Purple Rain'), year: '2026', showId: 'purple-rain' });
  assert.equal(pr.found, false);
  assert.equal(pr.unlinked, true);
  const linked = F.confirmFormD(29500000, XML('PR Musical LLC', 29500000, 0, '2024-09-18'), { titleForms: showTitleForms('Purple Rain'), year: '2026', showId: 'purple-rain', linkedCiks: { 2037632: 'purple-rain' } });
  assert.equal(linked.found, true);
  assert.equal(linked.linkedBy, 'link');
});

test('a code-named company is linked only by a page naming its distinctive name next to the show', () => {
  const forms = showTitleForms('Wanted');
  assert.equal(F.pageLinksIssuerToShow('<p>Equity audition: WANTED - Make Way Broadway LLC.</p>', 'Make Way Broadway Ltd Liability Co', forms), true);
  assert.equal(F.pageLinksIssuerToShow('<p>Make Way Broadway LLC.</p>' + ' filler'.repeat(60) + '<p>Wanted</p>', 'Make Way Broadway Ltd Liability Co', forms), false, 'too far apart');
  assert.equal(F.pageLinksIssuerToShow('<p>Wanted, by PR LLC</p>', 'PR LLC', forms), false, 'a two-letter core name is too thin');
  const musical = showTitleForms('Some Show');
  for (const generic of ['Broadway Ltd Liability Co', 'Broadway Musical LLC', 'Productions LLC']) {
    assert.equal(F.pageLinksIssuerToShow(`<p>Some Show, the new Broadway musical from ${generic}</p>`, generic, musical), false, generic);
  }
  assert.equal(F.isLinkPageHost('forum.broadwayworld.com'), false);
  assert.equal(F.isLinkPageHost('reddit.com'), false);
  assert.equal(F.isLinkPageHost('broadwayworld.com'), true);
});

const AUDITION = 'https://www.broadwayworld.com/equity-audition/WANTED-Make-Way-Broadway-LLC';
const wanted = { title: 'Wanted', slug: 'wanted', openingDate: '2026-04-01' };
const sec = (url) => ({ type: 'sec', url });
const basePages = {
  [xslUrl]: XSL('Paranormal Broadway Ltd Liability Co', '8,000,000', '7,910,000'),
  [xmlUrl]: XML('Make Way Broadway Ltd Liability Co', 20500000, 0, '2025-06-18'),
  [AUDITION]: '<h1>WANTED - Make Way Broadway LLC</h1>' + ' Equity principal auditions.'.repeat(80),
  'https://www.broadwayworld.com/other': '<h1>Unrelated</h1>' + ' text'.repeat(400),
  'https://forum.broadwayworld.com/thread': '<p>WANTED - Make Way Broadway LLC</p>' + ' chat'.repeat(400),
};
const verifier = (pages = basePages, opts = {}) => createSourceVerifier({
  fetchPage: async (u) => { if (pages[u] instanceof Error) throw pages[u]; return { content: pages[u] || '' }; },
  waybackLookup: async () => null, secIssuerLinks: {}, ...opts,
});

test('the verifier confirms a Form D by name, by a cited linking page, and refuses an unlinked code name', async () => {
  const para = await verifier()({ capitalization: 8000000, sources: [sec(xslUrl)] }, { title: 'Paranormal Activity', slug: 'paranormal-activity', openingDate: '2026-08-25' });
  assert.equal(para.capitalization.linkedBy, 'name');
  const unlinked = await verifier()({ capitalization: 20500000, sources: [sec(xmlUrl), { type: 'trade', url: 'https://www.broadwayworld.com/other' }] }, wanted);
  assert.equal(unlinked.capitalization, undefined, 'a code-named company with no linking page stays unconfirmed');
  assert.equal(unlinked.fetchFailed, undefined, 'a page that loaded and does not link is a real no');
  const forum = await verifier()({ capitalization: 20500000, sources: [sec(xmlUrl), { type: 'trade', url: 'https://forum.broadwayworld.com/thread' }] }, wanted);
  assert.equal(forum.capitalization, undefined, 'a forum post is not a link page');
  const viaPage = await verifier()({ capitalization: 20500000, sources: [sec(xmlUrl), { type: 'trade', url: AUDITION }] }, wanted);
  assert.equal(viaPage.capitalization.linkedBy, 'page');
  assert.equal(viaPage.capitalization.linkSource, AUDITION);
  assert.match(viaPage.capitalization.quote, /Make Way Broadway/);
  assert.equal(viaPage.capitalization.source.url, xmlUrl);
});

test('a link page that fails to load is retried, and the fetch cap defers only when nothing linked', async () => {
  const failing = await verifier({ ...basePages, [AUDITION]: new Error('403') })({ capitalization: 20500000, sources: [sec(xmlUrl), { type: 'trade', url: AUDITION }] }, wanted);
  assert.equal(failing.capitalization, undefined);
  assert.equal(failing.fetchFailed, true, 'an unread link page means retry, not reject');
  const capped = await verifier(basePages, { maxFetches: 1 })({ capitalization: 20500000, sources: [sec(xmlUrl), { type: 'trade', url: AUDITION }] }, wanted);
  assert.equal(capped.capped, true);
  const linkedThenCap = await verifier(basePages, { maxFetches: 2 })({ capitalization: 20500000, sources: [sec(xmlUrl), { type: 'trade', url: AUDITION }, { type: 'trade', url: 'https://www.broadwayworld.com/other' }] }, wanted);
  assert.equal(linkedThenCap.capitalization.linkedBy, 'page');
  assert.equal(linkedThenCap.capped, undefined, 'a confirmed figure is not held for an unread extra page');
});

test('the page that linked the company is kept on the record', async () => {
  const ev = await verifier()({ capitalization: 20500000, sources: [sec(xmlUrl), { type: 'trade', url: AUDITION }] }, wanted);
  const out = applyFigureEvidence({}, { capitalization: 20500000 }, ev);
  assert.equal(out.sources[0].url, xmlUrl);
  assert.equal(out.sources[1].url, AUDITION);
  assert.match(out.sources[1].excerpt, /Make Way Broadway/);
  assert.equal(out.capitalizationBasis, 'maximum');
});

test('an archive copy that reads as an unlinked filing is kept when the live copy is a block page', async () => {
  const pages = { [xmlUrl]: '<html>Request rate threshold exceeded</html>', [AUDITION]: basePages[AUDITION] };
  const snap = 'https://web.archive.org/web/20260101000000id_/' + xmlUrl;
  pages[snap] = XML('Make Way Broadway Ltd Liability Co', 20500000, 0, '2025-06-18');
  const verify = createSourceVerifier({
    fetchPage: async (u) => ({ content: pages[u] || '' }),
    waybackLookup: async () => ({ archived_snapshots: { closest: { available: true, status: '200', timestamp: '20260101000000' } } }),
  });
  const ev = await verify({ capitalization: 20500000, sources: [sec(xmlUrl), { type: 'trade', url: AUDITION }] }, wanted);
  assert.equal(ev.capitalization && ev.capitalization.linkedBy, 'page');
  assert.equal(ev.capitalization.verifiedVia, 'wayback');
});

test('the research claim check reads a pre-opening Form D before calling it another production', () => {
  const { classifyClaim } = require('../../scripts/lib/deep-research-claim-check');
  const show = { title: 'Inter Alia', openingDate: '2026-03-01' };
  const page = XSL('INTER ALIA BROADWAY Ltd LIABILITY Co', '7,000,000', '0', { sig: '2025-10-02' });
  const claim = { show: 'Inter Alia', field: 'capitalization', value: 7000000, reportedValue: '$7 million', source_url: xslUrl, quote: '' };
  assert.equal(classifyClaim(claim, page, show).verdict, 'confirmed');
  const partial = XSL('Make Way Broadway Ltd Liability Co', '20,500,000', '3,000,000', { sig: '2025-06-18' });
  const soldClaim = { ...claim, show: 'Wanted', value: 3000000, reportedValue: '$3 million' };
  assert.notEqual(classifyClaim(soldClaim, partial, { title: 'Wanted', openingDate: '2026-04-01' }).verdict, 'sec-issuer', 'a partial raise cannot be rescued by a link page');
});
