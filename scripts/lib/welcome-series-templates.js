'use strict';

/**
 * welcome-series-templates.js (BRO-9316): the getting-started emails.
 *
 * Every builder returns { subject, preheader, html, text }. Copy follows the
 * owner-approved "take five" page and Tom's reader voice: first person, "I"
 * never "we", signed "Tom", no ™, no em dashes, casual and thankful.
 *
 * Inputs are plain data the sender prepares (scripts/send-welcome-series.js);
 * the Scorecard numbers come from the site's own Scorecard code
 * (src/lib/stats-ui/critics.ts) so the email and My Shows > Scorecard agree.
 *
 * Layout matches the other reader emails (welcome-email.js, follow updates):
 * dark page, 560px column, two-tone wordmark, #1a1a24 cards, table markup
 * only (no flexbox, which Gmail and Outlook drop).
 */

const { FONT, escapeHtml } = require('./email-templates');
// The shared email design kit (BRO-9344): the site's badge, poster tile, stars and button.
const kit = require('./email-components');

const SITE = 'https://broadwayscorecard.com';
const GOLD = '#d4a574';
const SCORECARD_URL = `${SITE}/my-shows?tab=stats`;
const BEST_NOW_URL = `${SITE}/browse/best-broadway-show-right-now`;
const WEST_END_URL = `${SITE}/browse/west-end-shows`;
const LONDON_MARKETS = new Set(['west-end', 'off-west-end']);
const FIND_SHOW_URL = `${SITE}/?status=all#search`;
const TO_SEE_URL = `${SITE}/my-shows?tab=watchlist`;
const MIN_ENTRIES_FOR_STATS = 3; // src/lib/stats-ui/bundle.ts, pinned by the unit test

const esc = escapeHtml;
const showUrl = (slug, query = '') => `${SITE}/show/${encodeURIComponent(slug)}${query}`;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function hello(firstName) {
  return firstName ? `Hi ${firstName},` : 'Hi there,';
}

const CLOSE = 'If anything breaks or looks wrong, just reply. It comes straight to me.';

// ── Pieces ────────────────────────────────────────────────────────────────

function p(text, { size = 15, color = 'rgba(255,255,255,0.85)', align = 'left', pad = '8px 0' } = {}) {
  return `<tr><td style="padding:${pad};" align="${align}"><p style="margin:0;font-size:${size}px;color:${color};line-height:1.6;font-family:${FONT};text-align:${align};">${text}</p></td></tr>`;
}

function button(label, href) {
  return `<tr><td style="padding:14px 0 6px;" align="center">${kit.button(label, href)}</td></tr>`;
}

/**
 * A reader whose every show is in London gets London links, not Broadway's
 * best-of and closing-soon pages. Anyone else (or a reader we know nothing
 * about) gets Broadway, the site's default market.
 */
function isLondonReader(d) {
  const shows = [d.rated, d.want, d.seen, d.viewed, d.split ? [d.split] : null]
    .filter(Array.isArray).flat().filter(x => x && x.category);
  return shows.length > 0 && shows.every(x => LONDON_MARKETS.has(x.category));
}

function bestNowLink(d) {
  return isLondonReader(d)
    ? orLink('see the best-reviewed West End shows', WEST_END_URL)
    : orLink('see the best shows on Broadway right now', BEST_NOW_URL);
}

function orLink(label, href) {
  return p(`or <a href="${esc(href)}" style="color:${GOLD};">${esc(label)}</a>`, { size: 14, align: 'center', pad: '2px 0 10px', color: 'rgba(255,255,255,0.7)' });
}

/** The site's ScoreBadge (kit PNG, number only), coloured by the show's own market (West End Gold is 85). */
function badgeCell(score, market) {
  if (typeof score !== 'number' || !Number.isFinite(score)) return '';
  return `<td width="56" valign="middle" style="width:56px;padding-left:12px;">${kit.scoreBadge(score, market || 'broadway', { size: 56 })}</td>`;
}

// Read-only "you gave it" stars come from the kit (site #FFD700 / grey outline PNGs).
// The tap-to-rate row below uses the kit's empty star so both match.
// Tap-to-rate stars: the site's rate strip draws a gold outline (MyShowsClient, stroke #FFD700).
const RATE_STAR = `${SITE}/email/icons/rate-star.png`;

