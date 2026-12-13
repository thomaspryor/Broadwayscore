/**
 * BRO-9103: sfchronicle.com started answering Scrapingdog, Bright Data and ScrapingBee
 * with a 3KB F5 "Client Challenge" page as a 200. fetchPage reported Success, ingest
 * extracted 0 chars, and 8 SF Chronicle reviews of Bay Area shows were lost in one run.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isChallengeOrGarbage, pageChainOrder } = require('../../scripts/lib/scraper.js');

// Structure of the page as served (markup trimmed, no site text beyond the wall's own).
const WALL = `<!doctype html><html lang="en"><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'self';" />
<link href="/_fs-ch-1T1wmsGaOgGaSxcX/assets/inter-var.woff2" rel="preload" as="font" type="font/woff2" crossorigin />
<title>Client Challenge</title>
<style>#loading-error { font-size: 16px; display: none; }</style></head><body>
<noscript><img src="/_fs-ch-1T1wmsGaOgGaSxcX/assets/errorIcon.svg" alt="" class="error-icon" />
<span class="noscript-span">JavaScript is disabled in your browser.</span> Please enable JavaScript to proceed.</noscript>
<div id="loading-error">A required part of this site couldn't load.</div>
<script>function loadScript(src){return new Promise(function(r){var s=document.createElement('script');s.onload=r;s.src=src;document.body.appendChild(s);});}
loadScript('/_fs-ch-1T1wmsGaOgGaSxcX/script.js');</script></body></html>`;

test('F5 Client Challenge page is a challenge, at any size', () => {
  assert.equal(isChallengeOrGarbage(WALL), true);
  assert.equal(isChallengeOrGarbage(WALL + `<!-- ${'x'.repeat(20000)} -->`), true);
});

test('an article that mentions a client challenge is not flagged', () => {
  const article = `<html><head><title>Review: a client challenge for the ages</title></head><body><article>${'<p>The play is a client challenge in every sense, and the cast rises to it with wit and grief. </p>'.repeat(60)}</article></body></html>`;
  assert.equal(isChallengeOrGarbage(article), false);
  // Title alone, without the wall's asset path, is not enough.
  assert.equal(isChallengeOrGarbage(article.replace(/<title>[^<]*<\/title>/, '<title>Client Challenge</title>')), false);
});

test('sfchronicle.com goes to Playwright first', () => {
  const { isPlaywrightFirstDomain } = require('../../scripts/lib/scraper.js');
  assert.equal(isPlaywrightFirstDomain('https://www.sfchronicle.com/entertainment/theater/article/x-22241436.php'), true);
  assert.equal(isPlaywrightFirstDomain('https://www.mercurynews.com/2026/01/01/x/'), false);
});
