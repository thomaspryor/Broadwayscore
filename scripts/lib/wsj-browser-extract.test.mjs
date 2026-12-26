// BRO-8629: WSJ owner-login recovery. Fixtures are the markup shapes of real
// logged-in WSJ pages captured 2026-12-01 (prose replaced by placeholders).
//   node --test scripts/lib/wsj-browser-extract.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { extractWsjBody } = require('./wsj-browser-extract.js');
const S = require('./gap-strategies.js');
const UF = require('./gap-url-find.js');
const { ADAPTERS } = require('./browser-outlet-adapters.js');

const dir = path.join(path.dirname(new URL(import.meta.url).pathname), '__fixtures__', 'wsj');
const fx = (n) => fs.readFileSync(path.join(dir, n), 'utf8');

test('2016 capsule template: the review paragraph only, no byline card / info box / teasers / copyright / print line', () => {
  const t = extractWsjBody(fx('capsule-2016-template.html'));
  assert.ok(t, 'body found');
  assert.match(t, /^Placeholder capsule sentence one about Simon McBurney and “The Encounter” at length\./);
  assert.match(t, /show is haunting\.$/);
  for (const chrome of ['New York', 'Gift unlocked', 'ROBBIE JACK', 'Teachout', 'More Reviews', 'Tug of War', 'John Golden', 'Copyright', 'Dow Jones', 'Appeared in', 'Advertisement', 'Show Conversation']) {
    assert.ok(!t.includes(chrome), `no "${chrome}" in ${JSON.stringify(t)}`);
  }
});

test('2026 template: all body paragraphs in order, info lines kept, tagline last without the Copyright run', () => {
  const t = extractWsjBody(fx('review-2026-template.html'));
  const paras = t.split('\n\n');
  assert.deepEqual(paras, [
    'Placeholder opening paragraph naming “Here There Are Blueberries,” the documentary drama, now on Broadway.',
    'Placeholder second paragraph about the cast.',
    'Placeholder closing paragraph with the verdict.',
    'Here There Are Blueberries',
    'Ethel Barrymore Theatre, 243 W. 47th St., New York, 212-239-6200, closes Jan. 10, 2027',
    'Mr. Isherwood is the Journal’s theater critic.',
  ]);
  assert.ok(!/Listen|3 min|Advertisement|Copyright/.test(t));
});

test('the 404 page served for an invented slug has no body', () => {
  assert.equal(extractWsjBody(fx('not-found-page.html')), null);
  assert.equal(extractWsjBody(''), null);
  assert.equal(extractWsjBody(null), null);
});

