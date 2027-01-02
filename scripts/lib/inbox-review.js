'use strict';
/**
 * inbox-review.js (BRO-9308): pure rules for the daily inbox reviewer.
 *
 * What it is for (owner, Dec 15 2026): read what the owner's automated emails REPORT (an
 * affiliate report showing a 46% drop with a "partial data" warning, failed or late jobs,
 * numbers that disagree, work stalled for weeks) and get each real problem fixed, so he never
 * has to spot it and ask a session. It does not grade how the emails are written: he called
 * that ridiculous, the emails rarely change. The Dec 14 wording rules below (RULES,
 * deterministicChecks, buildPanelPrompt) are no longer run; they stay for reference until removed.
 *
 * Flow (runner: scripts/inbox-review.js): for each report email, one model lists the problems it
 * shows (buildIssuePrompt). Each candidate then goes to the panel (buildVerifyPrompt): is it real
 * and actionable, is open work already handling it, is it the same as one found earlier this run.
 * It stands on a 2-of-3 vote. Real, unhandled problems become fix cards (issueCardFor).
 * No I/O here, so the tests require() the real rules (CLAUDE.md section 15).
 */

const { classifySubject } = require('./scheduled-email-count-rules');
const { foldDiacritics } = require('./title-match');
const { isTerminalStateType } = require('./linear-state-types');
const { minReviews: minAudienceReviews } = require('../../src/config/audience-grade.json');
const { predictionExplanation } = require('./opening-digest-predictions');

const KEY_PREFIX = 'inbox-review';

// The owner's rules, each a stable key so findings from different models and days group.
// The text is what the panel reads; `fix` is what the worker card asks for.
const RULES = {
  'jargon': {
    text: 'Internal jargon the owner would not know: card ids (BRO-1234), file paths, script or workflow names, internal system names ("lane", "Codex", outlet ids like "nysr"), unexplained abbreviations.',
    fix: 'Say it in plain words or drop it. Card ids and paths never appear in the body.',
  },
  'ai-tone': {
    text: 'Reads like AI or corporate copy: "not X, but Y", hollow intensifiers (truly, genuinely), words like delve/robust/leverage/landscape, formal or stiff phrasing, "we" where the owner (one person) would say "I".',
    fix: 'Rewrite in the owner\'s voice: direct, casual, varied sentence length. (Em dashes are fine in emails to the owner.)',
  },
  'number-no-context': {
    text: 'A number with no context: the reader cannot tell if it is good, bad, normal or what changed (a count with no comparison, a percentage with no baseline, a bucket count with no explanation of what is in it).',
    fix: 'Give every number its comparison or meaning in the same sentence, or cut it.',
  },
  'false-precision': {
    text: 'An estimate stated as an exact figure (e.g. "7 cents on the dollar", "72% recouped", "$196.0M") when the underlying data is an estimate or rough; estimates should be ranges or rounded, with the uncertainty said plainly.',
    fix: 'Show estimates as ranges or round numbers and say they are estimates.',
  },
  'prose-wall': {
    text: 'A list of figures or comparisons written as paragraphs where a small table, chart or bullet list would read faster on a phone.',
    fix: 'Turn repeated figures into a table, chart or short list.',
  },
  'redundant': {
    text: 'Repeats another email the owner got in the same period (same numbers or same message), or says the same thing twice inside one email.',
    fix: 'Cut the repeated part so each email says something the other does not. Never stop sending an email the owner gets; he wants them all.',
  },
  'stale-or-wrong': {
    text: 'A stated fact that is out of date or contradicted by live data or by another email (a decision that is already answered, a score that changed, a count that does not match).',
    fix: 'Read the live source at send time and never state a fact the live data contradicts.',
  },
  'misleading-alarm': {
    text: 'Treats a normal, expected pattern as a problem (e.g. traffic falling after a show\'s opening week, a seasonal dip, a quiet week with no openings) or alarms without saying whether anything needs doing.',
    fix: 'Compare against the expected pattern and only flag what is unusual for that pattern.',
  },
  'dead-end': {
    text: 'Points the owner somewhere else instead of telling him ("see the attached report", "listed in the attachment", "see the card") for something he needs to understand, or gives a count with no way to see what it is.',
    fix: 'Say the thing in the email itself; a link or attachment is extra detail, never the only place.',
  },
  'asks-owner-wrongly': {
    text: 'Asks the owner to decide or do something his standing rules give to automation (e.g. review texts waiting for his yes or no, which models settle), or asks without a recommendation and a default.',
    fix: 'Route it to the automated owner (model vote, worker card) and stop asking the owner.',
  },
  'reader-voice': {
    text: 'A reply draft to a reader that breaks the owner\'s voice: em dashes, full name greeting instead of first name, "we" instead of "I", a trademark sign, corporate tone, signed anything but "Tom", or not a reply in the reader\'s own Formspree email thread.',
    fix: 'Draft as Tom: "Hi <first name>,", I not we, casual and grateful, sign "Tom", reply in the reader\'s thread.',
  },
};
const RULE_KEYS = Object.keys(RULES);

