'use strict';
/**
 * Coded characters and two script crumbs in stored review text (BRO-10127):
 * "&#8216;", "&amp;", "&raquo;" kept as written, the Akismet form script
 * (a CDATA-wrapped document.getElementById("ak_js_1") call) and the Google
 * Analytics bootstrap ("window.dataLayer = ... gtag('config', ...)").
 *
 * Pure, no I/O. leaked-html-tags.js applies it on fetch, on every save and in
 * the backlog cleanup.
 */

const { decodeHtmlEntities } = require('./text-cleaning');

const EXTRA = {
  raquo: '»', laquo: '«', rsaquo: '›', lsaquo: '‹', deg: '°', bull: '•', middot: '·',
  thinsp: ' ', ensp: ' ', emsp: ' ', frac12: '½', times: '×', prime: '′', iexcl: '¡', iquest: '¿',
};
const EXTRA_RE = new RegExp(`&(${Object.keys(EXTRA).join('|')});`, 'g');

// "&#151;" is a Windows-1252 code that browsers show as a dash, not a control character.
const CP1252 = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ';
const C1_RE = /&#(?:(1[2-5]\d)|x([89][0-9a-f]));/gi;
const fromCp1252 = (m, dec, hex) => {
  const c = dec ? Number(dec) : parseInt(hex, 16);
  return c >= 128 && c <= 159 ? CP1252[c - 128] : m;
};

const AKISMET_RE = /(?<![ \t])[ \t]*(?:Δ[ \t]*)?\/\*\s*<!\[CDATA\[\s*\*\/\s*document\.getElementById\(\s*["']ak_js_\d+["'][^<]{0,200}?\/\*\s*\]\]>\s*\*\//g;
const GTAG_RE = /(?<![ \t])[ \t]*window\.dataLayer\s*=\s*window\.dataLayer\s*\|\|\s*\[\];?(?:\s*function gtag\(\)\s*\{\s*dataLayer\.push\(arguments\);?\s*\})?\s*gtag\(\s*['"]js['"],\s*new Date\(\)\s*\);?(?:\s*gtag\(\s*['"]config['"],\s*['"][\w-]+['"]\s*\);?)*/g;

/** Entities decoded, repeating for double-escaped ones ("&amp;#8217;"). */
function decodeStoredEntities(text) {
  if (typeof text !== 'string' || !text.includes('&')) return text;
  let out = text;
  for (let i = 0; i < 3; i++) {
    const next = decodeHtmlEntities(out.replace(C1_RE, fromCp1252)).replace(EXTRA_RE, (m, name) => EXTRA[name]);
    if (next === out) break;
    out = next;
  }
  return out === text ? text : out.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ');
}

function stripScriptCrumbs(text) {
  if (typeof text !== 'string') return text;
  const out = text.replace(AKISMET_RE, '').replace(GTAG_RE, '');
  return out === text ? text : out.trim();
}

const hasCodedText = (text) => typeof text === 'string'
  && (decodeStoredEntities(text) !== text || stripScriptCrumbs(text) !== text);

module.exports = { decodeStoredEntities, stripScriptCrumbs, hasCodedText };