test('the wsj adapter reads through extractWsj (not <article> innerText)', () => {
  assert.equal(ADAPTERS.wsj.extract.name, 'extract');
  const src = fs.readFileSync(new URL('./browser-outlet-adapters.js', import.meta.url), 'utf8');
  assert.match(src, /wsj: Object\.freeze\(\{[\s\S]*?extract: extractWsj\(\),/);
});

// URL_FIND found the real url (Wayback CDX) but WSJ answered the free cookie
// fetch with HTTP 401; fetchPage reported only 'All scraping methods failed',
// so the link was dropped and a paid Bright Data call made instead of handing
// it to the logged-in browser (school-of-rock-the-musical-2015, 2026-12-01).
test('walledFetchError: a typed 401/402 from the cookie fetch is login_required; untyped errors stay fetch errors', () => {
  const e401 = Object.assign(new Error('All scraping methods failed'), { authRefusedStatus: 401 });
  assert.deepEqual({ ...S.walledFetchError(e401), error: undefined }, { ok: false, outcome: 'rejected', reason: 'login_required', error: undefined });
  assert.equal(S.walledFetchError(Object.assign(new Error('x'), { authRefusedStatus: 402 })).reason, 'login_required');
  assert.equal(S.walledFetchError(Object.assign(new Error('x'), { authRefusedStatus: 403 })), null, '403 is not typed as a login wall');
  assert.equal(S.walledFetchError(new Error('All scraping methods failed')), null);
  assert.ok(S.WALLED_REASONS.has('login_required'));
});

const mk = (freeErr, counter) => ({
  isNotFoundHtml: () => false, extractArticleText: () => null, listCaptureTimestamps: async () => [],
  fetchPage: async (u, o) => {
    if (o && o.tiers && o.tiers[0] === 'brightdata') { counter.bd++; throw new Error('Bright Data request timeout'); }
    throw freeErr;
  },
});

test('fetchCandidateText: subscriber 401 -> no Bright Data, walled login_required, never refused on evidence', async () => {
  const n = { bd: 0 };
  const got = await UF.fetchCandidateText('https://www.wsj.com/articles/x-1449695512', { allowBd: true, subscriberOutlet: true },
    mk(Object.assign(new Error('All scraping methods failed'), { authRefusedStatus: 401 }), n));
  assert.equal(n.bd, 0, JSON.stringify(got.tried));
  assert.equal(UF.walledFetchReason(got.tried), 'login_required');
  assert.equal(UF.fetchRefusedOnEvidence(got.tried), false);
});

test('fetchCandidateText: an untyped free failure on a subscriber outlet still tries Bright Data', async () => {
  const n = { bd: 0 };
  // BRO-8813: WSJ itself is a login wall up front now (browser-only host); the rule holds for other subscriber outlets.
  const got = await UF.fetchCandidateText('https://www.newyorker.com/magazine/x', { allowBd: true, subscriberOutlet: true }, mk(new Error('All scraping methods failed'), n));
  assert.equal(n.bd, 1);
  assert.equal(UF.walledFetchReason(got.tried), null);
});

test('walledHandoffLink hands a login_required link to the browser when the outlet has a usable adapter', () => {
  const got = { ok: false, foundUnreadable: [{ url: 'https://www.wsj.com/articles/x', code: 'login_required', method: 'WAYBACK_CDX' }] };
  assert.equal(UF.walledHandoffLink(got, { browserGateOpen: true, browserEnabled: true, hasAdapter: true }).url, 'https://www.wsj.com/articles/x');
  assert.equal(UF.walledHandoffLink(got, { browserGateOpen: true, browserEnabled: true, hasAdapter: false }), null);
});

test('wsj adapter on a page with body paragraphs returns the paragraphs, not <article> innerText', async () => {
  const html = fx('capsule-2016-template.html');
  const calls = { goto: [], wait: [] };
  const page = {
    goto: async (u) => { calls.goto.push(u); return { status: () => 200 }; },
    waitForTimeout: async () => {},
    waitForSelector: async (sel) => { calls.wait.push(sel); },
    evaluate: async () => ({ text: 'ARTICLE INNER TEXT WITH CHROME Gift unlocked article Copyright', title: 'T - WSJ' }),
    content: async () => html,
    title: async () => 'T - WSJ',
  };
  const r = await ADAPTERS.wsj.extract(page, 'https://www.wsj.com/articles/x?gaa_at=1');
  assert.deepEqual(calls.goto, ['https://www.wsj.com/articles/x']);
  assert.deepEqual(calls.wait, ['article [data-type="paragraph"]']);
  assert.match(r.text, /^Placeholder capsule sentence one/);
  assert.equal(r.len, r.text.length);
  const fallback = await ADAPTERS.wsj.extract({ ...page, content: async () => '<html><article><div>no markers</div></article></html>' }, 'https://www.wsj.com/articles/y');
  assert.match(fallback.text, /^ARTICLE INNER TEXT/);
});

// Ship-check findings (BRO-8629).
const { isWsjSnippetView, hasWsjParagraphMarkers } = require('./wsj-browser-extract.js');
const P = (t) => `<p data-type="paragraph" class="x">${t}</p>`;

test('a short verdict paragraph is kept; only a leading unpunctuated dateline is dropped', () => {
  assert.equal(extractWsjBody(`<article>${P('<em>London </em>')}${P('Body sentence one.')}${P('Brava.')}${P('Wonderful Theatre')}</article>`),
    'Body sentence one.\n\nBrava.\n\nWonderful Theatre');
});

test('entities decode once; invalid code points do not throw', () => {
  assert.equal(extractWsjBody(`<article>${P('A &amp;lt;tag&amp;gt; &amp; B &#99999999; C&#x2019;s.')}</article>`), 'A &lt;tag&gt; & B C’s.');
});

test('snippet view and template markers', () => {
  assert.equal(isWsjSnippetView('window.__isSnippetView = true;'), true);
  assert.equal(isWsjSnippetView('{"isSnippetView":true}'), true);
  assert.equal(isWsjSnippetView('window.__isSnippetView = false; {"isSnippetView":false}'), false);
  assert.equal(hasWsjParagraphMarkers(fx('capsule-2016-template.html')), true);
  assert.equal(hasWsjParagraphMarkers(fx('not-found-page.html')), false);
});

test('wsj adapter: snippet view is an access wall; markers present but no body is a miss, not the chrome fallback', async () => {
  const base = {
    goto: async () => ({ status: () => 200 }), waitForTimeout: async () => {}, waitForSelector: async () => {},
    evaluate: async () => ({ text: 'ARTICLE INNER TEXT WITH CHROME', title: 'T' }), title: async () => 'T',
  };
  const snip = await ADAPTERS.wsj.extract({ ...base, content: async () => `<script>window.__isSnippetView = true;</script>${fx('review-2026-template.html')}` }, 'https://www.wsj.com/articles/s');
  assert.equal(snip.authWall, true);
  const empty = await ADAPTERS.wsj.extract({ ...base, content: async () => `<article>${P('<em>New York </em>')}</article>` }, 'https://www.wsj.com/articles/e');
  assert.match(empty.error, /No article body/);
});

test('walledFetchError: an unclassified challengeHtml from a later tier does not hide the typed 401', () => {
  const e = Object.assign(new Error('All scraping methods failed'), { authRefusedStatus: 401, challengeHtml: '<html><body></body></html>' });
  assert.equal(S.walledFetchError(e).reason, 'login_required');
});
