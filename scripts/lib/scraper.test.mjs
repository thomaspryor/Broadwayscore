// BRO-2763: westendtheatre.com / britishtheatreguide.info / whatsonstage.com
// listing pages were fetched fine by SD/BD/SB but every provider's result was
// rejected by the url_mismatch guard (canonical differs from requested path on
// the SAME host), and Playwright's networkidle wait timed out on never-idle sites.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
process.env.SCRAPER_SPEND_LEDGER_PATH = path.join(os.tmpdir(), `scraper-ledger-test-${process.pid}.jsonl`);
const s = require('./scraper.js');

const page = (canonical) => `<html><head><title>x</title><link rel="canonical" href="${canonical}" /></head><body>${'a'.repeat(600)}</body></html>`;

test('same-host index redirects verify (the three BRO-2763 URLs)', () => {
  const cases = [
    ['https://www.whatsonstage.com/reviews/', 'https://www.whatsonstage.com/news/'],
    ['https://www.westendtheatre.com/category/reviews/', 'https://www.westendtheatre.com/category/news/reviews/'],
    ['https://www.britishtheatreguide.info/reviews/index', 'https://www.britishtheatreguide.info/reviews?q=index'],
  ];
  for (const [req, canon] of cases) {
    const r = s.verifyFetchedUrl(page(canon), req);
    assert.equal(r.verified, true, req);
    assert.equal(r.reason, 'same_host_redirect');
  }
});

test('article URLs on the same hosts are still guarded', () => {
  const guarded = [
    ['https://www.whatsonstage.com/theatre/some-show-review_456.html', 'https://www.whatsonstage.com/theatre/other-show-review_123.html'],
    ['https://www.whatsonstage.com/reviews/some-article', 'https://www.whatsonstage.com/news/x'],
    ['https://www.britishtheatreguide.info/reviews/archduke-royal-court-the-25696', 'https://www.britishtheatreguide.info/reviews/other-show-99999'],
    ['https://www.britishtheatreguide.info/reviews/archduke-royal-court-the-25696', 'https://www.britishtheatreguide.info/'],
    ['https://www.westendtheatre.com/category/reviews/a/', 'https://www.westendtheatre.com/other/'],
    ['https://www.westendtheatre.com/category/reviews-foo/', 'https://www.westendtheatre.com/other/'],
  ];
  for (const [req, canon] of guarded) {
    const r = s.verifyFetchedUrl(page(canon), req);
    assert.equal(r.verified, false, req);
    assert.equal(r.reason, 'url_mismatch');
  }
});

test('unlisted hosts still reject same-host drift', () => {
  assert.equal(s.verifyFetchedUrl(page('https://example.com/b'), 'https://example.com/a').verified, false);
});

test('never-idle domains are registered for domcontentloaded', () => {
  assert.ok(s.NEVER_IDLE_DOMAINS.has('westendtheatre.com'));
  assert.ok(s.NEVER_IDLE_DOMAINS.has('britishtheatreguide.info'));
});

test('Cloudflare interstitial is still treated as garbage', () => {
  assert.equal(s.isChallengeOrGarbage('<title>Just a moment...</title>'), true);
  // BRO-5725: full-size (~29KB) Cloudflare managed challenge must not pass the <10KB gate
  assert.equal(s.isChallengeOrGarbage(`<html><head><title>Just a moment...</title></head><body>${'x'.repeat(28000)}</body></html>`), true);
  const big = (head, body = '') => `<html><head>${head}</head><body>${body}${'x'.repeat(28000)}</body></html>`;
  assert.equal(s.isChallengeOrGarbage(big('<title>Attention Required! | Cloudflare</title>')), true);
  assert.equal(s.isChallengeOrGarbage(big('<title>Just a moment…</title>')), true);
  assert.equal(s.isChallengeOrGarbage(big('', 'window._cf_chl_opt={};<script src="/cdn-cgi/challenge-platform/h/b/orchestrate"></script>')), true);
  assert.equal(s.isChallengeOrGarbage(`<html><head><title>Review: Just a moment</title></head><body>${'x'.repeat(28000)}</body></html>`), false);
});

