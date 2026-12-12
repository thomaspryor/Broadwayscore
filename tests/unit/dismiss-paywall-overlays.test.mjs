/**
 * BRO-8349: the Playwright tier's overlay dismissal must never follow a link.
 *
 * Theatre and Tonic (Squarespace) renders a "latest posts" summary block whose
 * anchors carry class="summary-read-more-link". The old inline dismissal clicked
 * every [class*="read-more"] element, so the browser left the review for another
 * post and the first pass saved no text for Cloud 9 (title came back "Ceilidh: A New
 * Musical ... Review"), The Bridge and A Christmas Carol. The markup below is the
 * real summary-block shape and hrefs from
 * https://theatreandtonic.co.uk/blog/the-bridge-bush-theatre-london-review
 * (review prose replaced with placeholder text).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);
const { dismissPaywallOverlaysInDocument } = require('../../scripts/lib/dismiss-paywall-overlays.js');
const { samePageUrl, pageKey } = require('../../scripts/lib/same-page-url.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const BRIDGE_URL = 'https://theatreandtonic.co.uk/blog/the-bridge-bush-theatre-london-review';

function bridgeDom() {
  const html = `<!doctype html><html><head><title>The Bridge at Bush Theatre London Review &mdash; Theatre and Tonic</title></head>
  <body>
    <article class="BlogItem">
      <div class="sqs-block html-block"><p>In The Bridge, placeholder review paragraph one.</p>
      <p>Placeholder review paragraph two about The Bridge.</p></div>
    </article>
    <aside class="sqs-block summary-v2-block">
      <div class="summary-item">
        <a href="/blog/snow-white-at-derby-arena-review" class="summary-title-link">Snow White</a>
        <a href="/blog/snow-white-at-derby-arena-review" class="summary-read-more-link">Read More &rarr;</a>
      </div>
      <div class="summary-item">
        <a href="/blog/xirgu-at-teatre-lliure-barcelona-review" class="summary-read-more-link">Read More &rarr;</a>
      </div>
      <div class="summary-item">
        <a href="https://theatreandtonic.co.uk/blog/pinocchio-at-shakespeares-globe-london-review" class="summary-read-more-link"><span class="read-more-label">Read More</span></a>
      </div>
    </aside>
    <button class="article-expand-button" id="same-page-button">Continue</button>
    <a href="#more" class="continue-reading-toggle" id="hash-link">Continue reading</a>
    <a href="${BRIDGE_URL}/" class="read-more-inline" id="self-link">Read more</a>
    <form action="/subscribe"><button class="expand-form">Expand</button>
      <input type="button" class="read-more-input" id="input-button" value="More"></form>
    <a href="${BRIDGE_URL}?utm_source=x" class="read-more-tracked" id="tracked-self">More</a>
  </body></html>`;
  const dom = new JSDOM(html, { url: BRIDGE_URL });
  const clicked = [];
  dom.window.document.addEventListener('click', (e) => {
    const el = e.target;
    clicked.push(el.id || el.getAttribute('href') || el.className);
    e.preventDefault();
  }, true);
  return { dom, clicked };
}

describe('dismissPaywallOverlaysInDocument (BRO-8349)', () => {
  test('never clicks Squarespace summary-read-more-link anchors to other posts', () => {
    const { dom, clicked } = bridgeDom();
    const res = dismissPaywallOverlaysInDocument(dom.window.document);
    const offPage = clicked.filter((c) => String(c).includes('/blog/') && !String(c).includes('the-bridge'));
    assert.deepStrictEqual(offPage, [], `clicked links to other posts: ${offPage.join(', ')}`);
    assert.ok(res.skipped >= 4, `expected the 3 sidebar links + nested span + form button skipped, got ${res.skipped}`);
  });

  test('still clicks expand controls that stay on the page', () => {
    const { dom, clicked } = bridgeDom();
    dismissPaywallOverlaysInDocument(dom.window.document);
    for (const id of ['same-page-button', 'hash-link', 'self-link', 'input-button', 'tracked-self']) {
      assert.ok(clicked.includes(id), `${id} should be clicked; clicked=${clicked.join(',')}`);
    }
  });

  test('does not press a form submit button', () => {
    const { dom, clicked } = bridgeDom();
    dismissPaywallOverlaysInDocument(dom.window.document);
    assert.ok(!clicked.includes('expand-form'));
  });

  test('still removes paywall overlays', () => {
    const dom = new JSDOM('<body><div class="paywall-overlay">x</div><p>body</p></body>', { url: BRIDGE_URL });
    dismissPaywallOverlaysInDocument(dom.window.document);
    assert.strictEqual(dom.window.document.querySelector('.paywall-overlay'), null);
  });

  test('is self-contained (serialised into page.evaluate)', () => {
    const { dom } = bridgeDom();
    const fn = dom.window.eval(`(${dismissPaywallOverlaysInDocument.toString()})`);
    assert.doesNotThrow(() => fn(dom.window.document));
  });
});

test('an article-id query link (post.cfm?p=N) to another article is not clicked', () => {
  const url = 'https://example.org/post.cfm?p=29281';
  const dom = new JSDOM(`<body><a href="/post.cfm?p=29282" class="read-more" id="other">More</a>
    <a href="/post.cfm?p=29281&utm_medium=x" class="read-more" id="self">More</a></body>`, { url });
  const clicked = [];
  dom.window.document.addEventListener('click', (e) => { clicked.push(e.target.id); e.preventDefault(); }, true);
  dismissPaywallOverlaysInDocument(dom.window.document);
  assert.deepStrictEqual(clicked, ['self']);
});

describe('samePageUrl', () => {
  test('article-id queries stay distinct; tracking params do not', () => {
    assert.ok(!samePageUrl('https://example.org/post.cfm?p=29281', 'https://example.org/post.cfm?p=29282'));
    assert.ok(samePageUrl('https://example.org/post.cfm?p=29281', 'https://example.org/post.cfm?utm_source=a&p=29281'));
  });
  test('browser copy of pageKey agrees with the lib (they must stay in step)', () => {
    const src = dismissPaywallOverlaysInDocument.toString();
    const m = src.match(/const IGNORED_PARAM = (\/.*\/i);/);
    const lib = require('fs').readFileSync(path.join(ROOT, 'scripts/lib/same-page-url.js'), 'utf8').match(/const IGNORED_PARAM = (\/.*\/i);/);
    assert.ok(m && lib, 'IGNORED_PARAM not found');
    assert.strictEqual(m[1], lib[1]);
    for (const u of ['https://a.org/x/?utm_x=1&b=2&a=1#h', 'https://A.org/x?page=2']) {
      const dom = new JSDOM('<body></body>', { url: u });
      const a = dom.window.document.createElement('a');
      a.className = 'read-more'; a.setAttribute('href', pageKey(u));
      dom.window.document.body.appendChild(a);
      assert.strictEqual(dismissPaywallOverlaysInDocument(dom.window.document).skipped, 0, u);
    }
  });
  test('ignores hash and trailing slash, catches a different post', () => {
    assert.ok(samePageUrl(BRIDGE_URL, `${BRIDGE_URL}/#comments`));
    assert.ok(!samePageUrl(BRIDGE_URL, 'https://theatreandtonic.co.uk/blog/ceilidh-a-new-musical-shoreditch-town-hall-review'));
    assert.ok(samePageUrl('not a url', BRIDGE_URL));
  });
});

describe('collect-review-texts.js wiring', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts/collect-review-texts.js'), 'utf8');
  test('Playwright tier uses the tested lib, not an inline read-more clicker', () => {
    assert.match(src, /dismissPaywallOverlaysInDocument\.toString\(\)/);
    assert.doesNotMatch(src, /\[class\*="read-more"\]/, 'inline read-more selector is back in collect-review-texts.js');
  });
  test('Playwright tier refuses text read after the page navigated away', () => {
    assert.match(src, /samePageUrl\(urlBeforeDismiss, page\.url\(\)\)/);
  });
});
