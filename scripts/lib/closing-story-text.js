'use strict';
/**
 * closing-story-text.js: which run-end dates a news story gives, from its text alone.
 *
 * Shared by the pinned-date press check (pinned-closing-extension.js, where this began, BRO-9936) and
 * the held-article check (held-extension-claims.js, BRO-10083). No network and no model code here, so a
 * script that only reads files does not pull in the scraper and its secrets.
 */
const { isCastRunQuote } = require('./closing-audit-triage');

const LONDON = new Set(['west-end', 'off-west-end']);
const MAX_EXTENSION_DAYS = 370; // Operation Mincemeat's 13th extension added 196 days

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MON = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
const DAY = '(\\d{1,2})(?:st|nd|rd|th)?(?!\\d)';
const LEAD = '\\b(?:through(?: to)?|thru|until|till|to|(?:final|last) (?:\\w+ )?(?:performance|show|bow)(?: (?:will be|is(?: now)?(?: set for)?|at (?:the )?[^.,;]{2,40}?))?(?: on)?|closing night (?:is|will be)|closing date (?:of|is)|(?:clos(?:e|es|ing)|shutter(?:s|ing)?|ends?|conclud(?:e|es|ing))(?: (?:its|the|their) (?:\\w+ ){0,2}run)?(?: at (?:the )?[^.,;]{2,40}?)?(?: on)?)\\s+(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day,?\\s+)?(?:the )?';
const END_RE = new RegExp(`${LEAD}(?:${MON}\\s+${DAY}|${DAY}\\s+(?:of )?${MON})(?:,?\\s+(20\\d\\d))?`, 'gi');
const ENDS = /\bclos(?:e|es|ing)\b|\bend(?:s|ing)?\b|\bfinal\b|\bcancel|\bshorten|\bcuts?\b|\bearly\b|\bshutter/i;
// "West End" is a place, not an ending.
const saysEnding = t => ENDS.test(String(t || '').replace(/west[\s-]end/gi, ' '));
const CAST_SENTENCE = /\b(?:role|engagement|join(?:s|ing)?|steps? in|guest|as (?:previously )?[A-Z][a-z]+ [A-Z][a-z]+ and)\b/;

const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const fold = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();

/** Run-end dates later than `after` (and earlier than `before`, when given) that the article's own sentences give, cast stints and other cities left out. */
function laterRunEnds(text, { after, before = null, publishedAt, london }) {
  const elsewhere = london ? /\bbroadway\b|\bnew york\b|\btour\b/i : /\bwest end\b|\blondon\b|\btour\b/i;
  const out = new Set();
  // "Jan. 24" must not end a sentence.
  const flat = text.replace(new RegExp(`\\b(${MONTHS.join('|')}|sept)\\.`, 'gi'), '$1');
  for (const sentence of flat.split(/[.!?](?:["')\u201d\u2019]*)\s+/)) {
    if (isCastRunQuote(sentence) || CAST_SENTENCE.test(sentence) || elsewhere.test(sentence)) continue;
    for (const m of sentence.replace(/west[\s-]end/gi, 'WestEnd').matchAll(END_RE)) {
      const mon = MONTHS.indexOf((m[1] || m[4]).slice(0, 3).toLowerCase()) + 1;
      const md = `${String(mon).padStart(2, '0')}-${String(m[2] || m[3]).padStart(2, '0')}`;
      let year = Number(m[5]) || null;
      if (!year) {
        const y = Number(publishedAt.slice(0, 4));
        year = `${y}-${md}` >= publishedAt ? y : y + 1;
        // "closing December 15" in a December 22 story is last week, not next year.
        if (`${year}-${md}` > addDays(publishedAt, 270)) continue;
      }
      const date = `${year}-${md}`;
      const t = new Date(`${date}T00:00:00Z`);
      if (Number.isNaN(t.getTime()) || t.toISOString().slice(0, 10) !== date) continue;
      if (date > after && (before ? date < before : date <= addDays(after, MAX_EXTENSION_DAYS))) out.add(date);
    }
  }
  return [...out];
}

module.exports = { LONDON, ENDS, saysEnding, addDays, fold, laterRunEnds };