/** A rating as the site shows it. The plain-text twin turns the kit's aria-label back into stars. */
function starsHtml(n) {
  return kit.starRow(n, { size: 15 });
}

function starsText(n) {
  const full = Math.floor(n);
  const half = n - full >= 0.5;
  return '★'.repeat(full) + (half ? '½' : '');
}

/** One show: the kit's 2:3 poster tile, title + lines, critic badge on the right. */
function showRow(show, lines = []) {
  const lineHtml = lines.filter(Boolean).map(l => `<br><span style="font-size:13px;color:rgba(255,255,255,0.65);line-height:1.5;font-family:${FONT};">${l}</span>`).join('');
  return `<table width="100%" cellpadding="0" cellspacing="0"><tr>
      ${kit.emailPosterUrl(show) ? `<td width="48" valign="middle" style="width:48px;padding-right:12px;">${kit.posterImg(show, { width: 48, href: showUrl(show.slug), alt: '' })}</td>` : ''}
      <td valign="middle"><a href="${esc(showUrl(show.slug))}" style="font-size:16px;font-weight:700;color:#ffffff;text-decoration:none;font-family:${FONT};">${esc(show.title)}</a>${lineHtml}</td>
      ${badgeCell(show.criticScore, show.tierMarket)}
    </tr></table>`;
}

function card(innerRows) {
  return `<tr><td style="padding:10px 0;"><table width="100%" cellpadding="0" cellspacing="0" bgcolor="#1a1a24" style="background-color:#1a1a24;background:#1a1a24;border-radius:12px;border:1px solid rgba(212,165,116,0.12);">${innerRows.map((r, i) => `<tr><td style="padding:14px 16px;${i ? 'border-top:1px solid rgba(255,255,255,0.06);' : ''}">${r}</td></tr>`).join('')}</table></td></tr>`;
}

/** Five empty stars, each a link that opens the rating with that many stars set. */
function starRow(slug) {
  const cells = [1, 2, 3, 4, 5].map(n => `<td align="center" style="padding:0 3px;"><a href="${esc(showUrl(slug, `?rate=1&stars=${n}`))}" style="display:inline-block;width:44px;height:44px;text-decoration:none;" title="${n} star${n === 1 ? '' : 's'}"><img src="${RATE_STAR}" alt="${n} star${n === 1 ? '' : 's'}" width="34" height="34" style="display:block;width:34px;height:34px;border:0;margin:5px;"></a></td>`).join('');
  return `<table cellpadding="0" cellspacing="0" align="center" style="margin:10px auto 0;"><tr>${cells}</tr></table>
    <table width="236" cellpadding="0" cellspacing="0" align="center" style="margin:0 auto;"><tr><td data-caption style="font-size:11px;color:rgba(255,255,255,0.5);font-family:${FONT};">Didn't love it</td><td data-caption align="right" style="font-size:11px;color:rgba(255,255,255,0.5);font-family:${FONT};">Loved it</td></tr></table>`;
}

// The site's Want to See bookmark (RateActions.tsx), as a PNG: mail apps drop inline SVG.
const TO_SEE_ICON = `${SITE}/email/icons/to-see-bookmark.png`;

function saveButton(slug) {
  const href = esc(showUrl(slug, '?save=1'));
  return `<table cellpadding="0" cellspacing="0" align="center" style="margin:12px auto 0;"><tr><td bgcolor="${GOLD}" style="background-color:${GOLD};border-radius:8px;padding:9px 18px;"><table cellpadding="0" cellspacing="0"><tr><td valign="middle" style="padding-right:7px;"><a href="${href}" style="text-decoration:none;"><img src="${TO_SEE_ICON}" alt="" width="16" height="16" style="display:block;width:16px;height:16px;border:0;"></a></td><td valign="middle"><a href="${href}" style="font-size:14px;font-weight:700;color:#0f0f14;text-decoration:none;font-family:${FONT};line-height:16px;">Save to my To See list</a></td></tr></table></td></tr></table>`;
}

/** Big-number strip: [[value, caption], ...] */
function numbers(items) {
  const w = Math.floor(100 / items.length);
  return `<tr><td style="padding:10px 0;"><table width="100%" cellpadding="0" cellspacing="0" bgcolor="#1a1a24" style="background-color:#1a1a24;border-radius:12px;border:1px solid rgba(212,165,116,0.12);"><tr>${items.map(([v, c]) => `<td width="${w}%" align="center" valign="top" style="padding:14px 6px;"><span style="font-size:24px;font-weight:800;color:${GOLD};font-family:${FONT};">${esc(v)}</span><br><span style="font-size:12px;color:rgba(255,255,255,0.65);line-height:1.4;font-family:${FONT};">${esc(c)}</span></td>`).join('')}</tr></table></td></tr>`;
}