test('Akamai "Access Denied" (dailymail.co.uk to a throttled IP) is garbage, not a Playwright success (BRO-716)', () => {
  const akamai = '<html><head> <title>Access Denied</title> </head><body> <h1>Access Denied</h1> You don\'t have permission to access "http://www.dailymail.co.uk/home/sitemaparchive/day_20260515.html" on this server.<p> Reference #18.ceb52e17.1792286261.589ab499 </p><p>https://errors.edgesuite.net/18.ceb52e17.1792286261.589ab499</p></body></html>';
  assert.equal(s.isChallengeOrGarbage(akamai), true);
  // An article that merely quotes the phrase, with no Access Denied title, survives.
  assert.equal(s.isChallengeOrGarbage('<title>Review: The Trial</title><p>"You don\'t have permission to access this room," he says.</p>'), false);
});

test('a large WAF "Access Denied" robot-block page is garbage, a review quoting the phrase is not (BRO-5133)', () => {
  const pad = 'x'.repeat(19000);
  const block = `<html><head><title>Access Denied</title></head><body>Your access to this page has been blocked. Your request appears similar to malicious requests sent by robots.${pad}</body></html>`;
  assert.equal(s.isChallengeOrGarbage(block), true);
  const article = `<html><head><title>A review</title></head><body>The bouncer says your request appears similar to malicious requests sent by robots.${pad}</body></html>`;
  assert.equal(s.isChallengeOrGarbage(article), false);
});

test('BRO-5874: a near-empty HTML shell is garbage so the chain moves on', () => {
  const shell = '<html><head><title>Bachtrack</title><meta name="description" content="x"></head><body><script>var a=1;</script></body></html>';
  assert.equal(s.isChallengeOrGarbage(shell), true);
  assert.equal(s.isNearEmptyHtmlShell(shell), true);
  // A short page with real prose, JSON and markdown are not judged by the shell rule.
  const prose = `<html><body><p>${'A real sentence of review text. '.repeat(10)}</p></body></html>`;
  assert.equal(s.isChallengeOrGarbage(prose), false);
  assert.equal(s.isChallengeOrGarbage('{"ok":true}'), false);
  assert.equal(s.isChallengeOrGarbage('# Heading\n\nshort markdown'), false);
  // A big page is never a shell, even with little text.
  assert.equal(s.isNearEmptyHtmlShell(`<html><body>${'<div></div>'.repeat(800)}</body></html>`), false);
});

test('BRO-5875: redirect wrappers and <pre> pages are not judged as empty shells', () => {
  assert.equal(s.isNearEmptyHtmlShell('<html><head><meta http-equiv="refresh" content="0;url=https://x.com/a"></head><body></body></html>'), false);
  assert.equal(s.isNearEmptyHtmlShell('<html><body><script>location.replace("https://x.com/a")</script></body></html>'), false);
  assert.equal(s.isNearEmptyHtmlShell('<html><body><pre>{"a":1}</pre></body></html>'), false);
});

test('BRO-7158: compressed binary decoded as text is garbage (zstd and gzip frames)', () => {
  assert.equal(s.isChallengeOrGarbage('(\uFFFD/\uFFFD\u0000X\uFFFD\uFFFD' + 'x'.repeat(12000)), true);
  assert.equal(s.isChallengeOrGarbage('\x1f\uFFFD\b\u0000' + 'x'.repeat(12000)), true);
  assert.equal(s.isChallengeOrGarbage('<html><body>' + 'Real article text. '.repeat(900) + '</body></html>'), false);
});

