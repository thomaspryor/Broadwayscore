'use strict';
/**
 * Obvious email typos (BRO-9313). One home for two jobs:
 *  - sign-up forms show "Did you mean x@gmail.com?" (suggestEmailFix), never blocking;
 *  - the list sync corrects only certain typos (certainEmailFix) and drops
 *    test or fake addresses (isFakeEmail), so a reader who typed gmail.con
 *    still gets their email.
 * Plain JS so scripts/ can require it and src/ can import it.
 */

// Big consumer mailbox domains. A typo is only ever corrected TOWARD one of these.
const COMMON_DOMAINS = [
  'gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'icloud.com', 'aol.com',
  'me.com', 'mac.com', 'live.com', 'msn.com', 'comcast.net', 'verizon.net', 'att.net',
  'sbcglobal.net', 'protonmail.com', 'proton.me', 'ymail.com', 'googlemail.com',
  'hotmail.co.uk', 'yahoo.co.uk', 'btinternet.com', 'sky.com', 'aim.com', 'mail.com',
  'gmx.com', 'optonline.net', 'cox.net', 'charter.net', 'earthlink.net', 'rocketmail.com',
];

// Providers whose name is long enough that one wrong letter is a typo, not another
// real domain. aol, me, mac, msn, att, aim, sky are too short to guess at.
const FUZZY_TARGETS = COMMON_DOMAINS.filter((d) => d.split('.')[0].length >= 5);

// Known misspellings that edit distance alone would not catch, or that sit too
// close to a real short domain.
const DOMAIN_TYPOS = {
  'aolo.com': 'aol.com', 'aoll.com': 'aol.com', 'aol.cm': 'aol.com',
  'gmail.om': 'gmail.com', 'gmail.cm': 'gmail.com',
  'gmai.com': 'gmail.com', 'gmial.com': 'gmail.com', 'gamil.com': 'gmail.com',
  'gnail.com': 'gmail.com', 'gmaill.com': 'gmail.com', 'gmal.com': 'gmail.com',
  'gmail.comm': 'gmail.com', 'gmailcom': 'gmail.com', 'g.mail.com': 'gmail.com',
  'yaho.com': 'yahoo.com', 'yahooo.com': 'yahoo.com', 'yhoo.com': 'yahoo.com',
  'hotmial.com': 'hotmail.com', 'hotmal.com': 'hotmail.com', 'hotmai.com': 'hotmail.com',
  'outlok.com': 'outlook.com', 'outloo.com': 'outlook.com',
  'iclod.com': 'icloud.com', 'icoud.com': 'icloud.com', 'icould.com': 'icloud.com',
  'iclould.com': 'icloud.com', 'gmil.com': 'gmail.com', 'homail.com': 'hotmail.com',
  'yahoo.cm': 'yahoo.com', 'comcast.nt': 'comcast.net', 'verizon.nt': 'verizon.net', 'att.nt': 'att.net',
};

// .co is a real top-level domain, so these are only ever a hint, never fixed
// on the list without the reader's say (someone could own that mailbox).
const HINT_ONLY_TYPOS = {
  'gmail.co': 'gmail.com', 'aol.co': 'aol.com', 'yahoo.co': 'yahoo.com',
  'hotmail.co': 'hotmail.com', 'outlook.co': 'outlook.com', 'icloud.co': 'icloud.com',
};

// Provider names that run real mail domains in many countries (yahoo.ca,
// hotmail.fr, outlook.de, live.co.uk): an exact provider name with another
// ending is someone's real address, not a typo of the .com.
const MULTI_COUNTRY_PROVIDERS = new Set(['yahoo', 'hotmail', 'outlook', 'live', 'msn', 'aol', 'ymail', 'rocketmail', 'btinternet', 'sky', 'gmx', 'mail', 'proton', 'protonmail']);

// Top-level domains that do not exist and are one slip from .com / .net.
const BAD_TLDS = { con: 'com', cmo: 'com', cpm: 'com', vom: 'com', xom: 'com', ocm: 'com', comm: 'com', coom: 'com', cim: 'com', ner: 'net', nte: 'net', nett: 'net' };

