'use strict';
/**
 * One-time welcome for people who join the email list WITHOUT an account
 * (Formspree subscriber forms: footer, header, modal-*). BRO-9313, Tom Dec 14:
 * "we should definitely send them a welcome to those people too."
 *
 * Account holders already get scripts/lib/welcome-email.js, so sign-ins
 * (source auth-auto) and anyone with an account are skipped.
 *
 * ON/OFF: LIST_WELCOME_SEND_FROM. While it is null nothing is sent. Only
 * sign-ups at or after that moment are welcomed, so turning it on never
 * emails the existing list (a backfill is a separate decision of Tom's).
 *
 * Once-only: the welcomed set lives in subscribers.json (listWelcomed, hashed)
 * and every send carries an Idempotency-Key, so overlapping syncs cannot
 * double-send. Transactional POST /emails only, one recipient per call.
 */
const crypto = require('crypto');
const { escapeHtml, buildUnsubscribeUrl } = require('./email-templates');
const { isLondonMarket } = require('./venue-classification');
const { firstName: readerFirstName, voiceProblems } = require('./reader-voice');
const { isFakeEmail, certainEmailFix } = require('../../src/lib/email-typo');

// null = off. Set to an ISO time to switch on (sign-ups from then on only).
// Tom chose new sign-ups only (Dec 14 2026): nobody who joined before this gets it.
const LIST_WELCOME_SEND_FROM = '2026-12-14T15:30:00Z';
// A sign-up older than this is never welcomed, even if a sync was missed.
const MAX_SIGNUP_AGE_HOURS = 72;
const PER_RUN_CAP = 50;

const SITE = 'https://broadwayscorecard.com';
// Every list welcome subject starts with this; the sender reads Resend's send log by it.
const SUBJECT_PREFIX = 'Thanks for joining ';

/** Stable, non-reversible key for an address (subscribers.json is private, but keep it tidy). */
function welcomeKey(email) {
  return crypto.createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex').slice(0, 24);
}

function idempotencyKeyFor(email) {
  return `list-welcome/${welcomeKey(email)}`;
}

/**
 * Who gets the welcome this run.
 * @param {object} p
 * @param {{email:string, source?:string, market?:string, firstName?:string, _date?:string, action?:string}[]} p.submissions
 *   subscriber-form submissions, oldest first (both markets; West End ones carry market 'west-end')
 * @param {string|null} p.sendFrom   LIST_WELCOME_SEND_FROM (null = nobody)
 * @param {Date} p.now
 * @param {Set<string>} p.welcomed   welcomeKey()s already sent
 * @param {{broadway:Set<string>, 'west-end':Set<string>}} p.onListByMarket lowercased addresses on each list now
 * @param {Set<string>} p.accountEmails lowercased account addresses (skip: they get the account welcome)
 * @param {Set<string>} [p.unsubscribed] lowercased addresses unsubscribed in Resend (global flag)
 * @param {(e:string)=>boolean} [p.isTest]
 * @returns {{email:string, firstName:string|null, markets:string[]}[]}
 */
function planListWelcomes({ submissions, sendFrom, now, welcomed, onListByMarket, accountEmails, unsubscribed = new Set(), isTest = () => false }) {
  if (!sendFrom) return [];
  const from = Date.parse(sendFrom);
  const oldest = now.getTime() - MAX_SIGNUP_AGE_HOURS * 3600 * 1000;
  const byEmail = new Map();
  for (const s of submissions || []) {
    const typed = String(s.email || s._replyto || '').trim().toLowerCase();
    if (!typed || !typed.includes('@')) continue;
    // The list holds the corrected form of a certain typo (gmail.con -> gmail.com).
    const email = certainEmailFix(typed) || typed;
    const market = isLondonMarket(s.market) ? 'west-end' : 'broadway';
    const action = String(s.action || 'subscribe').toLowerCase();
    if (action === 'unsubscribe') {
      const prev = byEmail.get(email);
      if (prev) prev.markets = prev.markets.filter((m) => m !== market);
      continue;
    }
    if (action !== 'subscribe') continue;
    const source = String(s.source || '');
    if (source === 'auth-auto' || source === 'health-check') continue;
    const at = Date.parse(s._date || '');
    if (!Number.isFinite(at) || at < from || at < oldest) continue;
    if (welcomed.has(welcomeKey(email)) || accountEmails.has(email) || unsubscribed.has(email)) continue;
    if (isFakeEmail(email) || isTest(email)) continue;
    const list = onListByMarket[market];
    if (!list || !list.has(email)) continue;
    const prev = byEmail.get(email) || { email, firstName: null, markets: [] };
    if (!prev.markets.includes(market)) prev.markets.push(market);
    prev.firstName = prev.firstName || readerFirstName(s.firstName || s.name || '');
    byEmail.set(email, prev);
  }
  return [...byEmail.values()].filter((w) => w.markets.length).slice(0, PER_RUN_CAP);
}

