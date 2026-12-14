// BRO-9171: an SEC Form D names the producing company and is filed before opening, so the general figure rule
// never confirmed one (21 of 22 rejected Form D citations stated the figure). These pin the Form D rule.
import { createRequire } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const F = require('../../scripts/lib/sec-form-d-page');
const { createSourceVerifier, showTitleForms } = require('../../scripts/lib/commercial-source-verify');

const XSL = (issuer, offering, sold) => `<html><title>SEC FORM D</title><body>Name of Issuer ${issuer} Jurisdiction of Incorporation/Organization DELAWARE
 13. Offering and Sales Amounts Total Offering Amount $ ${offering} USD or Indefinite Total Amount Sold $ ${sold} USD
 Minimum investment accepted from any outside investor $ 25,000 USD</body></html>`;
const XML = (issuer, offering, sold, sig) => `<edgarSubmission><primaryIssuer><entityName>${issuer}</entityName></primaryIssuer>
 <offeringSalesAmounts><totalOfferingAmount>${offering}</totalOfferingAmount><totalAmountSold>${sold}</totalAmountSold></offeringSalesAmounts>
 <signatureDate>${sig}</signatureDate></edgarSubmission>`;
const xslUrl = 'https://www.sec.gov/Archives/edgar/data/2153516/000215351626000001/xslFormDX01/primary_doc.xml';
const xmlUrl = 'https://www.sec.gov/Archives/edgar/data/2037632/000203763224000001/primary_doc.xml';

test('reads issuer, CIK and filing year from both page shapes', () => {
  assert.equal(F.secIssuer(XSL('Paranormal Broadway Ltd Liability Co', '8,000,000', '7,910,000')), 'Paranormal Broadway Ltd Liability Co');
  assert.equal(F.secIssuer(XML('PR Musical LLC', 29500000, 0, '2024-09-18')), 'PR Musical LLC');
  assert.deepEqual(F.secFilingMeta(xslUrl), { cik: '2153516', filedYear: 2026 });
  assert.deepEqual(F.secFilingMeta(`https://web.archive.org/web/20261014225335id_/${xmlUrl}`), { cik: '2037632', filedYear: 2024 });
  assert.deepEqual(F.secFilingMeta('https://www.sec.gov/Archives/edgar/data/2106555/000210655526000001/0002106555-26-000001-index.htm'), { cik: '2106555', filedYear: 2026 });
});

test('only the offering and sold amounts count, never the minimum investment', () => {
  const page = XSL('Paranormal Broadway Ltd Liability Co', '8,000,000', '7,910,000');
  assert.deepEqual(F.formDAmounts(page).map((a) => a.amount), [8000000, 7910000]);
  const ctx = { url: xslUrl, titleForms: showTitleForms('Paranormal Activity'), year: '2026' };
  assert.equal(F.confirmFormD(25000, page, ctx).found, false);
  assert.equal(F.confirmFormD(8000000, page, ctx).found, true);
  assert.equal(F.confirmFormD(7910000, page, ctx).found, true);
});

test('the company name ties a filing to a show only through a distinctive title word', () => {
  const t = (s) => showTitleForms(s);
  assert.equal(F.issuerNamesShow('Paranormal Broadway Ltd Liability Co', t('Paranormal Activity')), true);
  assert.equal(F.issuerNamesShow('Gatsby Broadway LLC', t('The Great Gatsby')), true);
  assert.equal(F.issuerNamesShow('INTER ALIA BROADWAY Ltd LIABILITY Co', t('Inter Alia')), true);
  assert.equal(F.issuerNamesShow('PR Musical LLC', t('Purple Rain')), false);
  assert.equal(F.issuerNamesShow('Great Broadway Musical LLC', t('The Great Gatsby')), false, 'a generic shared word is not a link');
  assert.equal(F.issuerNamesShow('Little Dancer Broadway LLC', t('Little Shop of Horrors')), false);
});