// Reserved for tests (RFC 2606/6761) or our own test runs; mail there never arrives.
const RESERVED_TLDS = new Set(['test', 'invalid', 'example', 'localhost', 'local']);
const FAKE_DOMAINS = new Set(['bsc-test.dev', 'example.com', 'example.org', 'example.net', 'me.alone', 'test.com']);

// Own keys only: a domain like "foo.constructor" must not match Object.prototype.
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function split(email) {
  if (typeof email !== 'string') return null;
  const e = email.trim();
  const at = e.lastIndexOf('@');
  if (at < 1 || at === e.length - 1 || /\s/.test(e)) return null;
  // The local part keeps its case (some readers type Jane@); domains do not have one.
  return { local: e.slice(0, at), domain: e.slice(at + 1).toLowerCase().replace(/\.$/, '') };
}

// Optimal string alignment distance (adjacent swaps count as one edit).
function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

/** Corrected domain when the fix is certain (explicit typo or a TLD that does not exist), else null. */
function certainDomainFix(domain) {
  if (COMMON_DOMAINS.includes(domain)) return null;
  if (has(DOMAIN_TYPOS, domain)) return DOMAIN_TYPOS[domain];
  const dot = domain.lastIndexOf('.');
  if (dot > 0) {
    const tld = domain.slice(dot + 1);
    if (has(BAD_TLDS, tld)) {
      const sld = domain.slice(0, dot);
      // comcast.con means comcast.net: prefer the provider's real TLD.
      const known = COMMON_DOMAINS.find((d) => d.slice(0, d.lastIndexOf('.')) === sld);
      if (known) return known;
      const fixed = `${sld}.${BAD_TLDS[tld]}`;
      return has(DOMAIN_TYPOS, fixed) ? DOMAIN_TYPOS[fixed] : fixed;
    }
  }
  return null;
}

/** Likely-intended domain for a sign-up hint, or null. Includes the certain fixes. */
function likelyDomainFix(domain) {
  const certain = certainDomainFix(domain);
  if (certain) return certain;
  if (COMMON_DOMAINS.includes(domain)) return null;
  // Gmail and iCloud only exist at .com (gmail.fr, icloud.net are slips).
  const m = /^(gmail|icloud)\.[a-z.]+$/.exec(domain);
  if (m) return `${m[1]}.com`;
  if (has(HINT_ONLY_TYPOS, domain)) return HINT_ONLY_TYPOS[domain];
  if (MULTI_COUNTRY_PROVIDERS.has(domain.split('.')[0])) return null;
  let best = null;
  for (const target of FUZZY_TARGETS) {
    const dist = distance(domain, target);
    if (dist === 1 || (dist === 2 && target.length >= 11)) {
      if (!best || dist < best.dist) best = { target, dist };
    }
  }
  return best ? best.target : null;
}

/** "name@gmail.com" when the address looks mistyped, else null. For a hint only; never blocks. */
function suggestEmailFix(email) {
  const p = split(email);
  if (!p || (!p.domain.includes('.') && !has(DOMAIN_TYPOS, p.domain))) return null;
  const fixed = likelyDomainFix(p.domain);
  return fixed ? `${p.local}@${fixed}` : null;
}

/** Corrected address when the typo is certain enough to fix without asking, else null. */
function certainEmailFix(email) {
  const p = split(email);
  if (!p) return null;
  const fixed = certainDomainFix(p.domain);
  return fixed ? `${p.local}@${fixed}` : null;
}

/** Test, reserved or plainly fake address that can never receive mail. */
function isFakeEmail(email) {
  const p = split(email);
  if (!p) return false;
  if (FAKE_DOMAINS.has(p.domain)) return true;
  const tld = p.domain.slice(p.domain.lastIndexOf('.') + 1);
  return RESERVED_TLDS.has(tld);
}

module.exports = { suggestEmailFix, certainEmailFix, isFakeEmail, COMMON_DOMAINS, DOMAIN_TYPOS, HINT_ONLY_TYPOS };