/**
 * The highest-scoring show running now in a market, preferring one that opened
 * in the last year (so it isn't the same long-runner forever).
 * @param {{id:string,t:string,s:string,st:string,od?:string,cs?:number,cr?:{rc?:number}}[]} shows mobile-shows.json rows
 * @param {Map<string,string>} categoryById show id -> category from shows.json
 */
function pickTopShow(shows, categoryById, market, now = new Date()) {
  const want = market === 'west-end' ? 'west-end' : 'broadway';
  const open = (shows || []).filter((s) => s.st === 'open' && categoryById.get(s.id) === want
    && Number.isFinite(s.cs) && s.cr && (s.cr.rc || 0) >= 10);
  if (!open.length) return null;
  const yearAgo = now.getTime() - 365 * 86400 * 1000;
  const recent = open.filter((s) => Date.parse(s.od || '') >= yearAgo);
  const best = (recent.length ? recent : open).sort((a, b) => b.cs - a.cs)[0];
  return {
    title: best.t,
    score: Math.round(best.cs),
    url: `${SITE}/show/${best.s}?utm_source=list_welcome&utm_medium=email&utm_campaign=list_welcome`,
    // A show from the last year may not top every long-runner, so the email says so.
    openedThisYear: recent.length > 0,
  };
}

function startLine(topShow) {
  return topShow.openedThisYear ? 'the best-reviewed show to open in the last year' : 'the best-reviewed show running right now';
}

/**
 * @param {{email:string, firstName?:string|null, markets?:string[], topShow?:{title:string,score:number,url:string}|null}} p
 */
function buildListWelcomeEmail({ email, firstName = null, markets = ['broadway'], topShow = null }) {
  const westEndOnly = markets.length === 1 && markets[0] === 'west-end';
  const site = westEndOnly ? 'West End Scorecard' : 'Broadway Scorecard';
  const hi = firstName ? `Hi ${firstName},` : 'Hi there,';
  const gets = [];
  if (!westEndOnly) gets.push('A Sunday email with the week on Broadway: what opened, what the critics thought, and what\'s worth seeing.');
  if (markets.includes('west-end')) gets.push(westEndOnly
    ? 'A Monday email with the week in the West End: what opened, what the critics thought, and what\'s worth seeing.'
    : 'The West End edition on Monday mornings, with the same for London.');
  gets.push('A quick note on opening night, once the reviews for a new show are in.');
  const lines = [
    hi,
    '',
    `Thanks for joining the ${site} email list. I'm Tom, and I run the site on my own.`,
    '',
    'Here\'s what you\'ll get from me:',
    ...gets.map((g) => `- ${g}`),
  ];
  if (topShow) {
    lines.push('', `If you want somewhere to start, ${startLine(topShow)} is ${topShow.title}, with a Critic Score of ${topShow.score}:`, topShow.url);
  }
  lines.push('', 'If you ever have a question or an idea, just reply. It comes straight to me.', '', 'Tom');
  const text = lines.join('\n');

  const unsub = buildUnsubscribeUrl(email, westEndOnly ? 'west-end' : 'broadway');
  const p = (s) => `<p style="margin:0 0 16px;">${s}</p>`;
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#ffffff;">
<div style="max-width:560px;margin:0 auto;padding:24px 20px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:16px;line-height:1.55;color:#1a1a1a;">
${p(escapeHtml(hi))}
${p(`Thanks for joining the ${site} email list. I'm Tom, and I run the site on my own.`)}
${p('Here\'s what you\'ll get from me:')}
<ul style="margin:0 0 16px;padding-left:22px;">${gets.map((g) => `<li style="margin:0 0 6px;">${escapeHtml(g)}</li>`).join('')}</ul>
${topShow ? p(`If you want somewhere to start, ${startLine(topShow)} is <a href="${escapeHtml(topShow.url)}" style="color:#0a66c2;">${escapeHtml(topShow.title)}</a>, with a Critic Score of ${topShow.score}.`) : ''}
${p('If you ever have a question or an idea, just reply. It comes straight to me.')}
${p('Tom')}
<p style="margin:32px 0 0;font-size:13px;line-height:1.5;color:#595959;">You're getting this because you signed up at broadwayscorecard.com. <a href="${escapeHtml(unsub)}" style="color:#595959;">Unsubscribe</a></p>
</div></body></html>`;

  // The show title is the site's data, not Tom's words: leave it out of the voice check.
  const ownWords = topShow ? text.split(topShow.title).join('') : text;
  return { subject: `${SUBJECT_PREFIX}${site}`, text, html, problems: voiceProblems(ownWords) };
}

module.exports = {
  LIST_WELCOME_SEND_FROM,
  MAX_SIGNUP_AGE_HOURS,
  SUBJECT_PREFIX,
  PER_RUN_CAP,
  welcomeKey,
  idempotencyKeyFor,
  planListWelcomes,
  pickTopShow,
  buildListWelcomeEmail,
};
