// BRO-6518: ingest-urls lines carry an optional listed critic; a bare "|" stays part of the URL.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { parseIngestLine, formatIngestLine } = require('./ingest-url-line.js');

test('plain URL and URL + outlet parse as before', () => {
  assert.deepEqual(parseIngestLine('https://a.com/r'), { url: 'https://a.com/r', outletOverride: null, listedCritic: null });
  assert.deepEqual(parseIngestLine('https://a.com/r nytimes'), { url: 'https://a.com/r', outletOverride: 'nytimes', listedCritic: null });
});

test('a listed critic is read after " | "', () => {
  assert.deepEqual(parseIngestLine('https://aroundthetownchicago.com/theatre-reviews/1776/ | Alan Bresloff'),
    { url: 'https://aroundthetownchicago.com/theatre-reviews/1776/', outletOverride: null, listedCritic: 'Alan Bresloff' });
  assert.deepEqual(parseIngestLine('https://a.com/r chicago-reader | Kerry Reid and Dan Jakes'),
    { url: 'https://a.com/r', outletOverride: 'chicago-reader', listedCritic: 'Kerry Reid and Dan Jakes' });
});

test('a bare pipe inside a real URL is not a separator', () => {
  const u = 'http://www.variety.com/review/VE1117944840?categoryid=33&cs=1&cmpid=RSS|News|LatestNews';
  assert.deepEqual(parseIngestLine(u), { url: u, outletOverride: null, listedCritic: null });
  assert.equal(parseIngestLine(`${u} | Marilyn Stasio`).url, u);
});

test('format and parse round-trip', () => {
  for (const e of [{ url: 'https://a.com/x' }, { url: 'https://a.com/x', outlet: 'variety' }, { url: 'https://a.com/x', critic: '  Julia  W. Rath ' }, { url: 'https://a.com/x', outlet: 'o', critic: 'Ed Tracy' }]) {
    const p = parseIngestLine(formatIngestLine(e));
    assert.equal(p.url, e.url);
    assert.equal(p.outletOverride, e.outlet || null);
    assert.equal(p.listedCritic, e.critic ? e.critic.replace(/\s+/g, ' ').trim() : null);
  }
});

test('an empty or doubled critic part never becomes an outlet or a piped name', () => {
  assert.deepEqual(parseIngestLine('https://a.com/r | '), { url: 'https://a.com/r', outletOverride: null, listedCritic: null });
  assert.equal(parseIngestLine('https://a.com/r | Jane Doe | extra').listedCritic, 'Jane Doe');
  assert.equal(parseIngestLine(formatIngestLine({ url: 'https://a.com/r', critic: 'Jane | Doe' })).listedCritic, 'Jane Doe');
});

test('chooseIngestByline: page name wins, a label or no name yields to the listing', () => {
  const { chooseIngestByline } = require('./ingest-url-line.js');
  const { isPlausiblePersonName } = require('./byline-recovery.js');
  const pick = (p, l) => chooseIngestByline(p, l, isPlausiblePersonName);
  assert.deepEqual(pick('Catey Sullivan', 'Carey Sullivan'), { criticName: 'Catey Sullivan', bylineFromOwnPage: true, bylineFromListing: false });
  assert.deepEqual(pick('Submitted by', 'Lawrence B. Johnson'), { criticName: 'Lawrence B. Johnson', bylineFromOwnPage: false, bylineFromListing: true });
  assert.deepEqual(pick(null, 'Kerry Reid'), { criticName: 'Kerry Reid', bylineFromOwnPage: false, bylineFromListing: true });
  assert.deepEqual(pick(null, 'Kerry Reid and Dan Jakes'), { criticName: 'Unknown', bylineFromOwnPage: false, bylineFromListing: false });
  assert.equal(pick('Submitted by', null).criticName, 'Submitted by');
  assert.deepEqual(pick(null, null), { criticName: 'Unknown', bylineFromOwnPage: false, bylineFromListing: false });
});

test('a hand-picked review is kept without a critic when its byline is the playwright (BRO-10427)', () => {
  const { dropCreditedByline } = require('./creative-as-critic.js');
  const show = { id: 'x', creativeTeam: [{ name: 'Edward Albee', role: 'Playwright' }], cast: [{ name: 'Billy Crudup' }] };
  assert.equal(dropCreditedByline(show, 'Edward Albee'), null);
  assert.equal(dropCreditedByline(show, 'Jarlath O\'Connell'), 'Jarlath O\'Connell');
  assert.equal(dropCreditedByline(show, 'Billy Crudup'), 'Billy Crudup');
  assert.equal(dropCreditedByline(show, null), null);
  assert.equal(dropCreditedByline(null, 'Edward Albee'), 'Edward Albee');
  const src = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
  for (const f of ['ingest-urls.js', 'ingest-review-from-url.js']) assert.match(src(f), /dropCreditedByline\(show,/);
});

test('a refused URL shows on the run page, and both reader-sent outlets are known (BRO-10427)', () => {
  const src = fs.readFileSync(new URL('../ingest-urls.js', import.meta.url), 'utf8');
  assert.match(src, /results\.refusals\.push/);
  assert.match(src, /::warning::\$\{refused\.length\}/);
  const { outlets } = JSON.parse(fs.readFileSync(new URL('../../data/outlet-registry.json', import.meta.url), 'utf8'));
  assert.equal(outlets.theverdictnyc.domain, 'theverdictnyc.com');
  assert.equal(outlets.theboar.domain, 'theboar.org');
});
