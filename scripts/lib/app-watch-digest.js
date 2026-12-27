'use strict';
/**
 * app-watch-digest.js (BRO-9871): the iPhone app section of the morning digest.
 *
 * Tom (Dec 24 2026), after 7 app alert emails in 6 days, none needing him: "I don't need such
 * frequent alerts. And I'd want to know that they're already handled too." So app-health-watch.js
 * no longer emails each alert. It still files a card and starts a worker at once; this section
 * lists each alert once a day with what was done about it.
 *
 * The cards are the record: their state says what is happening, and the worker's INBOX-RESOLUTION
 * line says what it found. Reviews and star counts have no card; the watcher leaves those in the
 * state file it keeps in the Actions cache, which the digest only reads.
 *
 * Node built-ins only (the digest and the watcher both run without npm ci).
 */
const { isTerminalStateType } = require('./linear-state-types.js');
const { dropOwnerAsks } = require('./inbox-check-handoff.js');
const { resolutionText } = require('./app-health-watch.js');

const CARD_MARKER = 'inbox-review-key: inbox-review:issue:app-watch-';
const DRILL_MARKER = `${CARD_MARKER}drill-`;
const LINEAR_ISSUE_URL = 'https://linear.app/broadway-scorecard/issue/';
const LATE_AFTER_MS = 48 * 3600e3;
const FALLBACK_WINDOW_MS = 26 * 3600e3;
const MAX_SHOWN = 6;
const MAX_REVIEWS = 3;
// A digest reads the alerts a few minutes before it goes out, and the watcher may be mid-run then.
// Looking back this much further means those are shown (now and then twice), never lost.
const OVERLAP_MS = 30 * 60e3;

// inbox-review.js reads the digest the next day; it cuts this section out so handled app alerts
// are never filed again as new problems. The text cut covers a copy that lost the comments.
const START = '<!--app-watch:start-->';
const END = '<!--app-watch:end-->';
const HEADING = 'iPhone app';
const FOOTER = 'App alerts are checked about every hour. You get an email right away only if 3 or more people have crashes within a day.';
const stripOwnSection = (html) => String(html || '').replace(/<!--app-watch:start-->[\s\S]*?<!--app-watch:end-->/g, '');
function stripOwnText(text) {
  const footer = FOOTER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
  return String(text || '').replace(new RegExp(`(^|\\n)${HEADING}\\n(?:[^\\n]*\\n){0,80}?${footer}`, 'g'), '$1');
}

/**
 * When the previous morning digest went out (ms), or null. rows: Resend's sent list. One sent in
 * the last 6 hours is today's own (a re-send), so it does not count. PURE.
 */
function lastDigestMs(rows, nowMs) {
  const times = (rows || []).filter((e) => /^Morning digest/.test(String(e && e.subject)))
    .map((e) => Date.parse(String(e.created_at).trim().replace(' ', 'T').replace(/\+00$/, 'Z'))).filter((t) => nowMs - t > 6 * 3600e3);
  return times.length ? Math.max(...times) : null;
}

/** The alerts to show: every open one, and those closed since the last digest. PURE. */
function alertsToShow(cards, { sinceMs }) {
  return (cards || []).filter((c) => !String(c.description || '').includes(DRILL_MARKER)).map((c) => {
    const type = c.state && c.state.type;
    const closedAt = c.completedAt || c.canceledAt || c.updatedAt || c.createdAt; // Linear sets neither of the first two on a duplicate
    return {
      id: c.identifier,
      what: (/iOS app watch: (.+?)(?: \(\d{4}-\d\d-\d\d \d\d:\d\d UTC\))?$/.exec(String(c.title || '')) || [])[1] || 'an app alert',
      at: c.createdAt, state: type, closedAt, open: !isTerminalStateType(type),
    };
  }).filter((a) => a.open || Date.parse(a.closedAt) > sinceMs)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

/**
 * Everything the section needs. state: the watcher's saved state, or null. Throws when Linear
 * can't be read; a failed Resend read only widens nothing and falls back to the last 26 hours.
 */
async function fetchAppWatch({ linear, sentRows = async () => [], state = null, now = new Date() }) {
  let last = null;
  try { last = lastDigestMs(await sentRows(), now.getTime()); } catch { /* fallback window below */ }
  const sinceMs = last ? last - OVERLAP_MS : now.getTime() - FALLBACK_WINDOW_MS;
  const alerts = alertsToShow(await linear.listIssuesByProvenance({ since: '-P30D', descriptionMarkers: [CARD_MARKER] }), { sinceMs });
  const closed = alerts.filter((a) => !a.open).map((a) => a.id);
  const comments = closed.length ? await linear.listIssueComments(closed) : new Map();
  for (const a of alerts) a.answer = a.open ? '' : resolutionText(comments.get(a.id));
  const news = ((state && state.news) || []).filter((n) => n && Date.parse(n.at) > sinceMs);
  return {
    alerts,
    // Alerts nobody is on: the card could not be filed, or investigations are switched off.
    unfiled: [
      ...((state && state.unfiled) || []).map((u) => ({ what: (u.card && u.card.what) || 'an app alert' })),
      ...news.filter((n) => n.uninvestigated).map((n) => ({ what: n.uninvestigated, off: true })),
    ],
    news: news.filter((n) => (n.reviews || []).length || n.rating),
  };
}

const upper = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const etWhen = (d) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(d));
const clean = (s, max) => {
  const t = String(s || '').replace(/\s*\bBRO-\d+\b/g, '').replace(/\s*[—–]\s*/g, ', ').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  // Too long: stop after the last whole sentence that fits, or cut at a word.
  const whole = /^[\s\S]*[.!?](?=\s)/.exec(t.slice(0, max));
  return whole && whole[0].length > max / 3 ? whole[0] : `${t.slice(0, max - 3).replace(/\s+\S*$/, '')}...`;
};

