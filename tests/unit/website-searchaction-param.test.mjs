/**
 * The WebSite JSON-LD SearchAction tells Google which URL a site search lands on.
 * It advertised /?search=, but the homepage only reads ?q=, so a search from
 * Google's sitelinks box opened an unfiltered page (BRO-9577 what-else).
 * Calls the real generateWebSiteSchema and checks the homepage reads that param.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const { generateWebSiteSchema } = await import('../../src/lib/seo.ts');

test('SearchAction target uses a query parameter the homepage reads', () => {
  const schema = generateWebSiteSchema();
  const template = schema.potentialAction.target.urlTemplate;
  const url = new URL(template.replace('{search_term_string}', 'Hamilton'));
  const params = [...url.searchParams.keys()];
  assert.equal(params.length, 1, `one param expected, got ${template}`);
  const home = fs.readFileSync(new URL('../../src/components/HomePageClient.tsx', import.meta.url), 'utf8');
  assert.ok(
    home.includes(`get('${params[0]}')`),
    `HomePageClient never reads ?${params[0]}= (SearchAction template: ${template})`,
  );
  assert.equal(url.searchParams.get(params[0]), 'Hamilton');
});