function dealLine(show) {
  const parts = [];
  const cur = show.currency || '$';
  if (show.lottery) parts.push(`Lottery ${cur}${show.lottery}`);
  if (show.rush) parts.push(`Rush ${cur}${show.rush}`);
  return parts.length ? `<span style="color:${GOLD};font-weight:600;">${esc(parts.join(' · '))}</span>` : '';
}

function infoLine(show) {
  return [show.venue, show.audienceGrade ? `Audiences: ${show.audienceGrade}` : null].filter(Boolean).map(esc).join(' · ');
}

function footer({ email, stopUrl }) {
  const who = email ? ` with ${esc(email)}` : '';
  return `<tr><td style="padding-top:20px;border-top:1px solid rgba(255,255,255,0.06);"><p style="margin:0;font-size:13px;color:rgba(255,255,255,0.55);line-height:1.6;font-family:${FONT};">You're getting this because you made a Broadway Scorecard account${who}. It's one of a few emails to help you get started. <a href="${esc(stopUrl)}" style="color:rgba(255,255,255,0.75);">Stop these getting-started emails</a>. Your other emails won't change.</p></td></tr>`;
}

function signature() {
  return `<tr><td style="padding:14px 0 20px;"><p style="margin:0;font-size:15px;color:#ffffff;line-height:1.5;font-family:${FONT};">Tom</p><p style="margin:0;font-size:13px;color:rgba(255,255,255,0.6);line-height:1.5;font-family:${FONT};">Broadway Scorecard</p></td></tr>`;
}

function page({ subject, preheader, rows, email, stopUrl }) {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><title>${esc(subject)}</title></head>
<body bgcolor="#0f0f14" style="margin:0;padding:0;background-color:#0f0f14;background:#0f0f14;font-family:${FONT};">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:#0f0f14;opacity:0;">${esc(preheader)}</div>
<table width="100%" cellpadding="0" cellspacing="0" bgcolor="#0f0f14" style="background-color:#0f0f14;background:#0f0f14;padding:28px 16px;">
<tr><td align="center" bgcolor="#0f0f14">
<table width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;">
  <tr><td style="padding-bottom:18px;border-bottom:1px solid rgba(212,165,116,0.2);"><span style="font-size:22px;font-weight:800;color:#ffffff;letter-spacing:-0.02em;font-family:${FONT};">Broadway</span><span style="font-size:22px;font-weight:800;color:${GOLD};letter-spacing:-0.02em;font-family:${FONT};">Scorecard</span></td></tr>
  <tr><td style="padding-top:18px;"></td></tr>
  ${rows.join('\n  ')}
  ${signature()}
  ${footer({ email, stopUrl })}
</table>
</td></tr></table>
</body></html>`;
}

/** Plain-text twin: strip tags from the same rows. */
function toText(rows, { email, stopUrl }) {
  const body = rows.join('\n')
    .replace(/<a [^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/gi, (m, href, label) => {
      const l = label.replace(/<[^>]+>/g, '').replace(/&#9734;/g, '').trim();
      return l ? `${l} (${href.replace(/&amp;/g, '&')})` : '';
    })
    .replace(/<td data-caption[^>]*>.*?<\/td>/gi, '')
    .replace(/<span role="img" aria-label="([\d.]+) out of 5 stars"[^>]*>.*?<\/span>/gi, (m, n) => starsText(Number(n)))
    .replace(/<img [^>]*alt="([^"]+)"[^>]*>/gi, '$1')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/td>/gi, ' ')
    .replace(/<\/(tr|p|table)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .split('\n').map(s => s.trim()).filter((s, i, a) => s || (a[i - 1] && a[i - 1].trim()))
    .join('\n');
  return `${body}\n\nTom\nBroadway Scorecard\n\n--\nYou're getting this because you made a Broadway Scorecard account${email ? ` with ${email}` : ''}. Stop these getting-started emails: ${stopUrl}\n`;
}