// Generators that scheduled-email-count-rules.js does not know (event emails, previews,
// drafts). Only the anchored tracker subject takes precedence over classifySubject.
const EXTRA_GENERATORS = [
  // BRO-9852: the watcher files its own investigation card for these (BRO-9837). See isReport for the exception.
  { key: 'app-watch-alert', label: 'iPhone app watch alerts', script: 'scripts/app-health-watch.js', pattern: /^(?:App watch:|iPhone app: \d+ people had crashes)/i },
  // This report is produced by the private tracker.
  { key: 'private-tracker', label: 'Tracker update', location: 'the private tracker', pattern: /^Broadway tracker updated\b/i },
  { key: 'owner-decision-email', label: 'Decision emails', script: 'scripts/send-owner-decision-emails.js', pattern: /^(?:Decision needed:|\d+ decisions? (?:are|is) (?:still )?waiting on you)/i },
  { key: 'traffic-report', label: 'Weekly traffic email', script: 'scripts/email-traffic-report.js', pattern: /^Your traffic, week of/i },
  { key: 'money-monthly', label: 'Money Scorecard monthly email', script: 'scripts/money-monthly/lib.js', pattern: /Money Scorecard,/i },
  { key: 'money-signup', label: 'Money sign-up notice', script: 'scripts/lib/money-signup-notify.js', pattern: /^(?:New|\d+ new) Profitability Scorecard sign-up/i },
  { key: 'reader-feedback-status', label: 'Reader feedback status emails', script: 'scripts/lib/owner-email-thread.js', pattern: /^Reader feedback:/i },
  { key: 'reader-reply-notice', label: 'Old "Draft reply" emails', script: 'scripts/lib/feedback-reply-drafts.js', pattern: /^Draft reply:/i },
  { key: 'opening-broadcast-draft', label: 'Opening-night newsletter drafts', script: 'scripts/send-opening-night-broadcast.js', pattern: /opening-night (?:draft|email)|\[DRAFT\]|\[PREVIEW/i },
  { key: 'missed-broadcast', label: 'Missed opening-night email alerts', script: 'scripts/lib/missed-broadcasts.js', pattern: /Opening-night email (?:still )?not (?:out|sent)/i },
  { key: 'land-live', label: '"Live" landing notices', script: 'scripts/lib/owner-alert-router.js', pattern: /^✅ Live:/ },
];

const OWNER_DOMAIN = /@broadwayscorecard\.com$/i;
// The reviewer's own daily note: never judged (it would file cards against itself).
const OWN_NOTE = /^Inbox check:/;

/** Which generator wrote this email: {key,label,script} or an 'unknown' bucket. PURE. */
function generatorFor(email) {
  const subject = String(email.subject || '').replace(/^(?:Re|Fwd):\s*/i, '');
  if (email.kind === 'reader-draft') return { key: 'reader-reply-draft', label: 'Reader reply drafts', script: 'scripts/draft-fixed-replies.js' };
  // BRO-10072. A forwarding prefix or an embedded label such as "Daily Digest:"
  // must not let the broader matchers treat a tracker finding as public.
  const normalized = subject.normalize('NFKC').trimStart();
  // Consume each reply/forward prefix once, even on very long threads.
  const prefix = /(?:re|fwd?)\s*:\s*/iy;
  let start = 0;
  while (prefix.test(normalized)) start = prefix.lastIndex;
  const trackerSubject = normalized.slice(start);
  const tracker = EXTRA_GENERATORS.find((g) => g.key === 'private-tracker' && g.pattern.test(trackerSubject));
  const s = !tracker && classifySubject(subject);
  if (s) return { key: s.key, label: s.label, script: s.script };
  const x = tracker || EXTRA_GENERATORS.find((g) => g.pattern.test(subject));
  if (x) return { key: x.key, label: x.label, script: x.script, ...(x.location ? { location: x.location } : {}) };
  return { key: 'unknown', label: 'Other automated email', script: null };
}

/** True for a message one of the site's own senders wrote to the owner. PURE. */
function isAutomated(from) {
  const addr = String(from || '').replace(/^.*<|>.*$/g, '').trim();
  return OWNER_DOMAIN.test(addr);
}

// ── Deterministic checks ────────────────────────────────────────────────────

const EM_DASH = /—|&mdash;|&#8212;/;
const SPACED_EN_DASH = /\s–\s/;
const CARD_ID = /\bBRO-\d{2,6}\b/;
const PATHISH = /\b(?:scripts|src|data|docs|memory)\/[\w./-]+\.(?:js|mjs|ts|tsx|json|md|yml)\b|\.github\/workflows\/[\w.-]+\.yml/;
const SLOP = /\b(?:truly|genuinely|delve|robust|leverag(?:e|es|ed|ing)|tapestry|realm|moreover|furthermore|worth noting|it'?s not just)\b/i;
const ONE_PLURAL = /\b1 (?:days|hours|cards|reviews|decisions|shows|visits|items|weeks|issues)\b/;
const DEAD_END = /\b(?:the attached report lists|listed in the attached|see the attach|tap the attachment)\b/i;
const OWNER_DECIDES_REVIEWS = /\breview texts? (?:are |is )?waiting for your (?:yes|answer|decision)|waiting for your yes or no\b/i;

/** Strip URLs so ids inside links do not count as jargon in the visible text. PURE. */
function visibleText(text) {
  return String(text || '').replace(/https?:\/\/\S+/g, ' ');
}

function quoteAround(text, re) {
  const m = re.exec(text);
  if (!m) return '';
  const start = Math.max(0, m.index - 50);
  return text.slice(start, m.index + m[0].length + 50).replace(/\s+/g, ' ').trim();
}

/** The owner's own words in a reply: drops the quoted message ("On ... wrote:" and ">" lines). PURE. */
function ownWords(text) {
  // Line-anchored so a newsletter sentence like "On Friday the Times wrote:" is never cut; the marker
  // may wrap onto a second line (Gmail wraps long headers).
  return String(text || '').replace(/(?:^|\n)[ \t]*On [^\n]{5,200}?(?:\n[^\n]{0,120}?)? wrote:[\s\S]*$/, '').split('\n').filter((l) => !/^\s*>/.test(l)).join('\n');
}

/** Mail from the site's form, or from or to a site address. A reader writing to hi@ counts (only the sender was read, so one was missed). PURE. */
const isSiteMessage = ({ from = '', to = '', cc = '' }) => /formspree/i.test(from) || /@broadwayscorecard\.com/i.test(`${from} ${to} ${cc}`);

const DRAFT_DAYS = 14;
/**
 * Does a draft in the owner's folder wait on him? One in a site thread, or whose subject or own words name the site.
 * RULE21 BRO-10468: only the body was read, so a volunteer's weekly-sheet reply that named the site in its subject never
 * counted. Past a week only a reply still counts; a loose draft that old is a note to himself. PURE.
 */
function countsAsReplyDraft({ siteThread = false, threaded = null, subject = '', body = '', at = 0 }, nowMs = Date.now()) {
  const days = (nowMs - at) / 86400e3;
  if (days > DRAFT_DAYS || (days > 7 && !threaded)) return false;
  return siteThread || /scorecard/i.test(subject) || /scorecard/i.test(ownWords(body));
}

/** The thread's newest sent or received message is the owner's. A draft is not an answer. PURE. */
function threadSettled(messages) {
  const sent = messages.filter((m) => !(m.labelIds || []).includes('DRAFT'));
  const last = sent[sent.length - 1];
  return !!(last && (last.labelIds || []).includes('SENT'));
}

/** HTML to text that keeps line breaks (br, p, div, li, blockquote), so signatures and lists survive. PURE. */
function htmlToLines(html) {
  const named = { nbsp: ' ', lt: '<', gt: '>', quot: '"', apos: "'", rsquo: '\u2019', lsquo: '\u2018', rdquo: '\u201d', ldquo: '\u201c', mdash: '\u2014', ndash: '\u2013', hellip: '\u2026', trade: '\u2122', copy: '\u00a9', amp: '&' };
  const cp = (n) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '');
  return String(html || '')
    // A reply's quoted message (Gmail marks it) never counts as the owner's words, marker or not.
    .replace(/<(?:div|blockquote)\b[^>]*class="[^"]*\bgmail_(?:quote|extra)\b[\s\S]*$/i, '')
    .replace(/<(style|script|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote|table|header|footer|section|article)\s*>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<[^>]+>/g, '')
    // One pass, so "&amp;lt;" becomes "&lt;" and is not decoded twice.
    .replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (m, d, h, n) => (d ? cp(Number(d)) : h ? cp(parseInt(h, 16)) : (named[n.toLowerCase()] ?? m)))
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Findings certain from the text alone. email: {subject, body, kind, to?, firstName?, threaded?}.
 * Returns [{rule, quote, why}]. PURE.
 */
function deterministicChecks(email) {
  const out = [];
  const subject = String(email.subject || '');
  const full = visibleText(email.body);
  // A reply draft quotes the reader's message below the owner's words: judge only his own words.
  const body = email.kind === 'reader-draft' ? ownWords(full) : full;
  const all = `${subject}\n${body}`;
  const add = (rule, re, why, src = all) => { if (re.test(src)) out.push({ rule, quote: quoteAround(src, re), why }); };

  // Em dashes: fine in the owner's own emails (owner, Dec 14 2026); never in words sent in his name.
  if (email.kind === 'reader-draft') {
    add('reader-voice', EM_DASH, 'em dash in a reply that goes out in the owner\'s name');
    add('reader-voice', SPACED_EN_DASH, 'spaced en dash, an em dash in disguise');
  }
  add('ai-tone', SLOP, 'AI-sounding word');
  add('jargon', CARD_ID, 'card id in the visible text', body);
  add('jargon', PATHISH, 'file path in the visible text', body);
  add('number-no-context', ONE_PLURAL, 'broken plural ("1 days")');
  add('dead-end', DEAD_END, 'points to an attachment instead of saying it', body);
  add('asks-owner-wrongly', OWNER_DECIDES_REVIEWS, 'asks the owner to rule on review texts, which models settle (owner rule, Dec 13)', body);

  if (email.kind === 'reader-draft') {
    const own = body;
    const greet = /^\s*(?:Hi|Hello|Dear|Hey)\s+([A-Z][\w'-]+)(\s+[A-Z][\w'-]+)?\s*,/m.exec(own);
    if (greet && greet[2]) out.push({ rule: 'reader-voice', quote: greet[0].trim(), why: 'greets the reader by full name' });
    if (/\b(?:we|we've|we're|our|us)\b/i.test(own)) out.push({ rule: 'reader-voice', quote: quoteAround(own, /\b(?:we|we've|we're|our|us)\b/i), why: '"we" instead of "I"' });
    if (/[™®]/.test(own)) out.push({ rule: 'reader-voice', quote: quoteAround(own, /[™®]/), why: 'trademark sign' });
    if (!/\n\s*Tom\s*$/.test(own.trimEnd() + '\n')) {
      if (!/(?:^|\n)\s*Tom\s*(?:\n|$)/.test(own)) out.push({ rule: 'reader-voice', quote: own.trim().split('\n').slice(-1)[0].slice(0, 80), why: 'not signed "Tom"' });
    }
    if (email.threaded === false) out.push({ rule: 'reader-voice', quote: subject, why: 'a loose draft, not a reply in the reader\'s Formspree thread' });
  }
  if (email.kind !== 'reader-draft' && /^Draft reply:/i.test(subject)) {
    out.push({ rule: 'reader-voice', quote: subject, why: 'an email describing a reply instead of a real Gmail draft in the reader\'s thread' });
  }
  return out;
}

// ── Facts against live data ─────────────────────────────────────────────────

/**
 * Show-score claims like "HOLE! scores 83/100" or "A View from the Bridge (83/100)".
 * Returns [{title, score}]. PURE.
 */
function scoreClaims(text) {
  const out = [];
  const t = String(text || '');
  const re = /([A-Z][^()\n:]{1,60}?)\s+(?:\((\d{1,3})\/100\)|scores (\d{1,3})\/100)/g;
  let m;
  while ((m = re.exec(t))) out.push({ title: m[1].replace(/^(?:Updated Reddit post|Reddit post ready|Still ready to post):\s*/i, '').trim(), score: Number(m[2] || m[3]) });
  return out;
}

const norm = (s) => foldDiacritics(String(s || '')).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Compare claims against live scores. shows: [{t (title), cs (critic score), od (opening date)}].
 * An email older than the live data may have been right when sent; flag only a gap of 2+ points
 * on an email from the last `freshHours` (the owner reads it now). PURE.
 */
function checkScoreClaims(email, shows, { nowMs = Date.now(), freshHours = 36 } = {}) {
  if (!Array.isArray(shows) || !shows.length) return [];
  if (nowMs - (email.at || 0) > freshHours * 3600e3) return [];
  const out = [];
  for (const c of scoreClaims(`${email.subject}\n${visibleText(email.body)}`)) {
    const hits = shows.filter((s) => norm(s.t) === norm(c.title) && typeof s.cs === 'number');
    if (hits.length !== 1) continue; // ambiguous title (revivals) or unknown: never guess
    const live = Math.round(hits[0].cs);
    if (Math.abs(live - c.score) >= 2) out.push({ rule: 'stale-or-wrong', quote: `${c.title} ${c.score}/100`, why: `live Critic Score is ${live}` });
  }
  return out;
}

/**
 * A decision email naming a card that was already finished when the email went out, or a count
 * of decisions that does not match the live list. An answer the owner gave after the email
 * arrived does not make it wrong, so a card closed later is never flagged and the count is only
 * compared on an email from the last `countFreshHours`.
 * facts: {cardStates: {BRO-N: {type, completedAt} | stateType}, openDecisions: n}. PURE.
 */