// BRO-9259: Standard / Independent re-slug and re-section articles but keep the
// CMS id; real pairs from data/audit/url-mismatch-suspects.json.
test('verifyFetchedUrl: standard/independent same article id passes, different id fails', () => {
  const same = [
    ['https://www.standard.co.uk/goingout/theatre/doctor-faustus-theatre-review-kit-harington-sex-blood-and-rocknroll-a3233866.html',
      'https://www.standard.co.uk/culture/theatre/doctor-faustus-theatre-review-kit-harington-sex-blood-and-rock-n-roll-a3233866.html'],
    ['http://www.independent.co.uk/arts-entertainment/theatre-dance/reviews/fatal-attraction-theatre-review-9216290.html',
      'https://www.independent.co.uk/arts-entertainment/theatre-dance/reviews/fatal-attraction-theatre-royal-review-9216290.html'],
    ['https://www.the-independent.com/arts-entertainment/theatre-dance/reviews/clybourne-park-wyndhams-theatre-london-2209682.html',
      'https://www.the-independent.com/arts-entertainment/theatre-dance/reviews/clybourne-park-wyndham-s-theatre-london-2209682.html'],
  ];
  for (const [req, canon] of same) {
    const r = s.verifyFetchedUrl(page(canon), req);
    assert.equal(r.verified, true, `${req} -> ${canon}`);
    assert.equal(r.reason, 'post_id_match');
  }
  const diff = [
    ['https://www.independent.co.uk/arts-entertainment/films/news/tom-skerritt-dead-top-gun-picket-fences-b3071792.html',
      'https://www.independent.co.uk/arts-entertainment/films/news/actor-tom-skerritt-top-gun-picket-fences-b3071965.html'],
    ['https://www.standard.co.uk/culture/theatre/the-lives-of-others-keira-knightley-review-b1303233.html',
      'https://www.standard.co.uk/culture/theatre/the-lives-of-others-adelphi-theatre-review-keira-knightley-b1302949.html'],
    ['https://www.standard.co.uk/culture/theatre/x-review-a3233866.html', 'https://www.standard.co.uk/culture/theatre/x-review-a32338661.html'],
    ['https://www.standard.co.uk/culture/theatre/x-review-a3233866.html', 'https://www.standard.co.uk/culture/theatre/x-review-b3233866.html'],
    ['https://www.standard.co.uk/culture/theatre/some-review.html', 'https://www.standard.co.uk/culture/other-review.html'],
  ];
  for (const [req, canon] of diff) assert.equal(s.verifyFetchedUrl(page(canon), req).verified, false, `${req} -> ${canon}`);
});

// BRO-9259: real redirect pairs seen live in the gap-recovery big batch.
test('verifyFetchedUrl: nydailynews legacy id, chicagoreader section drift; theatermania stays strict', () => {
  const ok = [
    ['http://www.nydailynews.com/entertainment/theater-arts/tristan-yseult-shines-brooklyn-article-1.2022234', 'https://www.nydailynews.com/2014/11/24/tristan-yseult-theater-review/', 'legacy_id_redirect'],
    ['https://chicagoreader.com/arts-culture/theater-review/west-virginia-woes/', 'https://chicagoreader.com/performing-arts/theater/theater-review/west-virginia-woes/', 'category_redirect'],
  ];
  for (const [req, canon, reason] of ok) {
    const r = s.verifyFetchedUrl(page(canon), req);
    assert.equal(r.verified, true, `${req} -> ${canon}`);
    assert.equal(r.reason, reason);
  }
  const bad = [
    ['https://www.nydailynews.com/2026/11/08', 'https://www.nydailynews.com/2026/11/08/daily-horoscope-for-november-09-2026/'],
    ['https://www.nydailynews.com/entertainment/theater-arts/some-review-article-1.2022234', 'https://www.nydailynews.com/entertainment/'],
    ['https://www.theatermania.com/content/news.cfm/story/7052', 'https://www.theatermania.com/'],
    // theatermania /reviews/ -> /news/ same id is NOT trusted: the live /news/ page
    // can carry a different story's body (the-play-that-goes-wrong_79466, 2026-12-12).
    ['https://www.theatermania.com/broadway/reviews/the-play-that-goes-wrong_79466.html', 'https://www.theatermania.com/broadway/news/the-play-that-goes-wrong_79466.html/'],
    ['https://chicagoreader.com/arts-culture/theater-review/west-virginia-woes/', 'https://chicagoreader.com/arts-culture/west-virginia-woes-2/'],
  ];
  for (const [req, canon] of bad) assert.equal(s.verifyFetchedUrl(page(canon), req).verified, false, `${req} -> ${canon}`);
});
