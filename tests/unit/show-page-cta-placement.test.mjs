import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const Module = require('node:module');
const loader = require('ts-node').register({ skipProject: true, transpileOnly: true, compilerOptions: { module: 'Node16', moduleResolution: 'Node16', target: 'ES2022', jsx: 'react-jsx', allowJs: true } });
const resolveFilename = Module._resolveFilename;
let MidPageTicketCTA;
try {
  Module._resolveFilename = function (id, ...args) {
    return resolveFilename.call(this, id.startsWith('@/') ? fileURLToPath(new URL(`../../src/${id.slice(2)}`, import.meta.url)) : id, ...args);
  };
  MidPageTicketCTA = require('../../src/components/show-page/MidPageTicketCTA.tsx').default;
} finally { Module._resolveFilename = resolveFilename; loader.enabled(false); }
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const props = { showName: 'Example', showId: 'example', showSlug: 'example', showStatus: 'open', showScore: null, ticketLinks: [{ platform: 'TodayTix', url: 'https://example.com/tickets', priceFrom: 89 }] };
const render = overrides => renderToStaticMarkup(React.createElement(MidPageTicketCTA, { ...props, ...overrides }));

test('mid-page CTA uses existing ticket link and suppresses unavailable inventory', () => {
  assert.match(render({}), /Get Tickets from \$89/);
  assert.equal(render({ showStatus: 'closed' }), '');
  assert.equal(render({ showStatus: 'announced', ticketLinks: [{ platform: 'TodayTix', url: 'https://example.com' }] }), '');
  assert.equal(render({ ticketLinks: [] }), '');
});

test('shared show page places the CTA before reviews and labels its analytics', () => {
  const page = readFileSync(new URL('../../src/app/show/[slug]/page.tsx', import.meta.url), 'utf8');
  assert.ok(page.indexOf('<MidPageTicketCTA') > page.indexOf('<ShowPageTicketCTA'));
  assert.ok(page.indexOf('<MidPageTicketCTA') < page.indexOf('<LiveReviewsList'));
  const mid = readFileSync(new URL('../../src/components/show-page/MidPageTicketCTA.tsx', import.meta.url), 'utf8');
  assert.match(mid, /IntersectionObserver/);
  assert.match(mid, /ticket_cta_viewed/);
  assert.match(mid, /placement="mid_page"/);
  const beacon = readFileSync(new URL('../../src/lib/affiliate-utils.ts', import.meta.url), 'utf8');
  assert.match(beacon, /placement: event\.placement/);
});