function checkDecisionFacts(email, facts = {}, { nowMs = Date.now(), countFreshHours = 6 } = {}) {
  const out = [];
  const subject = String(email.subject || '');
  const raw = `${subject}\n${email.body || ''}`;
  const asks = /decision|waiting on you|for you/i.test(subject);
  if (asks && facts.cardStates) {
    const ids = [...new Set(raw.match(/\bBRO-\d+\b/g) || [])];
    for (const id of ids) {
      const raw0 = facts.cardStates[id];
      const st = raw0 && typeof raw0 === 'object' ? raw0.type : raw0;
      const closedAt = raw0 && typeof raw0 === 'object' ? Date.parse(raw0.completedAt || raw0.canceledAt || '') : NaN;
      if (!(closedAt < (email.at || 0))) continue; // closed after the email (or unknown when): it was right when sent
      if (isTerminalStateType(st)) out.push({ rule: 'stale-or-wrong', quote: `${subject.slice(0, 80)} (${id})`, why: `asks about a card that is already ${st === 'completed' ? 'done' : 'closed'}` });
    }
  }
  const m = /\b(\d+) decisions? (?:for you|(?:are |is )?(?:still )?waiting on you)/i.exec(subject);
  if (m && typeof facts.openDecisions === 'number' && Number(m[1]) !== facts.openDecisions && (nowMs - (email.at || 0)) < countFreshHours * 3600e3) {
    out.push({ rule: 'stale-or-wrong', quote: m[0], why: `the live decision list has ${facts.openDecisions}` });
  }
  return out;
}

// ── The model panel ─────────────────────────────────────────────────────────

const MAX_BODY = 7000;
// A long body is cut for the models; say so, or the cut reads as a broken report (Dec 15 dry run).
const CUT_NOTE = '\n[Shortened here for length by the reviewer. The email itself goes on; a cut-off ending is not a problem in the report.]';
const clip = (text) => (text.length > MAX_BODY ? text.slice(0, MAX_BODY) + CUT_NOTE : text);

/**
 * What may leave for the model vendors: email text with contact details and other people's
 * words taken out. Drops quoted messages ("On ... wrote:" and ">" lines), masks addresses,
 * phone numbers, labelled name/contact fields and the name after a greeting. The rules the
 * models judge (tone, jargon, numbers) never need any of these. PURE.
 */
