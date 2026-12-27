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

test("the show's official site links the company named in its legal text, far from the title (BRO-9171)", () => {
  // Shapes of the real pages (Dec 2026): the copyright footer, a sweepstakes terms page, a cookie notice.
  const filler = '<p>' + ' Tickets on sale now for the hit show.'.repeat(40) + '</p>';
  const site = (title, body) => `<html><head><title>${title}</title></head><body><h1>Home</h1>${filler}${body}</body></html>`;
  const celeb = showTitleForms('Celebrity Autobiography');
  const footer = '<ul><li>&#169; 2026 Can&#8217;t Make This Stuff Up, LLC. All Rights Reserved.</li></ul>';
  assert.equal(F.pageLinksIssuerToShow(site('Celebrity Autobiography | Official Broadway Site', footer), "Can't Make This Stuff Up LLC", celeb), true, 'footer copyright line, entities decoded');
  const life = showTitleForms("It's a Wonderful Life: A Live Radio Play");
  assert.equal(F.pageLinksIssuerToShow(site('It&#039;s a Wonderful Life: A Live Radio Play | Official Broadway Site', '<p>Sponsor, the Broadway production produced by Million Dollar Hot Dog Limited Liability Company located at 130 West 42nd Street.</p>'),
    'Million Dollar Hot Dog Ltd Liability Co', life), true, 'terms page, entity-encoded <title>');
  const amish = showTitleForms('The Amish Project');
  const cookie = '<p>SpotCo o/b/o Queen Oberon Limited Liability Company uses cookies for three main purposes.</p>';
  assert.equal(F.pageLinksIssuerToShow(site('The Amish Project | Official Broadway Site', cookie), 'Queen Oberon Ltd Liability Co', amish), true, 'cookie notice');
  // Not the show's official site: a reseller's "Official Tickets" title, no <title> at all, another show's site.
  assert.equal(F.pageLinksIssuerToShow(site('Official Tickets | The Amish Project on Broadway', cookie), 'Queen Oberon Ltd Liability Co', amish), false, 'reseller title');
  assert.equal(F.pageLinksIssuerToShow(`<html><body><h1>The Amish Project</h1>${filler}${cookie}</body></html>`, 'Queen Oberon Ltd Liability Co', amish), false, 'no <title>');
  assert.equal(F.pageLinksIssuerToShow(site('The Heart | Official Broadway Site', cookie), 'Queen Oberon Ltd Liability Co', amish), false, "another show's site");
  // On the official site, the company name must sit in legal text: prose, or a marker too far away, does not link.
  assert.equal(F.pageLinksIssuerToShow(site('Celebrity Autobiography | Official Broadway Site', "<p>We couldn&#8217;t make this stuff up!</p>"), "Can't Make This Stuff Up LLC", celeb), false, 'tagline prose');
  assert.equal(F.pageLinksIssuerToShow(site('The Amish Project | Official Broadway Site', '<p>All rights reserved.</p>' + ' word'.repeat(40) + '<p>Queen Oberon LLC</p>'), 'Queen Oberon Ltd Liability Co', amish), false, 'marker too far');
  assert.equal(F.pageLinksIssuerToShow(site('The Amish Project | Official Broadway Site', '<p>Queen Oberon LLC</p>'), 'Queen Oberon Ltd Liability Co', amish), false, 'the company name alone is no legal text');
  // Review findings: a short title form, a tour or West End site, another company's legal line, a marker after the name.
  const beaches = showTitleForms('Beaches: The Musical');
  assert.equal(F.pageLinksIssuerToShow(site('Beaches | Official Broadway Site', '<p>&#169; 2026 Bette Beach Productions LLC</p>'), 'Bette Beach Productions LLC', beaches), false, 'short form in <title>');
  assert.equal(F.pageLinksIssuerToShow(site('Beaches: The Musical | Official Broadway Site', '<p>&#169; 2026 Bette Beach Productions LLC</p>'), 'Bette Beach Productions LLC', beaches), true, 'full title links');
  assert.equal(F.pageLinksIssuerToShow(site('The Amish Project UK Tour | Official Broadway Site', cookie), 'Queen Oberon Ltd Liability Co', amish), false, 'tour site');
  assert.equal(F.pageLinksIssuerToShow(site('The Amish Project | Official Site', cookie), 'Queen Oberon Ltd Liability Co', amish), false, 'not "Official Broadway Site"');
  assert.equal(F.pageLinksIssuerToShow(site('The Amish Project | Official Broadway Site', '<p>&#169; 2026 The Shubert Organization. Advertising by Queen Oberon LLC</p>'), 'Queen Oberon Ltd Liability Co', amish), false, "another company's copyright line");
  assert.equal(F.pageLinksIssuerToShow(site('The Amish Project | Official Broadway Site', '<p>Queen Oberon LLC sponsors our copyright notice</p>'), 'Queen Oberon Ltd Liability Co', amish), false, 'marker after the name');
  assert.equal(F.pageLinksIssuerToShow(`<html><head><meta property = 'og:site_name' content='The Amish Project | Official Broadway Site'></head><body>${filler}${cookie}</body></html>`, 'Queen Oberon Ltd Liability Co', amish), true, 'og:site_name, single quotes, spaces');
  // Gemini review: footer items without full stops stay separate; a tour page keeping the site-wide og:site_name; a
  // document starting at <body>; another company's legal line joined by a comma.
  assert.equal(F.pageLinksIssuerToShow(site('The Amish Project | Official Broadway Site', '<ul><li>&#169; 2026 Shubert</li><li>Queen Oberon LLC</li></ul>'), 'Queen Oberon Ltd Liability Co', amish), false, 'separate footer items');
  assert.equal(F.pageLinksIssuerToShow(site('The Amish Project | Official Broadway Site', '<p>&#169; 2026 Shubert<br>Queen Oberon LLC</p>'), 'Queen Oberon Ltd Liability Co', amish), false, 'a <br> separates lines');
  assert.equal(F.pageLinksIssuerToShow(`<html><head><title>The Amish Project UK Tour</title><meta property="og:site_name" content="The Amish Project | Official Broadway Site"></head><body>${filler}${cookie}</body></html>`, 'Queen Oberon Ltd Liability Co', amish), false, 'tour page with the site-wide og:site_name');
  assert.equal(F.pageLinksIssuerToShow(`<body><h1>Fan page</h1><title>The Amish Project | Official Broadway Site</title>${filler}${cookie}</body>`, 'Queen Oberon Ltd Liability Co', amish), false, 'a page starting at <body> has no head');
  assert.equal(F.pageLinksIssuerToShow(site('The Amish Project | Official Broadway Site', '<p>&#169; 2026 The Shubert Organization, advertising by Queen Oberon LLC</p>'), 'Queen Oberon Ltd Liability Co', amish), false, "another company's line joined by a comma");
  assert.equal(F.pageLinksIssuerToShow(site('Celebrity Autobiography | Official Broadway Site', '<footer>Copyright &copy; 2026 Can&#8217;t Make This Stuff Up, LLC</footer>'), "Can't Make This Stuff Up LLC", celeb), true, 'Copyright (c) 2026 line');
  // The raw XML issuer is decoded the same way as the rendered page.
  assert.equal(F.secIssuer('<edgarSubmission><entityName>Can&#8217;t Make This Stuff Up LLC</entityName></edgarSubmission>'), 'Can\u2019t Make This Stuff Up LLC');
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