function finish({ subject, preheader, rows, email, stopUrl }) {
  return { subject, preheader, html: page({ subject, preheader, rows, email, stopUrl }), text: toText(rows, { email, stopUrl }) };
}

// src/lib/stats-ui/critics.ts ALIGNMENT_WINDOW, pinned by the unit test so the
// row verdicts and the site's "X of Y within 10 points" can't drift apart.
const ALIGNMENT_WINDOW = 10;

/**
 * How one rating lines up with the critics, in the site's terms: stars on the
 * 100-point scale (stars x 20) against the Critic Score in the badge beside it.
 * Returns { kind: 'aligned'|'higher'|'lower'|null, points }.
 */
function criticVerdict(stars, criticScore) {
  if (typeof stars !== 'number' || typeof criticScore !== 'number') return { kind: null, points: 0 };
  const delta = stars * 20 - criticScore;
  if (Math.abs(delta) <= ALIGNMENT_WINDOW) return { kind: 'aligned', points: Math.round(Math.abs(delta)) };
  return { kind: delta > 0 ? 'higher' : 'lower', points: Math.round(Math.abs(delta)) };
}

/**
 * Two lines under the title: your stars, then a plain verdict against the
 * critics (Tom, Dec 14: the row has to show how you line up, not just your stars).
 * Returns HTML: callers must not escape it again.
 */
function youVsCriticsLines(r) {
  const v = criticVerdict(r.stars, r.criticScore);
  const lines = [`You gave it ${starsHtml(r.stars)}`];
  if (v.kind === 'aligned') lines.push(`<b style="color:${GOLD};">In step with the critics</b>`);
  else if (v.kind === 'higher') lines.push(`<b style="color:#ffffff;">You liked it more than the critics</b> (${v.points} points higher)`);
  else if (v.kind === 'lower') lines.push(`<b style="color:#ffffff;">The critics liked it more than you</b> (${v.points} points lower)`);
  return lines;
}

// ── Day 0: the welcome, take six: show what the account does (Tom, Dec 14) ──
//
// Tom: the welcome must EDUCATE new accounts on what they get, visually, not
// in paragraphs. Each feature is a short heading, one sentence, and either
// the reader's own shows or ONE picture of the real thing on the site (cut
// from a 25-show test account, labelled EXAMPLE above the picture). The
// feature the reader already used leads. Claims match the site: the Scorecard
// opens at MIN_ENTRIES_FOR_STATS shows in Seen; the critics comparison needs
// MIN_RATED_WITH_SCORE rated shows with a critic score; the To See list shows
// closing dates (scores and prices are on each show's page).

const MIN_RATED_WITH_SCORE = 5; // src/lib/stats-ui/critics.ts, pinned by the unit test
const WELCOME_IMG = (name) => `${SITE}/email/welcome/${name}.jpg`;

function siteShot(name, alt) {
  return `<tr><td style="padding:10px 0 0;"><span style="display:inline-block;padding:2px 8px;border-radius:999px;background:rgba(212,165,116,0.18);color:${GOLD};font-size:11px;font-weight:700;letter-spacing:0.08em;font-family:${FONT};">EXAMPLE</span></td></tr>
  <tr><td style="padding:6px 0 2px;"><img src="${WELCOME_IMG(name)}" alt="${esc(`Example: ${alt}`)}" width="520" style="display:block;width:100%;max-width:520px;height:auto;border-radius:12px;border:1px solid rgba(212,165,116,0.18);"></td></tr>`;
}

/** One feature: a small gold eyebrow, a heading, a sentence. */
function feature(eyebrow, heading, body) {
  return `<tr><td style="padding:26px 0 4px;"><p style="margin:0 0 4px;font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:${GOLD};font-family:${FONT};">${esc(eyebrow)}</p><p style="margin:0 0 6px;font-size:20px;font-weight:800;color:#ffffff;line-height:1.3;font-family:${FONT};">${esc(heading)}</p><p style="margin:0;font-size:15px;color:rgba(255,255,255,0.8);line-height:1.55;font-family:${FONT};">${body}</p></td></tr>`;
}

/** "your 2 ratings" / "3 of your 9 ratings": never claim more rows than are shown. */
function someOf(n, shown, one, many) {
  return n <= shown ? `your ${n === 1 ? one : `${n} ${many}`}` : `${shown} of your ${n} ${many}`;
}

