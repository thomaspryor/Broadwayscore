/**
 * show-updates-email.js (BRO-9318)
 *
 * The weekly "show updates" email: one per reader, one card per show that had
 * news, poster + critic score badge (whole number, PNG so Gmail dark mode
 * can't recolor it) + audience grade, then the news lines.
 *
 * Pure: takes plain data, returns { subject, html, text }. The sender
 * (scripts/send-follow-notifications.js) does the I/O.
 */

'use strict';

const { TOKENS, esc, audienceGrade, scoreBadge, posterImg } = require('./email-components');
const { escapeHtml, siteNameForMarket } = require('./email-templates');
const { isLondonMarket } = require('./venue-classification');
const { getTierMarket } = require('./market-label');
const { applyUtm } = require('./email-utm');
const { buildAppStoreBadgeHtml } = require('./app-store-email');
const { changeRank } = require('./show-updates');
const BRAND = require('./brand-colors');
const { getClosingExtensionCount, closingPrefix } = require('../../src/lib/closing-extensions');

const FONT = BRAND.font.family;
const SITE = 'https://broadwayscorecard.com';
const UTM_CAMPAIGN = 'show_updates';
const DATE_SPACES = / (?=\d)/g; // keeps "Jun 13, 2027" on one line
const CLOSING_COLOR = BRAND.accents.amber; // the site's closing-date color


// UTMs are added once to the finished HTML (applyUtm); links stay plain here.
function link(url) {
  return url;
}

/** Critic score badge: the shared email badge (email-components, BRO-9344). */
function criticBadge(score, market, size = 52) {
  return scoreBadge(score, market, { size });
}

function gradeChip(grade) {
  if (!grade) return '';
  const g = audienceGrade(gradeFloor(grade));
  return `<span style="display:inline-block;margin-top:6px;padding:3px 7px;border-radius:999px;background:${g.color}26;color:${g.color};font-size:11px;font-weight:700;line-height:1;white-space:nowrap;font-family:${FONT};"><span style="opacity:0.7;font-weight:600;">Audience&nbsp;</span>${esc(grade)}</span>`;
}

// Lowest combined score for a letter, so audienceGrade() returns its colors.
const GRADE_FLOOR = { 'A+': 90, A: 88, 'A-': 83, 'B+': 78, B: 73, 'B-': 68, 'C+': 63, C: 58, 'C-': 53, D: 48, F: 0 };
function gradeFloor(grade) { return GRADE_FLOOR[grade] ?? null; }

function statusLine(show) {
  const bits = [];
  const market = { broadway: 'Broadway', 'off-broadway': 'Off-Broadway', 'west-end': 'West End', 'off-west-end': 'Off-West End' }[show.category];
  if (market) bits.push(market);
  if (show.venue) bits.push(show.venue);
  if (show.status === 'previews') bits.push('In previews');
  else if (show.status === 'upcoming' || show.status === 'announced') bits.push('Coming soon');
  return bits.join(' · ');
}