// Broad on purpose (a missed phone number goes to three vendors); dates and ids are kept by phoneOrKeep.
// Phone shapes, not digit runs: a digit-run rule either missed numbers after "Tel." or ","
// or ate report figures ("$128.26\n24 conversions", tab-separated table rows) (Dec 15).
const EXT = String.raw`(?:\s*(?:x|ext\.?|extension)\s*\d{1,5})?`;
const PHONE_PATTERNS = [
  // US/Canada: (212) 555-1234, 212.555.1234, 212/555/1234, 1-212-555-1234, +1 212 555 1234, 2125551234
  new RegExp(String.raw`(?<!\d)(?:\+?1[\s.\-/]?)?\(?\d{3}\)?[\s.\-/]?\d{3}[\s.\-/]?\d{4}${EXT}(?!\d)`, 'gi'),
  // International with a leading +: +44 20 7946 0958, +33 1 23 45 67 89
  new RegExp(String.raw`\+\d{1,3}(?:[\s.\-]?\(?\d{1,4}\)?){2,5}${EXT}(?!\d)`, 'gi'),
  // National numbers with a trunk 0 (UK and most of Europe): 020 7946 0958, 07700 900123
  /(?<![\d$.,])0\d{2,4}[\s-]?\d{3,6}(?:[\s-]?\d{3,4})?(?!\d|\.\d)/g,
  // Local seven digits with a separator: 555-1234, 555.1234
  /(?<![\d$.,])\d{3}[-.]\d{4}(?![\d%]|\.\d)/g,
  // Anything labelled as a phone number, whatever its shape
  /\b(?:tel|phone|mobile|cell|fax|whatsapp|call me at|text me at)\b[\s.:#,]*\+?[\d][\d\s().\-/]{5,}\d/gi,
];
const scrubPhones = (t) => PHONE_PATTERNS.reduce((acc, re) => acc.replace(re, (m) => (/^\(?\d{4}-\d{2}-\d{2}/.test(m.trim()) || (/^0/.test(m) && !/^\d{10,11}$/.test(m.replace(/\D/g, ''))) ? m : m.replace(/\+?[\d(][\d\s().\-/]*\d(?:\s*(?:x|ext\.?|extension)\s*\d{1,5})?/i, '<phone>'))), t);
function scrubForModels(text) {
  return scrubPhones(ownWords(String(text || ''))
    // Links: keep where they go, drop query strings (tracking noise, tokens, subscriber ids).
    .replace(/(https?:\/\/[^\s?#)>\]]+)[?#][^\s)>\]]*/g, '$1')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>')
    .replace(/^(\s*(?:name|full name|from|reply-to|e-?mail|phone|address|sender)\s*:).*$/gim, '$1 <redacted>')
    // The owner's own name is not private; a reader's is.
    .replace(/^(\s*(?:Hi|Hello|Dear|Hey))\s+(?!Tom\b(?!\s+[A-Z]))[A-Z][\w'-]+(?:\s+[A-Z][\w'-]+)?/gm, '$1 <name>'));
}

/** Things that look like problems in a plain-text read but are expected (dry run Dec 14: 48 of 52 flagged). */
const EXPECTED = [
  '<name>, <email>, <phone> and <redacted> are privacy placeholders added before you saw the email. Never flag them.',
  'Links are shown as bare addresses with tracking removed. A link address is not visible text: never flag what is inside one.',
  'A subject starting [Test, [PREVIEW, [Preview] or [DRAFT] is a deliberate preview of a reader email, sent to Tom to look over. Several previews of one email are expected, not redundant. Judge the content as its readers will see it.',
  'Score badges read as "82 Critics", "85/100" or a letter grade in plain text. That is the site\'s badge, not a number without context.',
  'The wordmark "BroadwayScorecard\u2122" with its trademark sign is the brand. Do not flag it.',
  'Tom posts to Reddit himself by choice. A Reddit-ready email that asks him to post, explains why the post should work, or suggests another subreddit is expected. A second email for the same show in one day can still be redundant.',
  'Newsletter and opening-night drafts are sent by Tom himself from Resend (the email service) on purpose, as a safety rule. Naming Resend, linking the draft, or offering other subject lines is expected.',
];

/** The prompt one model answers for one email. guidelines: the owner's written rules (text). PURE. */
function buildPanelPrompt(email, { guidelines = '', otherSubjects = [], factsNote = '' } = {}) {
  const rules = RULE_KEYS.map((k) => `- ${k}: ${RULES[k].text}`).join('\n');
  const body = clip(scrubForModels(email.body));
  return [
    'You review one automated email sent to Tom, the owner of Broadway Scorecard (a theater review aggregator he runs alone).',
    'Tom is not technical and reads email on his phone. Read this email the way he would and list only problems he would object to.',
    '',
    'His written rules:',
    guidelines.slice(0, 6000),
    '',
    'Problem types (use these keys exactly):',
    rules,
    '',
    'Expected, never a problem:',
    EXPECTED.map((x) => `- ${x}`).join('\n'),
    '',
    otherSubjects.length ? `Other automated emails he got in the same period (for spotting redundancy):\n${otherSubjects.slice(0, 40).map((s) => `- ${scrubForModels(s)}`).join('\n')}\n` : '',
    factsNote ? `Live facts as of now:\n${factsNote}\n` : '',
    `EMAIL (${email.kind === 'reader-draft' ? 'a reply draft to a reader, for Tom to send' : 'sent to Tom'}, ${new Date(email.at || 0).toISOString().slice(0, 16)}Z)`,
    `Subject: ${scrubForModels(email.subject)}`,
    body,
    '',
    'Answer with JSON only: {"findings":[{"rule":"<key>","quote":"<exact words from the email, max 120 chars>","why":"<one plain sentence>"}]}',
    'Quote the email exactly. Do not invent problems; an email with nothing wrong gets {"findings":[]}. At most 6 findings, most important first.',
  ].join('\n');
}

/** Parse one model's answer to [{rule,quote,why}] or null when unreadable. PURE. */
function parsePanelAnswer(text) {
  const s = String(text || '');
  const i = s.indexOf('{');
  const j = s.lastIndexOf('}');
  if (i < 0 || j <= i) return null;
  let j2;
  try { j2 = JSON.parse(s.slice(i, j + 1)); } catch { return null; }
  if (!j2 || !Array.isArray(j2.findings)) return null;
  return j2.findings
    .filter((f) => f && RULE_KEYS.includes(f.rule))
    .slice(0, 6)
    .map((f) => ({ rule: f.rule, quote: String(f.quote || '').slice(0, 160), why: String(f.why || '').slice(0, 240) }));
}

/**
 * Keep a rule for an email only when at least `quorum` models raised it. votes: [{model, findings|null}].
 * Returns [{rule, quote, why, models:[...]}]. PURE.
 */
function mergePanel(votes, { quorum = 2 } = {}) {
  const by = new Map();
  for (const v of votes) {
    if (!v || !Array.isArray(v.findings)) continue;
    const seen = new Set();
    for (const f of v.findings) {
      if (seen.has(f.rule)) continue;
      seen.add(f.rule);
      const e = by.get(f.rule) || { rule: f.rule, quote: f.quote, why: f.why, models: [] };
      e.models.push(v.model);
      by.set(f.rule, e);
    }
  }
  const answered = votes.filter((v) => v && Array.isArray(v.findings)).length;
  const need = Math.min(quorum, Math.max(answered, 1));
  return [...by.values()].filter((e) => e.models.length >= need && answered >= Math.min(quorum, 2));
}

// ── From findings to fix cards ──────────────────────────────────────────────

/** The dedupe key for one root cause: one card per generator and rule. PURE. */
function conditionKey(generatorKey, rule) {
  return `${KEY_PREFIX}:${generatorKey}:${rule}`;
}

/**
 * Group per-email findings into root causes. reviewed: [{email, generator, findings:[...]}].
 * Returns [{key, generator, rule, examples:[{subject, at, quote, why}]}], most examples first. PURE.
 */
function groupRootCauses(reviewed) {
  const groups = new Map();
  for (const r of reviewed) {
    for (const f of r.findings || []) {
      const key = conditionKey(r.generator.key, f.rule);
      const g = groups.get(key) || { key, generator: r.generator, rule: f.rule, examples: [] };
      if (g.examples.length < 5) g.examples.push({ subject: r.email.subject, at: r.email.at, quote: f.quote, why: f.why });
      groups.set(key, g);
    }
  }
  return [...groups.values()].sort((a, b) => b.examples.length - a.examples.length);
}

const READER_GENERATORS = new Set(['reader-reply-draft', 'reader-feedback-status', 'reader-reply-notice']);
// Emails that can carry a reader's or subscriber's details, or that no generator claims: no quotes on cards.
const NO_QUOTE_GENERATORS = new Set([...READER_GENERATORS, 'money-signup', 'private-tracker', 'unknown']);

// RULE21 BRO-9559: a tracker finding sent workers to commercial.json even
// though the report's stored fields belong to the private tracker.
function fixLocationNotes(generator) {
  if (generator.key !== 'private-tracker') return [];
  return [
    'Fix location: the private tracker that produced this report. Trace its stored field and writer using the original report and cited source before changing data.',
    'A missing entry in Broadway Scorecard data/commercial.json does not establish the cause of a private tracker field being blank. That public scorecard covers Broadway productions only; check the production and its category before proposing any commercial-data change.',
    "Keep producers' private figures out of public data, plans and logs. Use the producers' letter in the private tracker; public commercial claims require a public source for the same production.",
    'Verify the stored field and the next generated tracker report before recording resolution. If the private tracker or source is inaccessible, keep the finding unresolved and name the missing access; changing this card or a public scorecard entry alone is not verification.',
  ];
}
const EMAIL_ADDR = /[\w.+-]+@[\w-]+\.[\w.-]+/g;
const redact = (s) => String(s || '').replace(EMAIL_ADDR, '<email>');

/**
 * Earlier cards for one root cause, matched by the key line linear-brain keeps in the
 * description (it may append text after it). issues: [{description, state:{type}, completedAt}]. PURE.
 */
function cardsForKey(issues, key) {
  const line = new RegExp(`(?:^|\\n)${KEY_PREFIX}-key: ${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s*\\n|\\s*$)`);
  return (issues || []).filter((i) => line.test(i.description || ''));
}

/**
 * Whether to file a card for a root cause now: not while one is open, and not within
 * `coolDays` of the last one closing (the fix needs a few days to reach new emails; a noisy
 * panel must not refile the same key daily). Returns {file, cameBack}. PURE.
 */
function filingDecision(issues, key, { nowMs = Date.now(), coolDays = 3, maxRefiles = 2, windowDays = 60 } = {}) {
  const mine = cardsForKey(issues, key);
  if (mine.some((i) => !isTerminalStateType(i.state && i.state.type))) return { file: false, why: 'open' };
  const closedAt = (i) => Date.parse(i.completedAt || i.canceledAt || '') || 0;
  const closed = mine.filter((i) => closedAt(i)).sort((a, b) => closedAt(b) - closedAt(a));
  if (closed[0] && nowMs - closedAt(closed[0]) < coolDays * 86400e3) return { file: false, why: 'cooling' };
  // A key that keeps coming back is not fixable by another card; stop refiling and let the note show it.
  if (closed.filter((i) => nowMs - closedAt(i) < windowDays * 86400e3).length > maxRefiles) return { file: false, why: 'gave-up' };
  const lastDone = closed.find((i) => i.state && i.state.type === 'completed');
  return { file: true, cameBack: lastDone ? lastDone.identifier : null };
}

/** Title and notes for the worker card that fixes one root cause. PURE. */
function cardFor(group, { cameBack = null } = {}) {
  const rule = RULES[group.rule];
  const where = group.generator.script ? `\`${group.generator.script}\`` : group.generator.location || 'the script that sends it (find it by the subject line)';
  const title = `Owner emails: fix "${group.rule}" in ${group.generator.label}`;
  const notes = [
    `${KEY_PREFIX}-key: ${group.key}`,
    '',
    ...(cameBack ? [`This came back after ${cameBack} was closed, so that fix did not hold. Find why before patching again.`, ''] : []),
    `The daily inbox reviewer (scripts/inbox-review.js) found this in emails the owner received. Fix the generator at the root (${where}), not the one email: every future email from it must pass.`,
    '',
    `Problem: ${rule.text}`,
    `What good looks like: ${rule.fix}`,
    ...fixLocationNotes(group.generator),
    'Owner rules: docs/owner-email-guidelines.md.',
    '',
    'Examples:',
    ...group.examples.map((e) => (NO_QUOTE_GENERATORS.has(group.generator.key)
      // Reader and subscriber words never go on a card: workers copy examples into fixtures in a public repo.
      ? `- an email from ${new Date(e.at || 0).toISOString().slice(0, 10)} (the problem: ${rule.text.split('.')[0].toLowerCase()})`
      : `- "${redact(e.subject).slice(0, 100)}" (${new Date(e.at || 0).toISOString().slice(0, 10)}): "${redact(e.quote)}" (${redact(e.why)})`)),
    '',
    '## Acceptance criteria',
    `- A unit test renders this generator's email from a made-up fixture that reproduces the problem and fails before the fix. Never copy real reader names, addresses or words into the repo (it is public).`,
    '- Check the other owner-email generators for the same problem and fix them too (CLAUDE.md rule 21).',
    '- The daily inbox reviewer re-reads every email; if this problem shows up again after the card is Done it files a new card naming this one.',
  ].join('\n');
  return { title, notes, conditionKey: group.key };
}

// ── Unanswered mail ─────────────────────────────────────────────────────────

// Only mail that looks like Broadway Scorecard or theater business is ever sent to the models;
// the rest of the owner's personal mail stays out of the review.
const BUSINESS_HINTS = /scorecard|broadway|west end|theat(?:er|re)|review|critic|show|press|formspree|feedback|newsletter sponsor|partnership|advertis/i;
const NEWSLETTER_HINTS = /unsubscribe|view (?:this email )?in (?:your )?browser|newsletter|no-?reply|noreply|notifications?@|digest/i;

/**
 * Inbox threads that may need the owner's reply. threads: [{id, from, subject, snippet, lastAt,
 * ownerReplied, automated, hasDraft}]. Cheap first pass; the panel confirms. PURE.
 */
function unansweredCandidates(threads, { nowMs = Date.now(), minAgeHours = 24 } = {}) {
  return threads.filter((t) => !t.ownerReplied && !t.automated
    && nowMs - (t.lastAt || 0) >= minAgeHours * 3600e3
    && !NEWSLETTER_HINTS.test(`${t.from} ${t.snippet || ''}`.slice(0, 400))
    && BUSINESS_HINTS.test(`${t.from} ${t.subject} ${t.snippet || ''}`));
}

function buildNeedsReplyPrompt(t) {
  return [
    'Tom runs Broadway Scorecard (a theater review site) alone. Below is an email in his inbox he has not answered.',
    'Does it come from a real person (a reader, critic, press, partner, volunteer or business contact) about Broadway Scorecard or his theater work, and expect a reply from him?',
    'Newsletters, receipts, marketing, automated notices and personal errands are "no".',
    // Only the sender's domain and scrubbed text leave for the vendors, never a name or address.
    `From: someone at ${(/@([\w.-]+)/.exec(String(t.from || '')) || [, 'an unknown domain'])[1]}`,
    `Subject: ${scrubForModels(t.subject)}`,
    scrubForModels(t.snippet).slice(0, 1500),
    'Answer with one word: yes or no.',
  ].join('\n');
}

/** The problem and quote lines a card of ours was filed with. PURE. */
function cardProblem(issue) {
  const d = String((issue && issue.description) || '');
  const line = (re) => ((re.exec(d) || [])[1] || '').trim();
  return [line(/(?:^|\n)Problem: (.*)/), line(/(?:^|\n)It says: (.*)/)].filter(Boolean).join(' It said: ');
}

/**
 * RULE21 BRO-10468: the key is a few topic words a model picked, so "6 shows have no reviews" was filed as the return of
 * "Penelope has 4 of 7 reviews", and a worker was told a good fix had failed. 6 of the 7 "came back" claims up to
 * Jan 1 2027 were different problems. The panel is asked before one is made. PURE.
 */
function buildSameProblemPrompt(found, earlier) {
  return [
    'Two problems were reported in automated emails about a theater review site, at different times. They share a broad topic.',
    'Is the SECOND the same fault as the FIRST, seen again? Answer yes only if one fix would have prevented both: the same check, count or message failing in the same way. A different show failing in the same way is the same fault.',
    'Two different faults in the same area (one show short of some reviews; several shows with none found) are "no".',
    `FIRST: ${scrubForModels(redact(cardProblem(earlier))).slice(0, 900)}`,
    `SECOND: ${scrubForModels(redact([found.issue, found.quote].filter(Boolean).join(' It said: '))).slice(0, 900)}`,
    'Answer with one word: yes or no.',
  ].join('\n');
}

/**
 * The earlier cards that are about this very problem. `ask(prompt)` resolves to the votes ('yes'|'no'). A card two voters call
 * different is left out; without two votes it stays in and is marked unproven, so nothing is refiled on a guess.
 * Private-tracker cards are keyed on the report's own words and never leave for a vendor again.
 */
async function sameProblemCards(found, issues, ask) {
  const same = [];
  let proven = true;
  for (const card of cardsForKey(issues, found.key)) {
    if (!ask || generatorFor(found.email).key === 'private-tracker' || !cardProblem(card)) { same.push(card); proven = false; continue; }
    const votes = await ask(buildSameProblemPrompt(found, card));
    const n = (v) => votes.filter((x) => x === v).length;
    if (n('no') >= 2) continue;
    if (n('yes') < 2) proven = false;
    same.push(card);
  }
  return { same, proven };
}

const parseYesNo = (s) => { const m = /\b(yes|no)\b/i.exec(String(s || '')); return m ? m[1].toLowerCase() : null; };

// ── The owner's note ────────────────────────────────────────────────────────

/**
 * The owner's daily note (owner, Dec 14 2026: he wants it every day, to see the checking happen).
 * checked: {emails, drafts}; found: [plain lines about what was caught today]; fixed: [lines];
 * waiting: [{url, from, subject, age}]; drafts: [{url, to}]. PURE.
 */
function ownerNote({ checked = { emails: 0, drafts: 0 }, found = [], fixed = [], waiting = [], drafts = [], unjudged = 0, capped = [], inboxChecked = true }) {
  const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
  const head = [];
  if (fixed.length) head.push(`${n(fixed.length, 'fix', 'fixes')} live`);
  if (found.length) head.push(`${n(found.length, 'new problem', 'new problems')} being fixed`);
  if (waiting.length) head.push(`${n(waiting.length, 'email', 'emails')} waiting on your reply`);
  // "All clear" only when every email was judged: a quiet note must never hide a check that failed.
  if (unjudged) head.push(`${n(unjudged, 'email', 'emails')} not checked`);
  const subject = `Inbox check: ${head.length ? head.join(', ') : 'all clear'}`;
  const needs = [];
  if (waiting.length) needs.push('the replies below');
  if (drafts.length) needs.push(`${n(drafts.length, 'draft', 'drafts')} to look over and send`);
  const lines = [];
  lines.push(`<p style="margin:0 0 14px">I read ${n(checked.emails, 'automated email', 'automated emails')} and ${n(checked.drafts, 'reply draft', 'reply drafts')} from the last day. ${head.length ? '' : 'Nothing needed fixing. '}${needs.length ? `Waiting on you: ${needs.join(' and ')}.` : 'Nothing needs you.'}</p>`);
  if (unjudged) lines.push(`<p style="margin:0 0 14px">The reviewers could not judge ${n(unjudged, 'email', 'emails')} today (a model was down or the spending cap was hit), so they were skipped.</p>`);
  if (!inboxChecked) lines.push('<p style="margin:0 0 14px">Gmail would not let me look through your inbox for unanswered mail today, so that part was skipped.</p>');
  if (capped.length) lines.push(`<p style="margin:0 0 14px">There were more ${capped.join(' and ')} than one run reads, so some waited for tomorrow.</p>`);
  const list = (title, items, render) => {
    if (!items.length) return;
    lines.push(`<p style="margin:14px 0 6px"><b>${title}</b></p><ul style="margin:0;padding-left:18px">`);
    for (const it of items) lines.push(`<li style="margin:0 0 6px">${render(it)}</li>`);
    lines.push('</ul>');
  };
  list('Fixes finished since yesterday', fixed, esc);
  list('Caught today, fix on the way', found, esc);
  list('Waiting on your reply', waiting, (w) => `<a href="${esc(w.url)}">${esc(w.from)}: ${esc(w.subject)}</a> (${esc(w.age)})`);
  list('Reply drafts ready for you to send', drafts, (d) => `<a href="${esc(d.url)}">${esc(d.to)}</a>`);
  const html = `<div style="font-family:-apple-system,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.45;color:#111;max-width:560px">${lines.join('\n')}</div>`;
  return { subject, html };
}

/** Plain line for a root cause caught today ("Morning digest: internal jargon or card numbers"). PURE. */
function foundLine(group) {
  const what = {
    'jargon': 'internal jargon or card numbers',
    'ai-tone': 'reads like AI copy',
    'number-no-context': 'numbers with no context',
    'false-precision': 'estimates shown as exact figures',
    'prose-wall': 'figures buried in paragraphs',
    'redundant': 'repeats another email',
    'stale-or-wrong': 'a fact the live data contradicts',
    'misleading-alarm': 'flags a normal pattern as a problem',
    'dead-end': 'points to an attachment instead of saying it',
    'asks-owner-wrongly': 'asks you something automation decides',
    'reader-voice': 'reply drafts not in your voice',
  }[group.rule] || group.rule;
  return `${group.generator.label}: ${what}`;
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/** Plain one-line description of a fixed root cause for the owner (no ids, no paths). PURE. */
function fixedLine(title) {
  const m = /^Owner emails: fix "([\w-]+)" in (.+)$/.exec(String(title || ''));
  if (!m) return String(title || '').replace(/\bBRO-\d+\b/g, '').trim();
  const what = {
    'jargon': 'no more internal jargon or card numbers',
    'ai-tone': 'reads in your voice now (no AI phrasing)',
    'number-no-context': 'numbers now come with what they mean',
    'false-precision': 'estimates now shown as ranges',
    'prose-wall': 'figures now in a table or list',
    'redundant': 'no longer repeats another email',
    'stale-or-wrong': 'now checked against live data before sending',
    'misleading-alarm': 'no longer flags normal patterns as problems',
    'dead-end': 'says it in the email instead of pointing to an attachment',
    'asks-owner-wrongly': 'stopped asking you things automation decides',
    'reader-voice': 'drafts now sound like you',
  }[m[1]] || m[1];
  return `${m[2]}: ${what}`;
}

// ── What the emails report (the job since Dec 15) ───────────────────────────

const ISSUE_PREFIX = `${KEY_PREFIX}:issue:`;
const AREAS = ['money', 'traffic', 'data', 'jobs', 'site', 'reviews', 'email', 'social', 'app', 'other'];
// Content Tom sends or posts himself, and previews of reader emails: not reports about the business.
const NOT_REPORTS = new Set(['reader-reply-draft', 'reader-reply-notice', 'opening-broadcast-draft', 'reddit-post-ready', 'app-watch-alert']);
const PREVIEW_SUBJECT = /^\s*\[(?:test|preview|draft)\b/i;
// BRO-9852: the sign-in round-trip page files a fix card before it emails (test-ugc-roundtrip.yml).
// Only its "fix already started" form is skipped; "could not start a fix" is still reviewed.
// The watcher's crash warning also goes out when no card exists (off, or filing failed): review those.
const CRASH_WARNING_SUBJECT = /iPhone app: \d+ people had crashes/i;
const CRASH_HANDLED = /Claude\s+(?:is\s+already\s+working\s+on\s+it|starts\s+on\s+it\s+within\s+(?:the\s+hour|two\s+hours)|already\s+has\s+an\s+investigation\s+open\s+on\s+it|has\s+already\s+looked\s+into\s+it)/i;
const UGC_PAGE_SUBJECT = /Urgent: signed-in users may be unable to save/i;
const UGC_FIX_STARTED = /A\s+fix\s+has\s+already\s+been\s+started\s+automatically\s+\(BRO-\d+\)/i;

// RULE21 BRO-9660: both active review stages need this evidence boundary.
// The old wording panel's EXPECTED rules do not reach either stage.
const MARKET_EVIDENCE = [
  'Never infer show metadata (market, category, title or dates) from URLs or slugs. Link paths are stable identifiers and may retain an older or broader market name; use explicit report text or supplied authoritative facts.',
  'A production category off-west-end can belong to the broader market west-end, and a production category off-broadway can belong to the broader market broadway. These are not conflicting classifications.',
  'Broad regional or brand headings are not production-category claims: London includes West End and Off-West-End, NYC includes Broadway and Off-Broadway, and West End Scorecard is a brand. An explicitly exclusive category heading (for example "West End productions only") is category evidence. Flag conflicting explicit production-category labels for the same show, or an explicit category that contradicts supplied authoritative facts; a URL or a broader heading alone is not evidence of a mismatch.',
].join('\n');

// A seat-based capacity percentage can exceed 100 when standing room is sold.
const BOX_OFFICE_EVIDENCE = 'For Broadway box office reports, attendance can exceed the number of seats offered because of standing room or extra seating. Capacity above 100% alone is not evidence of an error. Check the arithmetic when attendance and seats offered are provided: flag a calculation that disagrees with those figures, or other independent evidence of a data error; do not assume the reason for a particular excess without evidence.';

// RULE21 BRO-9706: weekly publication counts were mistaken for collection delays.
// Apply the same evidence rule when proposing a finding and when verifying it.
const REVIEW_TIMING_EVIDENCE = [
  'Publication timing is not collection timing. Newsletter counts of new reviews this week use publishDate, not when the site discovered, collected or scored a review. Reviews may legitimately be published after opening night.',
  'An opening date plus a weekly review count or a growing total alone does not establish missing or late collection. If 4 of 7 reviews were published this week, the other 3 fall outside that week; it does not mean those 3 were late. Do not assume all eventual reviews existed at opening.',
  'Require independent evidence for a collection delay: a review known to be published and available but absent from the site, a failed collection job, or publication and first-seen timestamps showing a delay. Unknown collection timestamps are uncertainty, not proof that collection was prompt or late.',
  'Still flag explicit missing-review coverage, an opened show with zero reviews, lost reviews, failed collection, or a confirmed collection delay. Do not dismiss such evidence just because reviews can publish after opening.',
].join('\n');

// RULE21 BRO-9704: the opening digest can correctly show no audience grade.
// Both active review stages need the distinction, using the site's threshold.
const AUDIENCE_EVIDENCE = [
  'Critic review counts are independent of audience ratings. An opened show with critic reviews need not have audience data.',
  `An audience grade requires at least ${minAudienceReviews} eligible audience reviews. A missing audience score or grade alone is not evidence of a collection or display failure; no collected ratings or too few eligible ratings can legitimately leave it blank.`,
  'Other open shows having audience grades does not prove every opened show should have one. Do not infer that source ratings are absent or available from a blank grade; use explicit report evidence or supplied facts.',
  'An opening date in the future does not mean nobody has seen the show. Shows play paid previews for weeks before it, and audiences rate those. A grade on an upcoming show is a problem only when the report says it has had no performance yet, or that the ratings belong to another production.',
  'Still flag evidence of failed collection, a previously available score or ratings being lost, known unlinked source ratings, or a missing grade despite enough verified eligible ratings. Do not dismiss those problems as a small sample.',
].join('\n');

/**
 * BRO-10390: the morning digest's Stuck panel prints "Longest quiet: N days" even on a day it calls
 * good (a handful of cards waiting for the Mac). A model read that age as a crossed limit and filed a
 * card. A candidate quoting those lines is dropped when the same report calls the day good. PURE.
 */
function isGoodDayStuckClaim(candidate, body) {
  if (!/Stuck: quiet for \d+ days[\s\S]{0,300}?Good day \(\d+ or fewer\)/.test(String(body || ''))) return false;
  return /Stuck: quiet for|Longest quiet: \d+ days|touched this week but have been open/i.test(String((candidate && candidate.quote) || ''));
}

// RULE21 BRO-9815: BRO-9529 explained waiting in the digest footer. Both
// active reviewer stages also need explicit instructions for judging it.
const OPENING_DIGEST_EVIDENCE = [
  'In the opening digest, Needs help counts actionable interventions, not every review shortfall. Expected review counts are cohort estimates, not proof that those reviews exist.',
  predictionExplanation,
  'When a row explicitly says "waiting on critics" with a recent check, a low review count or T1 shortfall in Other recent is not by itself a contradiction of "0 needs help". T1 2/3 is a broadcast qualification gap, not the needs-help trigger of fewer than 2 T1.',
  'Do not assume a show is waiting when that diagnosis is missing or when checking evidence is stale or unknown. Thresholds alone do not prove a pipeline failure or prove that the pipeline is healthy.',
  'Still flag found-but-unscored reviews, found reviews with no text, a stale or missing checker, failed collection, an overdue qualifying broadcast, or an explicit actionable gap omitted from Needs help. A waiting label must not override contradictory failure evidence in the report.',
].join('\n');

/** True for an email that reports on the site, data, jobs or business (not a draft or preview). PURE. */
function isReport(email) {
  if (email.kind === 'reader-draft') return false;
  const subject = String(email.subject || '');
  if (OWN_NOTE.test(subject) || PREVIEW_SUBJECT.test(subject)) return false;
  if (UGC_PAGE_SUBJECT.test(subject) && UGC_FIX_STARTED.test(String(email.body || ''))) return false;
  if (CRASH_WARNING_SUBJECT.test(subject) && !CRASH_HANDLED.test(String(email.body || ''))) return true;
  return !NOT_REPORTS.has(generatorFor(email).key);
}

/** Prompt for one model to list the problems one report shows. PURE. */
function buildIssuePrompt(email, { factsNote = '' } = {}) {
  const tracker = generatorFor(email).key === 'private-tracker';
  return [
    'Tom runs Broadway Scorecard (a theater review site) alone. Automated reports about the site, its data, its scheduled jobs, money and traffic arrive in his email.',
    'He does not want to read them hunting for trouble. Your job: list every problem this report shows that someone should look into or fix.',
    'Count: sharp drops or jumps in money, traffic, sign-ups or conversions; anything failed, broken, missing, late, stale or partial (for example a "partial data" warning); numbers that disagree with each other or with the live facts below; work or decisions stuck for a long time; errors, warnings or red flags the report raises.',
    'Do not count: how the email is written (wording, layout, jargon, length); normal patterns (shows get visits during previews before their official opening; show pages spike at opening night and fall off after; quiet holiday weeks); a problem the report itself says is already fixed; something the report simply does not mention (judge only what it says).',
    'Also never a problem, because Tom does these himself on purpose: reply drafts to readers waiting in Gmail Drafts for him to read and send; Reddit posts he is asked to post; newsletter and opening-night drafts he sends from Resend; decisions the email asks him to make (those are tracked separately).',
    '<name>, <email>, <phone> and <redacted> are privacy placeholders. Links show without their query strings.',
    MARKET_EVIDENCE,
    BOX_OFFICE_EVIDENCE,
    AUDIENCE_EVIDENCE,
    REVIEW_TIMING_EVIDENCE,
    OPENING_DIGEST_EVIDENCE,
    factsNote ? `Live facts as of now:\n${factsNote}` : '',
    '',
    `REPORT (${new Date(email.at || 0).toISOString().slice(0, 16)}Z)`,
    `Subject: ${scrubForModels(email.subject)}`,
    clip(scrubForModels(email.body)),
    '',
    `Answer with JSON only: {"issues":[{"issue":"<one plain sentence: what is wrong and how big, naming the shows, jobs or items the report lists (up to 4 names, then \"and N more\")>","quote":"<exact words from the report, max 120 chars>","area":"<one of ${AREAS.join('|')}>"}]}`,
    'A report with nothing wrong gets {"issues":[]}. At most 4 issues, most important first.',
    tracker ? 'This is a tracker report: list each show or record as its own issue, and add "item" to each issue: the name of that one show or record, copied exactly as the report prints it, including any bracketed version (the name only, no amounts, dates or description). For this report, list up to 12 issues instead of 4.' : '',
  ].filter((x) => x !== '').join('\n');
}

/** Parse one model's issue list, or null when unreadable. PURE. */
function parseIssues(text) {
  const s = String(text || '');
  const i = s.indexOf('{');
  const j = s.lastIndexOf('}');
  if (i < 0 || j <= i) return null;
  let o;
  try { o = JSON.parse(s.slice(i, j + 1)); } catch { return null; }
  if (!o || !Array.isArray(o.issues)) return null;
  return o.issues
    .filter((x) => x && typeof x.issue === 'string' && x.issue.trim())
    // Item issues come only from the tracker prompt, which lists one per record.
    .slice(0, o.issues.some((x) => x && x.item) ? 12 : 4)
    .map((x) => ({ issue: x.issue.trim().slice(0, 240), quote: String(x.quote || '').slice(0, 160), area: AREAS.includes(x.area) ? x.area : 'other', ...(typeof x.item === 'string' && x.item.trim() ? { item: x.item.trim().slice(0, 120) } : {}) }));
}

/**
 * Prompt for one panel model to judge one candidate problem. openWork: [{id, title}] of open
 * cards; found: [{n, issue}] accepted earlier this run. PURE.
 */
function buildVerifyPrompt(candidate, { subject = '', openWork = [], found = [], factsNote = '', knownTopics = [] } = {}) {
  return [
    'Tom runs Broadway Scorecard (a theater review site) alone. A reader of his automated reports flagged a possible problem. Judge it.',
    `Report: ${scrubForModels(subject)}`,
    `Problem: ${scrubForModels(candidate.issue)}`,
    candidate.quote ? `The report says: "${scrubForModels(candidate.quote)}"` : '',
    candidate.email && candidate.email.body ? `Original report context:\n${clip(scrubForModels(candidate.email.body))}` : '',
    factsNote ? `Live facts as of now:\n${factsNote}` : '',
    '',
    'Use the original report context to judge the candidate. Do not turn a hypothetical future risk in a decision request, or a problem already resolved, into an observed current failure. A reported current queue delay, quota exhaustion or other actual capacity problem still warrants investigation.',
    MARKET_EVIDENCE,
    BOX_OFFICE_EVIDENCE,
    AUDIENCE_EVIDENCE,
    REVIEW_TIMING_EVIDENCE,
    OPENING_DIGEST_EVIDENCE,
    '1. real: should someone look into this? Never for: a reader reply draft waiting for Tom to send, a Reddit post or Resend draft waiting for him, a decision the email asks him to make, or something a report merely does not mention. Tom wants a fix card for anything he would otherwise have to notice and ask about himself. "yes" for: a drop or jump of 25% or more in money, sales, conversions, sign-ups or traffic (the card finds the cause; it may turn out to be fine); anything failed, broken, missing, late, stale or partial; numbers that disagree; work stuck for a long time. "no" only for: visits during previews before an official opening, the normal falloff of a show page in the weeks after its opening, wording or layout complaints, a small wobble under 25%, or a claim the report does not support.',
    '2. handledBy: is one of these open work items already about this same problem? Give its id, or null.',
    openWork.length ? openWork.slice(0, 250).map((w) => `- ${w.id}: ${scrubForModels(w.title)}`).join('\n') : '(no open work listed)',
    '3. duplicateOf: is it the same problem as one already found today? Give its number, or null. Several numbers from one report that move together are one problem (commission, sales and new customers all falling in the same affiliate report is one drop), so give the earlier number.',
    found.length ? found.map((f) => `#${f.n}: ${scrubForModels(f.issue)}`).join('\n') : '(none yet)',
    '4. title: a short title for a fix card, plain words, under 80 characters.',
    '5. topic: 2 to 5 lowercase words naming the thing that actually broke (a login, a data feed, a page), not the job or area it stops. A revoked login that stops the opening night job is "revoked claude login", never "opening night automation failure". Keep it the same every day it recurs.',
    knownTopics.length ? `Reuse one of these earlier topics, exactly, only when its words name that same broken thing: ${knownTopics.slice(0, 60).map((t) => `"${t}"`).join(', ')}` : '',
    '6. plain: one or two short sentences for Tom, who is not technical, saying what is wrong in everyday words (for example "Affiliate earnings fell by almost half last week."). Be specific: name the shows, jobs or items involved, up to 4 names then "and N more" (for example "Nut/Cracked, LifeView and I\'mPossible Holiday Wonders opened 5 to 7 days ago and still have no reviews."). Never write "several", "some" or a bare count without naming what it counts; if the report gives no names, say what kind of thing it is and where Tom would see it. No code names, file or page paths, ids, quotes or tech words (baseline, outlier, scheme, URL, API, timeout); say what it means for the site or the money instead, for example "Part of this week\'s affiliate numbers didn\'t load, so the comparison may be off." Never tell Tom to do, decide, set or check anything: the fix card does the work and nothing waits on him (Tom, Dec 15). Say what is wrong, not what he should do (not "Tom needs to decide which number is correct").',
    '',
    'Answer with JSON only: {"real":"yes|no","handledBy":"<id>|null","duplicateOf":<number>|null,"title":"...","topic":"...","plain":"..."}',
  ].filter((x) => x !== '').join('\n');
}

/** Parse one panel answer, or null when unreadable. PURE. */
function parseVerify(text) {
  const s = String(text || '');
  const i = s.indexOf('{');
  const j = s.lastIndexOf('}');
  if (i < 0 || j <= i) return null;
  let o;
  try { o = JSON.parse(s.slice(i, j + 1)); } catch { return null; }
  if (!o || !/^(yes|no)$/i.test(String(o.real || ''))) return null;
  const id = /^[A-Z]+-\d+$/.test(String(o.handledBy || '')) ? String(o.handledBy) : null;
  const dup = Number.isInteger(o.duplicateOf) ? o.duplicateOf : (/^\d+$/.test(String(o.duplicateOf || '')) ? Number(o.duplicateOf) : null);
  return { real: String(o.real).toLowerCase() === 'yes', handledBy: id, duplicateOf: dup, title: String(o.title || '').slice(0, 100), topic: String(o.topic || '').slice(0, 60), plain: String(o.plain || '').slice(0, 320) };
}

/**
 * Combine panel answers for one candidate. A verdict needs `quorum` models to agree; with no
 * quorum the candidate is dropped (a split panel files nothing). Returns null when it is not a
 * real problem, else {handledBy, duplicateOf, title, topic}. PURE.
 */
function mergeVerify(answers, { quorum = 2 } = {}) {
  const ok = (answers || []).filter(Boolean);
  if (ok.filter((a) => a.real).length < quorum) return null;
  const real = ok.filter((a) => a.real);
  const most = (vals) => {
    const c = new Map();
    for (const v of vals) if (v != null) c.set(v, (c.get(v) || 0) + 1);
    const top = [...c.entries()].sort((a, b) => b[1] - a[1])[0];
    return top && top[1] >= quorum ? top[0] : null;
  };
  // "Already handled" also takes a quorum: one model's guess must not hide a new problem.
  const handledBy = most(ok.map((a) => a.handledBy));
  const duplicateOf = most(ok.map((a) => a.duplicateOf));
  const titled = real.find((a) => a.title) || real[0];
  const plained = real.find((a) => a.plain) || titled;
  return { handledBy, duplicateOf, title: titled.title, plain: plained.plain || '', topic: most(real.map((a) => a.topic.toLowerCase().trim())) || titled.topic };
}

/** Stable key for a problem, from its topic words. PURE. */
function issueKey(topic) {
  const slug = foldDiacritics(String(topic || '')).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').split('-').slice(0, 6).join('-');
  return `${ISSUE_PREFIX}${slug || 'unnamed'}`;
}

const words = (text) => foldDiacritics(String(text || '')).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const TRACKER_SLUG = 'tracker-';

// Amounts and dates change from one report to the next; they are no part of which record a line is about.
const FIGURE = /^(\d+(st|nd|rd|th|k|m|b|bn)?|jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sep(t(ember)?)?|oct(ober)?|nov(ember)?|dec(ember)?)$/;
const PLACEHOLDER = /<(name|email|phone|redacted)>/i;

/**
 * RULE21 BRO-10169: the topic words are written by a model, so unrelated tracker findings shared one key and
 * the second was never filed. A tracker finding is keyed on what the report itself prints: the item's name,
 * else the one report line holding the quote, without its figures (a quote on several different lines
 * identifies none). Only a hash goes in the key. The topic is not part of it, so rewording cannot refile.
 * With neither, the topic key. PURE.
 */
function findingKey({ email, topic, item, quote } = {}) {
  if (!email || generatorFor(email).key !== 'private-tracker') return issueKey(topic);
  const lines = String(email.body || '').split('\n').map(words).filter(Boolean);
  const body = ` ${lines.join(' ')} `;
  const bare = (text) => words(text).replace(/^the /, '');
  // A privacy placeholder stands for something different on every record.
  const raw = PLACEHOLDER.test(String(item || '')) ? '' : String(item || '');
  const name = [bare(raw), bare(raw.replace(/\([^)]*\)/g, ' '))].find((n) => n.length >= 2 && body.includes(` ${n} `));
  let subject = name ? `item:${name}` : '';
  const said = PLACEHOLDER.test(String(quote || '')) ? '' : words(quote);
  if (!subject && said) {
    const hits = new Set(lines.filter((l) => ` ${l} `.includes(` ${said} `)));
    const rest = hits.size === 1 ? [...hits][0].split(' ').filter((w) => !FIGURE.test(w)) : [];
    if (rest.length >= 3) subject = `line:${rest.join(' ')}`;
  }
  if (!subject) return issueKey(topic);
  return `${ISSUE_PREFIX}${TRACKER_SLUG}${require('node:crypto').createHash('sha256').update(subject, 'utf8').digest('hex').slice(0, 24)}`;
}

/** A tracker key made from the report's own words. PURE. */
function isItemKey(key) {
  return new RegExp(`^${ISSUE_PREFIX}${TRACKER_SLUG}[0-9a-f]{24}$`).test(String(key || ''));
}

/** A model's "same problem as #n" must not merge an item-keyed finding into a different key. PURE. */
function sameFinding(a, b) {
  return a === b || !(isItemKey(a) || isItemKey(b));
}

/** Topics of this reviewer's earlier problem cards, so a model can reuse one and the key stays stable. PURE. */
function knownTopics(issues) {
  const re = new RegExp(`(?:^|\\n)${KEY_PREFIX}-key: ${ISSUE_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([a-z0-9-]+)`);
  const out = new Set();
  for (const i of issues || []) { const m = re.exec((i && i.description) || ''); if (m && m[1] !== 'unnamed' && !m[1].startsWith('app-watch-') && !/^tracker-[0-9a-f]{24}$/.test(m[1])) out.add(m[1].replace(/-/g, ' ')); }
  return [...out];
}

/**
 * Only the cards this reviewer filed for reported problems (not the Dec 14 wording cards, and not the
 * app watcher's, BRO-9837: they share the key format but must not use up this reviewer's open-card slots). PURE.
 */
function isIssueCard(issue) {
  return new RegExp(`(?:^|\\n)${KEY_PREFIX}-key: ${ISSUE_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!app-watch-)`).test((issue && issue.description) || '');
}

/** BRO-9642: a card holds one of the open-card slots only while unstarted or started; a Paused (backlog) card is not being worked. PURE. */
function holdsSlot(issue) {
  return ['unstarted', 'started'].includes(issue?.state?.type);
}

/**
 * RULE21 BRO-9981: the key is only the topic words, and unrelated tracker findings
 * (a blank return estimate, an unconfirmed deposit) got the same ones, so a worker
 * was told an earlier fix had failed when it had not. PURE.
 */
function cameBackNote(gen, cameBack, key, proven = true) {
  if (gen.key !== 'private-tracker' && !proven) return `${cameBack} was closed on the same topic. It may be a different problem: compare the two before calling that fix failed.`;
  if (gen.key !== 'private-tracker') return `This came back after ${cameBack} was closed, so that fix did not hold. Find out why before patching again.`;
  return `This came back after ${cameBack} was closed, matched by ${isItemKey(key) ? 'the item\'s name or report line only: it can be a different problem with the same item' : 'topic words only: tracker findings about different shows or items can share them'}. Read that card first. If it is a different problem, its fix is not in question and this is a new one.`;
}

/** A newly filed card's status in the owner's note: an item-only tracker match is not claimed as "came back" (BRO-9981). PURE. */
function filedStatus(email, cameBack, proven = true) {
  return cameBack && proven && generatorFor(email).key !== 'private-tracker' ? 'came-back' : 'filed';
}

/** Title and notes for the card that fixes one reported problem. found: {issue, quote, area, title, key, email}. PURE. */
function issueCardFor(found, { cameBack = null, proven = true } = {}) {
  const gen = generatorFor(found.email);
  const date = new Date(found.email.at || 0).toISOString().slice(0, 10);
  const noQuote = NO_QUOTE_GENERATORS.has(gen.key);
  const slug = typeof found.key === 'string' && found.key.startsWith(ISSUE_PREFIX) ? found.key.slice(ISSUE_PREFIX.length) : '';
  const validSlug = /^[a-z0-9][a-z0-9-]{0,159}$/.test(slug) && slug !== 'unnamed';
  // BRO-10072. Headings reach public logs. Keep the problem in the private
  // notes. A single constant heading would merge unrelated tasks in dispatch.
  // The label is for deduplication only. The original key remains in the notes.
  let title;
  if (gen.key === 'private-tracker') {
    const ref = validSlug
      ? 'ref ' + require('node:crypto').createHash('sha256').update(found.key, 'utf8').digest('hex').slice(0, 20)
      : 'reference unavailable';
    title = 'From the inbox: Check the private tracker report (' + ref + ')';
  } else {
    title = `From the inbox: ${scrubForModels(redact(found.title || found.issue))}`.slice(0, 120);
  }
  const command = `node scripts/lib/inbox-review-resolution.js --key=${slug}`;
  const notes = [
    `${KEY_PREFIX}-key: ${found.key}`,
    '',
    ...(cameBack ? [cameBackNote(gen, cameBack, found.key, proven), ''] : []),
    `The daily inbox reviewer (scripts/inbox-review.js) read the owner's automated emails and found a problem they report. He should not have to spot it himself or ask a session about it.`,
    '',
    `Problem: ${redact(found.issue)}`,
    `Where it showed up: ${noQuote ? `an email from ${date}` : `"${redact(found.email.subject).slice(0, 120)}" (${date})`}${gen.script ? `, sent by \`${gen.script}\`` : gen.location ? `, sent by ${gen.location}` : ''}`,
    ...(!noQuote && found.quote ? [`It says: "${redact(found.quote)}"`] : []),
    '',
    'What to do: find the cause and fix it at the root (CLAUDE.md rule 21). If the system is fine and the report is wrong (a bad baseline, missing data shown as a real drop), fix the report so it stops raising false alarms.',
    ...fixLocationNotes(gen),
    ...(gen.key === 'private-tracker' ? ['One card covers one tracker item: check the newest report for every open finding about it before closing.'] : []),
    '',
    '## Acceptance criteria',
    '- The cause is named in the Outcome comment, with the numbers that show it.',
    '- The underlying problem is fixed, or the report is fixed so it no longer shows it falsely.',
    '- The daily inbox reviewer reads the next reports; if the problem shows up again after this card is Done it files a new card naming this one.',
    ...(validSlug ? [`- \`${command}\` passes: the close comment has an \`INBOX-RESOLUTION:\` line naming the cause and the fix (or why the report was a false alarm).`, '', `VERIFY: ${command}`] : []),
  ].join('\n');
  return { title, notes };
}

/** One plain line about a reported problem for the owner's note. PURE. */
/** What Tom reads for one problem: the plain sentence, else the card title. Never ids or code. PURE. */
function problemLine(p) {
  const text = String(p.plain || p.title || p.issue || '').replace(/\bBRO-\d+\b/g, '').replace(/\s+/g, ' ').trim();
  return text.replace(/^\w/, (c) => c.toUpperCase());
}

/**
 * The daily note (Tom, Dec 16: "I like being informed, but it needs to be clear"). Sent every day.
 * It says, in plain words: does anything need him; which fixes started today and why; what got
 * fixed. No counts of internal states, no card ids, no problems that are already handled.
 */
function reportNote({ checked = { reports: 0 }, problems = [], fixed = [], waiting = [], drafts = [], unjudged = 0, capped = [], inboxChecked = true }) {
  const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
  const started = problems.filter((p) => p.status === 'filed' || p.status === 'came-back');
  const handled = (p) => p.handledBy || ['handled', 'open', 'cooling'].includes(p.status);
  const later = problems.filter((p) => !started.includes(p) && !handled(p)); // found, but no fix started today
  const partial = Boolean(unjudged) || !inboxChecked;
  const needs = [];
  if (waiting.length) needs.push(`${n(waiting.length, 'email', 'emails')} waiting on your reply`);
  if (drafts.length) needs.push(`${n(drafts.length, 'reply draft', 'reply drafts')} to read and send`);
  const subject = needs.length
    ? `Inbox check: ${needs.join(' and ')}`
    : started.length ? `Inbox check: nothing needs you, ${n(started.length, 'fix', 'fixes')} started`
      : partial ? "Inbox check: nothing needs you, but I couldn't check everything" : 'Inbox check: all clear, nothing needs you';
  const P = (t) => `<p style="margin:0 0 14px">${t}</p>`;
  const lines = [];
  lines.push(P(needs.length ? `<b>Needs you:</b> ${esc(needs.join(' and '))} (listed below).` : `<b>Nothing needs you today${partial ? ' that I could see' : ''}.</b>`));
  if (started.length) {
    lines.push(P(`Your automated reports showed ${started.length === 1 ? 'a problem' : 'some problems'}, so I started ${started.length === 1 ? 'a fix' : 'fixes'}. You don't need to do anything:`));
  } else {
    lines.push(P(`I read your automated reports from the last day. ${later.length ? 'No fix started today.' : `Nothing new needed fixing${problems.length ? ' (anything they flagged is already being handled)' : ''}.`}`));
  }
  const list = (title, items, render) => {
    if (!items.length) return;
    if (title) lines.push(`<p style="margin:14px 0 6px"><b>${title}</b></p>`);
    lines.push('<ul style="margin:0 0 14px;padding-left:18px">');
    for (const it of items) lines.push(`<li style="margin:0 0 8px">${render(it)}</li>`);
    lines.push('</ul>');
  };
  list('', started, (p) => esc(problemLine(p)) + (p.status === 'came-back' ? ' <span style="color:#666">(this came back after an earlier fix)</span>' : ''));
  list('Also found; the fix starts on the next run', later.filter((p) => p.status !== 'gave-up'), (p) => esc(problemLine(p)));
  list('Keeps coming back after fixes; needs a different approach', later.filter((p) => p.status === 'gave-up'), (p) => esc(problemLine(p)));
  list('Fixed since yesterday', fixed, esc);
  list('Waiting on your reply', waiting, (w) => `<a href="${esc(w.url)}">${esc(w.from)}: ${esc(w.subject)}</a> (${esc(w.age)})`);
  list('Reply drafts to read and send', drafts, (d) => `<a href="${esc(d.url)}">${esc(d.to)}</a>`);
  const gaps = [];
  if (unjudged) gaps.push(`I couldn't read ${n(unjudged, 'report', 'reports')} today and will try again tomorrow.`);
  if (!inboxChecked) gaps.push("Gmail didn't let me check your inbox for unanswered mail today.");
  if (capped.length) gaps.push('There were more automated emails than one run reads; the rest are read tomorrow.');
  if (gaps.length) lines.push(P(esc(gaps.join(' '))));
  const html = `<div style="font-family:-apple-system,Helvetica,Arial,sans-serif;font-size:16px;line-height:1.5;color:#111;max-width:560px">${lines.join('\n')}</div>`;
  return { subject, html, checked };
}

module.exports = {
  isSiteMessage, DRAFT_DAYS, countsAsReplyDraft, threadSettled,
  knownTopics,
  isGoodDayStuckClaim,
  htmlToLines,
  ISSUE_PREFIX, AREAS, isReport, buildIssuePrompt, parseIssues, buildVerifyPrompt, parseVerify, mergeVerify,
  issueKey, findingKey, isItemKey, sameFinding, isIssueCard, filedStatus, issueCardFor, holdsSlot, problemLine, reportNote,
  KEY_PREFIX, RULES, RULE_KEYS, EXTRA_GENERATORS,
  OWN_NOTE, cardsForKey, filingDecision,
  generatorFor, isAutomated, visibleText, ownWords, scrubForModels, deterministicChecks,
  scoreClaims, checkScoreClaims, checkDecisionFacts,
  buildPanelPrompt, parsePanelAnswer, mergePanel,
  conditionKey, groupRootCauses, cardFor, redact,
  unansweredCandidates, buildNeedsReplyPrompt, parseYesNo, cardProblem, buildSameProblemPrompt, sameProblemCards,
  ownerNote, fixedLine, foundLine,
};
