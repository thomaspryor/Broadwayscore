// BRO-9525: Mail+ (Daily Mail e-edition) joins the paywall-cookie system.
// Drives the real modules (CLAUDE.md §15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { COOKIE_DOMAIN_MAP } = require('../../scripts/lib/cookie-loader.js');
const { COOKIE_PROBES, classifyWalledProbe } = require('../../scripts/lib/cookie-probes.js');
const renew = require('../../scripts/lib/cookie-renew.js');

const hostKey = (url) => {
  const h = new URL(url).hostname.replace(/^www\./, '');
  const d = Object.keys(COOKIE_DOMAIN_MAP).find((k) => h === k || h.endsWith('.' + k));
  return d ? COOKIE_DOMAIN_MAP[d].fileKey : null;
};

test('Mail+ cookies go to the e-edition hosts only, never the free Daily Mail site', () => {
  assert.equal(hostKey('https://newspaper.dailymail.com/edition/showbiz/theatre/472292/x'), 'mailplus');
  assert.equal(hostKey('https://www.mailplus.co.uk/edition/showbiz/theatre/472292/x'), 'mailplus');
  assert.equal(hostKey('https://www.dailymail.co.uk/tvshowbiz/article-16257405/x.html'), null);
  assert.equal(hostKey('https://www.dailymail.com/tvshowbiz/article-1/x.html'), null);
});

// Page shapes measured 2026-12-17: the anonymous article carries
// data-user-is-authorised="false" and one visible paragraph.
const anon = { html: '<article data-user-is-authorised="false"><p>JOSH O’Connor has an unusual conflict.</p></article>', body: 'JOSH O’Connor has an unusual conflict of interest in Clifford Odets’ 1937 drama Golden Boy.' };
const sub = (body) => ({ html: `<article data-user-is-authorised="true">${body}</article>`, body });

test('the Mail+ probe reads the wall from the page itself', () => {
  const p = COOKIE_PROBES.mailplus;
  const long = 'word '.repeat(400);
  assert.equal(classifyWalledProbe({ ...p, withCookies: sub(long), withoutCookies: anon }), 'logged-in');
  assert.equal(classifyWalledProbe({ ...p, withCookies: anon, withoutCookies: anon }), 'logged-out');
  // A long page that still names the reader logged out is not a login.
  assert.equal(classifyWalledProbe({ ...p, withCookies: { html: anon.html, body: long }, withoutCookies: anon }), 'logged-out');
  // Free to anonymous visitors again: the probe url is no longer evidence.
  assert.equal(classifyWalledProbe({ ...p, withCookies: sub(long), withoutCookies: sub(long) }), 'vacuous');
});

test('Mail+ renewal is manual-only and its cookies stay on Mail+ domains', () => {
  const cfg = renew.RENEW_OUTLETS.mailplus;
  assert.equal(cfg.manualOnly, true);
  assert.equal(renew.loginAdapterFor('mailplus'), null);
  assert.equal(renew.cookieInDomains({ domain: '.dailymail.com' }, cfg.cookieDomains), true);
  assert.equal(renew.cookieInDomains({ domain: 'newspaper.dailymail.com' }, cfg.cookieDomains), true);
  assert.equal(renew.cookieInDomains({ domain: '.dailymail.co.uk' }, cfg.cookieDomains), false);
});

test('the Safari extractor has a mailplus group writing the jar the loader reads', () => {
  const py = fs.readFileSync(path.join(REPO, 'scripts/extract-safari-cookies.py'), 'utf8');
  const block = py.match(/"mailplus":\s*\{([\s\S]*?)\}/);
  assert.ok(block, 'mailplus group present');
  assert.match(block[1], /"output":\s*"mailplus\.json"/);
  assert.match(block[1], /"secret_name":\s*"MAILPLUS_COOKIES"/);
  assert.doesNotMatch(block[1], /dailymail\.co\.uk/);
});