function diaryBlock(d) {
  const rows = [feature('Your diary', 'Keep a diary of every show you see',
    "Mark a show as seen, give it stars and the date, and it goes in your diary with its poster. Every show you've seen, in one place.")];
  if (d.seen && d.seen.length) {
    const n = d.seen.length;
    const rateWhich = n === 1 ? 'it' : n <= 3 ? 'them' : 'the first 3';
    // Only a total when it is the whole story: a reader who has rated shows (or has more
    // diary rows) must not read "You've marked 1 show" under "82 shows logged". "No stars
    // yet" is true whether a show is an unrated diary row or a seen mark outside the diary.
    const onlyThese = !(d.rated && d.rated.length) && (d.seenCount || 0) === 0;
    rows.push(p(onlyThese
      ? `You've marked ${plural(n, 'show', 'shows')} as seen. Tap the stars to rate ${rateWhich}:`
      : `${n === 1 ? '1 show you\'ve seen has' : `${n} shows you've seen have`} no stars yet. Tap the stars to rate ${rateWhich}:`, { size: 14 }));
    rows.push(card(d.seen.slice(0, 3).map(s => `${showRow(s, [esc(s.venue || '')])}${starRow(s.slug)}`)));
  } else if (d.rated && d.rated.length) {
    // Their diary already has shows in it: point at theirs, no example.
    const n = Math.max(d.seenCount || 0, d.rated.length);
    rows.push(p(`Yours already has ${plural(n, 'show', 'shows')}. <a href="${esc(`${SITE}/my-shows`)}" style="color:${GOLD};">See my diary</a>`, { size: 14 }));
  } else {
    rows.push(siteShot('diary', 'posters in a diary, each with its stars and date'));
  }
  return rows;
}

function scorecardBlock(d) {
  const ratedN = (d.rated || []).length;
  const open = (d.seenCount || 0) >= MIN_ENTRIES_FOR_STATS;
  const compares = d.critics && d.critics.comparable >= MIN_RATED_WITH_SCORE;
  if (open) {
    // Already open (path A): their own Scorecard, no example.
    const rows = [feature('Your Scorecard', 'Your Scorecard is already open',
      'It shows your shows, hours in a seat and the theaters you\'ve been to, and how your taste lines up with the critics.')];
    const nums = [[String(d.seenCount), 'shows logged']];
    if (compares) nums.push([`${d.critics.aligned} of ${d.critics.comparable}`, 'within 10 points of the critics']);
    rows.push(numbers(nums));
    if (compares) rows.push(p(`Your Scorecard says <b style="color:#fff;">${esc(d.critics.label)}</b>.`, { size: 14 }));
    else rows.push(p(`Rate ${plural(MIN_RATED_WITH_SCORE - (d.critics ? d.critics.comparable : 0), 'more show', 'more shows')} that critics reviewed and it adds how often you agree with them.`, { size: 14 }));
    const show = d.split || (d.rated || [])[0];
    if (show) {
      rows.push(p(d.split ? 'Your biggest split with the critics so far:' : 'One of your ratings next to the critics:', { size: 14 }));
      rows.push(card([showRow(show, youVsCriticsLines(show))]));
    }
    rows.push(button('See my Scorecard', SCORECARD_URL));
    return rows;
  }
  const rows = [feature('Your Scorecard', 'See how your taste stacks up against the critics',
    `Log ${MIN_ENTRIES_FOR_STATS} shows and your Scorecard opens: hours in a seat, the theaters you've been to and more. Rate ${MIN_RATED_WITH_SCORE} that critics reviewed and it shows how often you agree with them.`)];
  // Shows marked seen without stars are not diary rows yet, so the Scorecard does not
  // count them. Say so next to "Log 3 shows", or "You've marked 3 shows" reads as done.
  // Never more than the shows listed (ids missing from the catalog are dropped from d.seen).
  const addable = Math.min(d.seenAddable || 0, (d.seen || []).length);
  if (addable) {
    const need = MIN_ENTRIES_FOR_STATS - (d.seenCount || 0);
    const marked = addable === 1 ? 'the show you marked as seen' : `the ${addable} shows you marked as seen`;
    rows.push(p(addable >= need
      ? `Rate ${need === addable ? marked : `${need} of ${marked}`} and your Scorecard opens.`
      : addable === 1 ? 'The show you marked as seen counts once you rate it.'
        : `The ${addable} shows you marked as seen count once you rate them.`, { size: 14 }));
  }
  if (ratedN) {
    rows.push(p(`Here ${ratedN === 1 ? 'is' : 'are'} ${someOf(ratedN, 3, 'first rating', 'ratings')} next to the critics:`, { size: 14 }));
    rows.push(card(d.rated.slice(0, 3).map(r => showRow(r, youVsCriticsLines(r)))));
    rows.push(siteShot('scorecard', 'a Scorecard after 25 shows: 53 hours in a seat, 15 theaters'));
  } else {
    rows.push(siteShot('vs-critics', 'how a reader with 25 shows lines up with the critics'));
  }
  return rows;
}

function toSeeBlock(d) {
  const updates = d.showUpdatesOn ? " And I'll email you on Thursdays when one of them gets new reviews, a lottery or a closing date." : '';
  const rows = [feature('Your To See list', 'Keep track of what you want to see',
    `Save a show and it goes on your To See list, which flags anything closing soon.${updates}`)];
  if (d.want && d.want.length) {
    rows.push(p(`Here ${d.want.length === 1 ? 'is' : 'are'} ${someOf(d.want.length, 3, 'saved show', 'saved shows')}, with the critics' score and any lottery or rush:`, { size: 14 }));
    rows.push(card(d.want.slice(0, 3).map(s => showRow(s, [infoLine(s), dealLine(s)]))));
    rows.push(button('See my To See list', TO_SEE_URL));
  } else if (d.viewed && d.viewed.length) {
    rows.push(p("Here are shows you looked at, with the critics' score and any lottery or rush. Tap Save on any you're thinking about:", { size: 14 }));
    rows.push(card(d.viewed.slice(0, 3).map(s => `${showRow(s, [infoLine(s), dealLine(s)])}${saveButton(s.slug)}`)));
  } else {
    rows.push(siteShot('to-see', 'a To See list, with the shows still playing marked Open'));
  }
  return rows;
}

/**
 * The day-0 welcome for every path (Tom chose take six over the six
 * per-path welcomes, Dec 14): the same three features, ordered so the one
 * the reader already used comes first, with their own shows wherever we
 * have them.
 */
function welcomeEducate(d) {
  const name = d.firstName ? `, ${d.firstName}` : '';
  const subject = `Welcome${name}. Here's what your account does`;
  const preheader = 'A diary of every show, your Scorecard against the critics, and a To See list.';
  const has = (k) => Array.isArray(d[k]) && d[k].length > 0;
  const order = has('rated') ? ['scorecard', 'diary', 'toSee']
    : has('seen') ? ['diary', 'scorecard', 'toSee']
      : has('want') || has('viewed') ? ['toSee', 'diary', 'scorecard']
        : ['diary', 'scorecard', 'toSee'];
  const blocks = { diary: diaryBlock, scorecard: scorecardBlock, toSee: toSeeBlock };
  const rows = [p(esc(hello(d.firstName))), p("I'm Tom. I built Broadway Scorecard on my own to round up what every critic thinks of every show. Thanks for making an account. Here's what it does for you:")];
  for (const k of order) rows.push(...blocks[k](d));
  rows.push('<tr><td style="padding:22px 0 0;"></td></tr>');
  if (has('seen') && !has('rated')) rows.push(button(d.seen.length === 1 ? 'Rate the show I saw' : `Rate my ${d.seen.length} shows`, `${SITE}/my-shows`));
  else rows.push(button(has('rated') ? "Log another show I've seen" : 'Log the last show I saw', FIND_SHOW_URL));
  rows.push(bestNowLink(d));
  rows.push(p(esc(CLOSE)));
  return finish({ subject, preheader, rows, email: d.email, stopUrl: d.stopUrl });
}

// ── Day 2: the plain note ─────────────────────────────────────────────────

/** Plain text on purpose: it should read like a note from a person. */
/**
 * An email that asks the reader something goes out as a plain personal email
 * from Tom (Tom, Dec 14): no design kit, no wordmark, no dark page, the look
 * of a note typed in Gmail. `personal: true` makes the sender use Tom's name
 * as the From. Designed layouts are for the product emails only.
 */
function plainNote({ subject, preheader, paragraphs, email, stopUrl }) {
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:12px;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;opacity:0;">${esc(preheader)}</div>
<div style="max-width:560px;">
${paragraphs.map(x => `<p style="margin:0 0 14px;">${x}</p>`).join('\n')}
<p style="margin:24px 0 0;font-size:12px;color:#777;">You're getting this because you made a Broadway Scorecard account${email ? ` with ${esc(email)}` : ''}. <a href="${esc(stopUrl)}" style="color:#777;">Stop these getting-started emails</a></p>
</div></body></html>`;
  const text = `${paragraphs.map(x => x.replace(/<br>/g, '\n').replace(/<[^>]+>/g, '')).join('\n\n')}\n\n--\nYou're getting this because you made a Broadway Scorecard account. Stop these getting-started emails: ${stopUrl}\n`;
  return { subject, preheader, html, text, personal: true };
}

/** "Hamilton, Wicked and 3 more": up to three names, the rest counted. */
function someTitles(titles, max = 3) {
  if (titles.length <= max) return listTitles(titles);
  return `${titles.slice(0, max).join(', ')} and ${plural(titles.length - max, 'other', 'others')}`;
}

/** What this reader did on the site, in one sentence, from their real activity. */
function whatYouDid(d) {
  if (d.rated && d.rated.length) return `You've rated ${someTitles(d.rated)} so far.`;
  if (d.want && d.want.length) return `You saved ${someTitles(d.want)} to your To See list.`;
  if (d.seen && d.seen.length) return `You marked ${someTitles(d.seen)} as seen.`;
  if (d.viewed && d.viewed.length) return `You had a look at ${someTitles(d.viewed)}.`;
  return '';
}

const signedUp = (d) => (d.signupDay ? `on ${d.signupDay}` : 'a couple of days ago');

/** Day 2 for people who used the site (paths A-D). Plain, from Tom, personal. */
function noteQuestion(d) {
  const did = whatYouDid(d);
  return plainNote({
    subject: 'Quick question',
    preheader: 'What would make Broadway Scorecard more useful to you?',
    paragraphs: [
      esc(hello(d.firstName)),
      esc(`You signed up for Broadway Scorecard ${signedUp(d)}.${did ? ` ${did}` : ''} I'd love to know what you think so far.`),
      'What would make it more useful to you? A feature you wish it had, something that confused you, a show you think I got wrong. Anything.',
      'Just hit reply. It comes straight to my inbox and I read every one.',
      'Thanks,<br>Tom',
    ],
    email: d.email, stopUrl: d.stopUrl,
  });
}

/** Day 2 for people who only browsed or did nothing yet (paths E-F). */
function noteFound(d) {
  const did = whatYouDid(d);
  return plainNote({
    subject: 'Did you find what you were looking for?',
    preheader: 'If not, tell me what you were after.',
    paragraphs: [
      esc(hello(d.firstName)),
      esc(`You signed up for Broadway Scorecard ${signedUp(d)}.${did ? ` ${did}` : ''} Did you find what you were looking for?`),
      "If not, hit reply and tell me what you were after: picking a show, cheap seats, something for a visit, anything. It comes straight to me, and I'll help if I can.",
      'Thanks,<br>Tom',
    ],
    email: d.email, stopUrl: d.stopUrl,
  });
}

// ── Day 10 ────────────────────────────────────────────────────────────────

/**
 * Raters whose Scorecard moved since the welcome.
 * @param {{firstName, email, stopUrl, ratedCount, wantCount, critics, split, added: string[]}} d
 */
function day10Scorecard(d) {
  const subject = d.firstName ? `Your Scorecard, ${d.firstName}` : 'Your Scorecard';
  const rows = [p(esc(hello(d.firstName)))];
  // Lead with what changed since the welcome email (independent review, Dec 14:
  // the first draft repeated day 0's numbers and split).
  const allFresh = d.addedRated || [];
  const fresh = allFresh.slice(0, 3);
  let preheader;
  if (fresh.length) {
    rows.push(p(allFresh.length === 1
      ? `Since my welcome email you rated <b style="color:#fff;">${esc(fresh[0].title)}</b>. Here's how it lined up with the critics:`
      : `Since my welcome email you've rated ${plural(allFresh.length, 'more show', 'more shows')}. Here's how ${allFresh.length > fresh.length ? `${fresh.length} of them` : 'they'} lined up with the critics:`));
    rows.push(card(fresh.map(r => showRow(r, youVsCriticsLines(r)))));
    const v = criticVerdict(fresh[0].stars, fresh[0].criticScore);
    preheader = v.kind === 'aligned' ? `${fresh[0].title}: in step with the critics.`
      : v.kind === 'higher' ? `${fresh[0].title}: you liked it more than the critics did.`
      : `${fresh[0].title}: the critics liked it more than you did.`;
  } else {
    const logged = loggedTitles(d.added || []);
    rows.push(p(logged ? `Since my welcome email you've logged ${logged}.` : "You've added to your diary since my welcome email."));
    preheader = `${plural(d.ratedCount, 'show', 'shows')} rated so far.`;
  }
  rows.push(p("Here's your Scorecard now:"));
  const nums = [[String(d.ratedCount), 'shows rated']];
  if (d.critics && d.critics.comparable >= 5) nums.push([`${d.critics.aligned} of ${d.critics.comparable}`, 'within 10 points of the critics']);
  if (d.wantCount) nums.push([String(d.wantCount), 'on your To See list']);
  rows.push(numbers(nums));
  if (d.critics && d.critics.comparable >= 5) rows.push(p(`Your Scorecard says <b style="color:#fff;">${esc(d.critics.label)}</b>.`));
  rows.push(button('See your Scorecard', SCORECARD_URL));
  return finish({ subject, preheader, rows, email: d.email, stopUrl: d.stopUrl });
}

/** Path E: real news on a show they looked at. items: [{show, news}] */
/**
 * Day 10 for people who only browsed: a heads-up about a show they looked at.
 * Nothing about the show has to have changed, so it never says "update" or
 * "news": a closing date is a reminder ("it closes January 17"), and reviews
 * count only when the show opened after they looked (item.kind 'reviews').
 */
function day10News(d) {
  const items = d.items.slice(0, 3);
  const first = items[0];
  const t = first.show.title;
  const closing = items.filter(i => i.kind === 'closing');
  const reviews = items.filter(i => i.kind === 'reviews');
  let subject;
  let intro;
  if (items.length === 1 && first.kind === 'closing') {
    subject = `${t} closes ${first.dateText}`;
    intro = `You looked at ${esc(t)} on Broadway Scorecard. Heads up: it closes ${esc(first.dateText)}, ${esc(first.leftText)}, in case you still want to catch it.`;
  } else if (items.length === 1) {
    subject = `The reviews are in for ${t}`;
    intro = `You looked at ${esc(t)} before it opened. It has opened now and the critics have weighed in.`;
  } else if (!reviews.length) {
    subject = 'Shows you looked at are closing soon';
    intro = 'A few shows you looked at on Broadway Scorecard close soon. Here are their last dates, in case you still want to catch one:';
  } else if (!closing.length) {
    subject = 'The reviews are in for shows you looked at';
    intro = 'A few shows you looked at before they opened have opened now, and the critics have weighed in:';
  } else {
    subject = 'Shows you looked at: closing dates and new reviews';
    intro = 'Some shows you looked at on Broadway Scorecard close soon, and some just got their reviews:';
  }
  const preheader = items.length === 1
    ? (first.kind === 'closing' ? `That's ${first.leftText}, if you still want to catch it.` : first.news)
    : items.map(i => `${i.show.title}: ${i.news}`).join(' · ');
  const rows = [p(esc(hello(d.firstName))), p(intro)];
  rows.push(card(items.map(({ show, news }) => `${showRow(show, [`<span style="color:${GOLD};font-weight:600;">${esc(news)}</span>`, dealLine(show)])}${saveButton(show.slug)}`)));
  return finish({ subject, preheader, rows, email: d.email, stopUrl: d.stopUrl });
}

/** Show titles in white so a one-word title ("Wanted") reads as a show, not a word. */
function loggedTitles(titles) {
  return listTitles(titles.map(t => `<b style="color:#fff;">${esc(t)}</b>`));
}

function listTitles(titles) {
  if (titles.length <= 1) return titles[0] || '';
  if (titles.length === 2) return `${titles[0]} and ${titles[1]}`;
  return `${titles.slice(0, -1).join(', ')} and ${titles[titles.length - 1]}`;
}

module.exports = {
  welcomeEducate,
  noteQuestion, noteFound, day10Scorecard, day10News,
  MIN_ENTRIES_FOR_STATS, MIN_RATED_WITH_SCORE, SCORECARD_URL, FIND_SHOW_URL, BEST_NOW_URL,
  starsText, listTitles, criticVerdict, ALIGNMENT_WINDOW,
};