/** What is happening with one alert, in Tom's words. PURE. */
function statusOf(a, now) {
  if (a.state === 'completed') return a.answer ? { done: true, word: 'Handled' } : { done: true, word: 'Closed, with no written answer' };
  if (a.state === 'duplicate') return { done: true, word: 'Same as a problem already being worked on' };
  if (!a.open) return { done: true, word: 'Closed without a fix' };
  const late = now.getTime() - Date.parse(a.at) > LATE_AFTER_MS ? '. It is taking longer than it should' : '';
  if (a.state === 'started') return { done: false, word: `Claude is looking into it now${late}` };
  if (a.state === 'backlog') return { done: false, word: `Paused for now${late}` };
  return { done: false, word: `Next in line for Claude${late}` };
}

function summaryLine(alerts, unfiled, now) {
  const total = alerts.length + unfiled.length;
  const states = alerts.map((a) => statusOf(a, now));
  const handled = states.filter((s) => s.word === 'Handled').length;
  const open = states.filter((s) => !s.done).length + unfiled.length;
  const all = total === 1 ? '' : total === 2 ? 'both ' : 'all ';
  const how = handled === total ? `${all}already handled`
    : open === 0 && !handled ? `${all}closed`
      : open === total ? (total === 1 ? 'still being worked on' : `${all}still being worked on`)
        : [handled && `${handled} already handled`, total - open - handled && `${total - open - handled} closed`, open && `${open} still being worked on`].filter(Boolean).join(', ');
  return `${total} alert${total === 1 ? '' : 's'}, ${how}${unfiled.some((u) => u.off) ? '.' : '. Nothing for you to do.'}`;
}

/**
 * The section, or '' when there is nothing to say. data undefined = not fetched (renders
 * nothing); readFailed = one plain line. PURE.
 */
function renderAppWatchBlock(data, { esc, now = new Date(), readFailed = false, compact = false } = {}) {
  const P = (t, style = '') => `<p style="font-size:14px;margin:0 0 8px;${style}">${t}</p>`;
  const H = `<p style="font-size:16px;font-weight:700;margin:18px 0 6px;">${HEADING}</p>`;
  const wrap = (rows) => [START, H, ...rows, P(esc(FOOTER), 'color:#666;font-size:13px;'), END].join('\n');
  if (readFailed) return wrap([P(esc("I couldn't load the app alerts today. Fixes for them still start on their own."), 'color:#666;')]);
  if (!data) return '';
  const { alerts = [], unfiled = [], news = [] } = data;
  if (!alerts.length && !unfiled.length && !news.length) return '';
  const rows = [];
  if (alerts.length || unfiled.length) rows.push(P(esc(summaryLine(alerts, unfiled, now))));
  if (!compact) {
    const items = alerts.slice(0, MAX_SHOWN).map((a) => {
      const s = statusOf(a, now);
      const color = s.word === 'Handled' ? '#15803d' : '#92400e';
      return `<b>${esc(upper(a.what))}</b> <span style="color:#666;">${esc(etWhen(a.at))} ET</span><br>`
        + `<span style="color:${color};font-weight:600;">${s.word === 'Handled' ? '&#10003; ' : ''}${esc(s.word)}.</span>`
        + `${a.answer ? ` ${esc(clean(dropOwnerAsks(a.answer), 300))}` : ''} <a href="${esc(LINEAR_ISSUE_URL + a.id)}" style="color:#1d4ed8;">Details</a>`;
    });
    items.push(...unfiled.map((u) => `<b>${esc(upper(u.what))}</b><br><span style="color:#92400e;font-weight:600;">${u.off ? 'Not looked into: automatic investigations are switched off.' : 'Claude couldn\'t start on this yet; it tries again every hour.'}</span>`));
    if (items.length) rows.push(`<ul style="font-size:14px;margin:0 0 10px;padding-left:18px;">${items.map((i) => `<li style="margin:0 0 10px;">${i}</li>`).join('')}</ul>`);
    if (alerts.length > MAX_SHOWN) rows.push(P(esc(`And ${alerts.length - MAX_SHOWN} older alerts.`), 'color:#444;'));
    const reviews = news.flatMap((n) => n.reviews || []);
    for (const r of reviews.slice(0, MAX_REVIEWS)) {
      const k = Math.max(0, Math.min(5, Number(r.rating) || 0));
      rows.push(P(`<b>New App Store review</b> <span style="color:#b8860b;">${'★'.repeat(k)}${'☆'.repeat(5 - k)}</span><br><b>${esc(clean(r.title, 100))}</b> ${esc(clean(r.body, 280))} <span style="color:#666;">(${esc(String(r.country || '').toUpperCase())} store)</span>`));
    }
    if (reviews.length > MAX_REVIEWS) rows.push(P(`And ${reviews.length - MAX_REVIEWS} more new App Store reviews.`));
  }
  // Several changes since the last digest read as one: first count to latest count.
  const ratings = news.map((n) => n.rating).filter(Boolean);
  if (ratings.length) {
    const to = ratings[ratings.length - 1];
    rows.push(P(esc(`App Store star ratings: ${ratings[0].from} before, ${to.to} now${to.average ? `, average ${Number(to.average).toFixed(1)} stars` : ''}.`)));
  }
  return rows.length ? wrap(rows) : '';
}

module.exports = { CARD_MARKER, START, END, FOOTER, stripOwnSection, stripOwnText, lastDigestMs, alertsToShow, fetchAppWatch, statusOf, renderAppWatchBlock };