test('a filing outside the production window, or by an unnamed company, does not confirm', () => {
  const page = XML('Gatsby Broadway LLC', 25000000, 0, '2024-03-14');
  const url = 'https://www.sec.gov/Archives/edgar/data/2015566/000201556624000001/primary_doc.xml';
  assert.equal(F.confirmFormD(25000000, page, { url, titleForms: showTitleForms('The Great Gatsby'), year: '2024' }).found, true);
  assert.equal(F.confirmFormD(25000000, page, { url, titleForms: showTitleForms('The Great Gatsby'), year: '2030' }).found, false, 'a 2024 filing is not a 2030 revival');
  const pr = F.confirmFormD(29500000, XML('PR Musical LLC', 29500000, 0, '2024-09-18'), { url: xmlUrl, titleForms: showTitleForms('Purple Rain'), year: '2026', showId: 'purple-rain' });
  assert.equal(pr.found, false);
  assert.equal(pr.unlinked, true);
  const linked = F.confirmFormD(29500000, XML('PR Musical LLC', 29500000, 0, '2024-09-18'), { url: xmlUrl, titleForms: showTitleForms('Purple Rain'), year: '2026', showId: 'purple-rain', linkedCiks: { 2037632: 'purple-rain' } });
  assert.equal(linked.found, true);
  assert.equal(linked.linkedBy, 'link');
});

test('a code-named company is linked only by a page naming it next to the show', () => {
  const forms = showTitleForms('Wanted');
  assert.equal(F.pageLinksIssuerToShow('<p>Equity audition: WANTED - Make Way Broadway LLC.</p>', 'Make Way Broadway Ltd Liability Co', forms), true);
  assert.equal(F.pageLinksIssuerToShow('<p>Make Way Broadway LLC.</p>' + ' filler'.repeat(400) + '<p>Wanted</p>', 'Make Way Broadway Ltd Liability Co', forms), false);
  assert.equal(F.pageLinksIssuerToShow('<p>Wanted, by PR LLC</p>', 'PR LLC', forms), false, 'a two-letter core name is too thin');
});

test('the verifier confirms a Form D by name, by a cited linking page, and refuses an unlinked code name', async () => {
  const pages = {
    [xslUrl]: XSL('Paranormal Broadway Ltd Liability Co', '8,000,000', '7,910,000'),
    [xmlUrl]: XML('Make Way Broadway Ltd Liability Co', 20500000, 0, '2024-06-18'),
    'https://www.broadwayworld.com/equity-audition/WANTED-Make-Way-Broadway-LLC': '<h1>WANTED - Make Way Broadway LLC</h1>' + ' Equity principal auditions.'.repeat(80),
    'https://www.broadwayworld.com/other': '<h1>Unrelated</h1>' + ' text'.repeat(400),
  };
  const verify = createSourceVerifier({ fetchPage: async (u) => ({ content: pages[u] || '' }), secIssuerLinks: {} });
  const sec = (url) => ({ type: 'sec', url });
  const para = await verify({ capitalization: 8000000, sources: [sec(xslUrl)] }, { title: 'Paranormal Activity', slug: 'paranormal-activity', openingDate: '2026-08-25' });
  assert.equal(para.capitalization.linkedBy, 'name');
  const wanted = { title: 'Wanted', slug: 'wanted', openingDate: '2026-04-01' };
  const unlinked = await verify({ capitalization: 20500000, sources: [sec(xmlUrl), { type: 'trade', url: 'https://www.broadwayworld.com/other' }] }, wanted);
  assert.equal(unlinked.capitalization, undefined, 'a code-named company with no linking page stays unconfirmed');
  const viaPage = await createSourceVerifier({ fetchPage: async (u) => ({ content: pages[u] || '' }), secIssuerLinks: {} })(
    { capitalization: 20500000, sources: [sec(xmlUrl), { type: 'trade', url: 'https://www.broadwayworld.com/equity-audition/WANTED-Make-Way-Broadway-LLC' }] }, wanted);
  assert.equal(viaPage.capitalization.linkedBy, 'page');
  assert.match(viaPage.capitalization.quote, /Make Way Broadway/);
  assert.equal(viaPage.capitalization.source.url, xmlUrl);
});