/** "Jan 10, 2027", the short date the site's show cards use. */
function shortDate(iso) {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

/**
 * The show's closing date in the site's own words, or '' when none is known
 * (BRO-9894, Tom Dec 25: every show in this email carries its closing date).
 * Left out when a news line on the same card already gives that exact date.
 */
function closingLine(show, changes = [], now = new Date()) {
  const date = typeof show.closingDate === 'string' ? show.closingDate.slice(0, 10) : '';
  const parsed = new Date(`${date}T12:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) return '';
  if (changes.some(c => c.closingDate === date)) return '';
  const today = now.toLocaleDateString('en-CA', { timeZone: isLondonMarket(show.category) ? 'Europe/London' : 'America/New_York' });
  if (date < today) return `Closed ${shortDate(date)}`;
  return `${closingPrefix(getClosingExtensionCount(show))} ${shortDate(date)}`;
}

function anchorFor(type) {
  const t = String(type).split(':')[0];
  if (t === 'new-reviews' || t === 'score-change' || t === 'opening-night') return '#critic-reviews';
  if (t === 'lottery-added') return '#discount-tickets';
  return '';
}

function showCard(item, idx, now) {
  const { show, changes, source } = item;
  const showUrl = `${SITE}/show/${show.slug || show.id}`;
  const posterCell = posterImg(show, { width: 64, href: link(showUrl, `poster_${idx}`) });
  const lines = [...changes].sort((a, b) => changeRank(a) - changeRank(b)).map(c => {
    const href = link(`${showUrl}${anchorFor(c.type)}`, `news_${idx}`);
    return `<tr><td style="padding:5px 0 5px 12px;border-left:2px solid ${TOKENS.brand};font-size:15px;line-height:1.45;color:${TOKENS.text};font-family:${FONT};"><a href="${escapeHtml(href)}" style="color:${TOKENS.text};text-decoration:none;">${esc(c.message)}</a></td></tr>`;
  }).join('<tr><td style="height:6px;line-height:6px;font-size:0;">&nbsp;</td></tr>');
  const why = source === 'saved' ? 'On your Want to See list' : source === 'both' ? 'You follow it and want to see it' : 'You follow this show';
  const closing = closingLine(show, changes, now);
  return `<tr><td style="padding:0 0 14px;">
  <table width="100%" cellpadding="0" cellspacing="0" bgcolor="${TOKENS.surfaceRaised}" style="background:${TOKENS.surfaceRaised};border:1px solid ${TOKENS.border};border-radius:14px;">
    <tr><td style="padding:16px;">
      <table width="100%" cellpadding="0" cellspacing="0"><tr>
        <td width="64" valign="top" style="width:64px;padding-right:14px;">${posterCell}</td>
        <td valign="top" style="padding-right:10px;">
          <a href="${escapeHtml(link(showUrl, `title_${idx}`))}" style="font-size:18px;font-weight:700;line-height:1.25;color:${TOKENS.text};text-decoration:none;font-family:${FONT};">${esc(show.title)}</a>
          <div style="margin-top:4px;font-size:12px;line-height:1.4;color:${TOKENS.textMuted};font-family:${FONT};">${esc(statusLine(show))}</div>${closing ? `
          <div style="margin-top:2px;font-size:12px;font-weight:600;line-height:1.4;color:${CLOSING_COLOR};font-family:${FONT};">${esc(closing).replace(DATE_SPACES, '&nbsp;')}</div>` : ''}
          <div style="margin-top:2px;font-size:11px;line-height:1.4;color:${TOKENS.textDim};font-family:${FONT};">${esc(why)}</div>
        </td>
        <td width="52" valign="top" align="center" style="width:52px;text-align:center;">${criticBadge(item.score, getTierMarket(show))}<br>${gradeChip(item.audienceGrade)}</td>
      </tr></table>
      <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:14px;">${lines}</table>
    </td></tr>
  </table>
</td></tr>`;
}

function subjectFor(items) {
  const top = items[0];
  const lead = [...top.changes].sort((a, b) => changeRank(a) - changeRank(b))[0];
  const t = top.show.title;
  let head;
  switch (String(lead.type).split(':')[0]) {
    case 'opening-night': head = `${t} has opened`; break;
    case 'previews-start': head = `${t} is in previews`; break;
    case 'final-weeks': head = `Last two weeks for ${t}`; break;
    case 'closing-announced': case 'closing-shortened': head = `${t} has a closing date`; break;
    case 'closing-extended': head = `${t} extends`; break;
    case 'award-win': head = `${t} wins`; break;
    case 'award-nom': head = `${t} is nominated`; break;
    case 'score-change': head = `New critic score for ${t}`; break;
    case 'audience-grade': head = `New audience grade for ${t}`; break;
    case 'lottery-added': head = `Cheaper tickets for ${t}`; break;
    default: head = `New reviews for ${t}`;
  }
  return items.length > 1 ? `${head}, plus news on ${items.length - 1} more of your shows` : head;
}

/**
 * items: [{ show, changes, source: 'follow'|'saved'|'both', score, audienceGrade }]
 * opts: { email, settingsUrl, unfollowUrlFor(show), now }
 */
function buildShowUpdatesEmail(items, opts = {}) {
  const sorted = [...items].sort((a, b) =>
    Math.min(...a.changes.map(changeRank)) - Math.min(...b.changes.map(changeRank)));
  const allLondon = sorted.every(i => isLondonMarket(i.show.category));
  const market = allLondon ? 'west-end' : 'broadway';
  const siteName = siteNameForMarket(market);
  const [first, second] = siteName.split(' ').length > 2 ? [siteName.split(' ').slice(0, -1).join(' '), 'Scorecard'] : siteName.split(' ');
  const brandColor = allLondon ? BRAND.market.westEnd : TOKENS.brand;
  const n = sorted.length;
  const intro = n === 1 ? 'News on one of your shows this week.' : `News on ${n} of your shows this week.`;
  const myShows = link(`${SITE}/my-shows`, 'my_shows');
  const followOnly = sorted.filter(i => i.source === 'follow' && opts.unfollowUrlFor);
  const unfollowLinks = followOnly.map(i => `<a href="${escapeHtml(opts.unfollowUrlFor(i.show))}" style="color:${TOKENS.textMuted};">${esc(i.show.title)}</a>`).join(', ');

  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"><title>${esc(subjectFor(sorted))}</title></head>
<body bgcolor="${TOKENS.surface}" style="margin:0;padding:0;background:${TOKENS.surface};font-family:${FONT};">
<table width="100%" cellpadding="0" cellspacing="0" bgcolor="${TOKENS.surface}" style="background:${TOKENS.surface};padding:28px 14px;">
<tr><td align="center">
<table width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;">
  <tr><td style="padding-bottom:18px;border-bottom:1px solid ${TOKENS.borderSubtle};">
    <a href="${escapeHtml(link(SITE, 'logo'))}" style="text-decoration:none;"><span style="font-size:20px;font-weight:800;color:${TOKENS.text};letter-spacing:-0.02em;font-family:${FONT};">${esc(first)}</span><span style="font-size:20px;font-weight:800;color:${brandColor};letter-spacing:-0.02em;font-family:${FONT};">${esc(second || '')}</span></a>
  </td></tr>
  <tr><td style="padding:24px 0 4px;">
    <h1 style="margin:0;font-size:24px;font-weight:800;line-height:1.25;color:${TOKENS.text};font-family:${FONT};">Your shows this week</h1>
  </td></tr>
  <tr><td style="padding:0 0 20px;font-size:15px;line-height:1.5;color:${TOKENS.textMuted};font-family:${FONT};">${esc(intro)}</td></tr>
  ${sorted.map((item, idx) => showCard(item, idx, opts.now)).join('\n')}
  <tr><td align="center" style="padding:10px 0 28px;">
    <a href="${escapeHtml(myShows)}" style="display:inline-block;padding:12px 28px;background:${TOKENS.brand};color:${TOKENS.surface};font-size:14px;font-weight:700;text-decoration:none;border-radius:8px;font-family:${FONT};">See all your shows</a>
  </td></tr>
  <tr><td align="center" style="padding:0 0 22px;"><div style="margin:0 0 8px;font-size:13px;line-height:1.5;color:${TOKENS.textMuted};font-family:${FONT};">Broadway Scorecard is on iPhone.</div>${buildAppStoreBadgeHtml('show_updates')}</td></tr>
  <tr><td style="padding-top:18px;border-top:1px solid ${TOKENS.borderSubtle};font-size:12px;line-height:1.6;color:${TOKENS.textDim};font-family:${FONT};">
    You get this email in weeks when a show you follow or want to see has news: new reviews, a score or grade change, previews, opening, closing, awards or cheaper tickets.<br>
    ${opts.settingsUrl ? `<a href="${escapeHtml(opts.settingsUrl)}" style="color:${TOKENS.textMuted};">Choose which emails you get</a>` : ''}${unfollowLinks ? `${opts.settingsUrl ? ' · ' : ''}Stop following: ${unfollowLinks}` : ''}
  </td></tr>
</table>
</td></tr></table>
</body></html>`;

  const text = [
    'Your shows this week', intro, '',
    ...sorted.flatMap(i => [
      `${i.show.title}${i.score != null ? ` (critic score ${Math.round(i.score)}${i.audienceGrade ? `, audience ${i.audienceGrade}` : ''})` : ''}`,
      ...[closingLine(i.show, i.changes, opts.now)].filter(Boolean),
      ...[...i.changes].sort((a, b) => changeRank(a) - changeRank(b)).map(c => `- ${c.message}`),
      `${SITE}/show/${i.show.slug || i.show.id}`, '',
    ]),
    opts.settingsUrl ? `Choose which emails you get: ${opts.settingsUrl}` : '',
  ].join('\n');

  return { subject: subjectFor(sorted), html: applyUtm(html, { source: 'show_updates', campaign: UTM_CAMPAIGN }), text, market };
}

module.exports = { buildShowUpdatesEmail, criticBadge, subjectFor, closingLine };
