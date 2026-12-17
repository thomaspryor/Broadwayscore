// BRO-9001: helpers for the saved-login wiring guards
// (cookie-bundle-wiring.test.mjs, cookie-bundle-wiring-ledger.test.mjs).
'use strict';
const fs = require('fs');
const path = require('path');
const { COOKIE_DOMAIN_MAP } = require('./cookie-loader.js');

const ROOT = path.resolve(__dirname, '..', '..');
const WF_DIR = path.join(ROOT, '.github', 'workflows');

function bundlesWired(raw) {
  const set = new Set();
  for (const m of raw.matchAll(/^\s*COOKIES_BUNDLE_(\d+):\s*\$\{\{\s*secrets\.COOKIES_BUNDLE_\1\s*\}\}/gm)) set.add(Number(m[1]));
  return set;
}

// Outlets with a live saved login (non-.stale jar in data/cookies on the Mac).
// COOKIE_DOMAIN_MAP also lists lapsed outlets whose jars are .stale; fetching
// those without cookies loses nothing. The Mac-only test below keeps this list
// in step with the real jars.
const LOGIN_FILE_KEYS = [
  'backstage', 'bloomberg', 'ew', 'ft', 'independent', 'newyorker', 'northjersey',
  'mailplus', 'nytimes', 'standard', 'talkinbroadway', 'telegraph', 'thestage', 'thetimes',
  'usatoday', 'vulture', 'wapo', 'wsj',
];
const LOGIN_DOMAINS = Object.entries(COOKIE_DOMAIN_MAP)
  .filter(([, c]) => LOGIN_FILE_KEYS.includes(c.fileKey)).map(([d]) => d);

function cookieHost(host, domains = LOGIN_DOMAINS) {
  if (!host) return null;
  const h = String(host).toLowerCase().replace(/^www\./, '');
  return domains.find((d) => h === d || h.endsWith('.' + d)) || null;
}

function loadWorkflows() {
  return fs.readdirSync(WF_DIR).filter((f) => /\.ya?ml$/.test(f)).map((file) => {
    const raw = fs.readFileSync(path.join(WF_DIR, file), 'utf8');
    const name = (raw.match(/^name:\s*['"]?(.+?)['"]?\s*$/m) || [])[1] || file;
    return { file, raw, name };
  });
}

const workflows = loadWorkflows();

function maxBundle(workflows) {
  return Math.max(0, ...workflows.flatMap((w) => [...bundlesWired(w.raw)]));
}

module.exports = { ROOT, WF_DIR, bundlesWired, LOGIN_FILE_KEYS, cookieHost, loadWorkflows, maxBundle };
