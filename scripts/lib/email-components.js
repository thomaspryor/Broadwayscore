/**
 * email-components.js
 *
 * Centralized HTML builders for emails. Every site-style primitive used
 * in a Node email script (digests, broadcasts, alerts) MUST come from
 * here — no inline hex colors, no hand-rolled pills.
 *
 * Source of truth:
 *   - src/lib/audience-grade-utils.ts → audienceGrade()
 *   - src/app/globals.css .score-{must-see,great,good,tepid,skip}
 *   - src/components/show-cards/ShowPills.tsx
 *
 * Drift guard: tests/email-components-parity.test.mjs reads those source
 * files at test time and asserts the constants in this file still match.
 * If you change a color here, change the source file too — the test
 * will fail otherwise.
 *
 * Enforcement: CI greps scripts/send-*.js for inline hex colors.
 * If you find yourself writing `style="...#ef4444..."` in a digest, add
 * a builder here instead.
 *
 * Exports:
 *   TOKENS                — surface/text/brand hex constants
 *   scoreBadge(score, market, {size}) — the site ScoreBadge as a PNG <img> (number only)
 *   tierLabel(score, market)   — "Recommended" etc. in its tier color (site ShowListCard)
 *   posterImg(show, {width})   — the one email show tile: 2:3 poster (email-poster.js)
 *   starRow(rating)            — read-only stars in the site's star colors
 *   button(label, href, {variant}) — site gold primary / outlined secondary button
 *   criticTier(score, market)  — { bg, fg, label, glow } for a critic score
 *   audienceGrade(score)       — { grade, label, color, textColor } (mirrors src/lib)
 *   audienceChip(audience)     — small Audience pill: "Audience: A+ · 87"
 *   formatPill(type)           — MUSICAL / PLAY / OPERA / EVENT outline pill
 *   productionPill(isRevival)  — REVIVAL / ORIGINAL muted-fill pill
 *   categoryBadge(market)      — OFF-BROADWAY / WEST END / Off-WE (Broadway returns '')
 *   statusPill(status)         — NOW PLAYING / CLOSED / IN PREVIEWS / UPCOMING
 *   sitePill(label, opts)      — generic small pill matching ShowPills typography
 *   esc(str)                   — HTML-escape
 */

// ---------------------------------------------------------------------------
// Tokens — see memory/design-system.md. Mirrors src/app/globals.css :root.
// ---------------------------------------------------------------------------

const { resolveShowFormat } = require('./show-format');
const { badgeImg } = require('../newsletter/badge-render.mjs');
const { emailPoster, emailPosterUrl, POSTER_RATIO } = require('./email-poster');
const { getScoreTierId, SCORE_TIER_LABELS } = require('./score-tiers');

const TOKENS = {
  surface: '#0f0f14',
  surfaceRaised: '#1a1a24',
  surfaceOverlay: '#2a2a38',
  border: 'rgba(255,255,255,0.10)',
  borderSubtle: 'rgba(255,255,255,0.06)',
  text: '#f5e6d3',
  textMuted: '#a3a3b8',
  textDim: '#6b6b80',
  brand: '#d4a574',
  brandMuted: 'rgba(212,165,116,0.18)',
  open: '#10b981',
  warn: '#d97706',
};

// ---------------------------------------------------------------------------
// HTML escape
// ---------------------------------------------------------------------------

function esc(s) {
  if (s == null) return '';
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ---------------------------------------------------------------------------
// Critic score tier — mirrors globals.css .score-{must-see,great,good,tepid,skip}
// ---------------------------------------------------------------------------

const CRITIC_TIER_STYLE = {
  'must-see': { bg: 'linear-gradient(135deg, #DAA520 0%, #FFD700 30%, #FFF0A0 50%, #FFD700 70%, #DAA520 100%)', fg: '#1a1a1a', glow: true },
  recommended: { bg: '#22c55e', fg: '#ffffff', glow: false },
  'worth-seeing': { bg: '#14b8a6', fg: '#ffffff', glow: false },
  skippable: { bg: '#d97706', fg: '#1a1a1a', glow: false },
  'stay-away': { bg: '#ef4444', fg: '#ffffff', glow: false },
};

function criticTier(score, market) {
  if (score == null) return { bg: null, fg: '#9ca3af', label: 'TBD', glow: false };
  // Round before tiering — match the displayed Math.round(score) and the site's
  // ScoreBadge.getScoreTier (2026-06-30). Raw thresholds put a 64.69 in "Mixed"
  // while the badge shows 65 ("Worth Seeing"). Thresholds and labels (market-aware
  // Gold) come from score-tiers.js.
  const id = getScoreTierId(Math.round(score), market);
  const { bg, fg, glow } = CRITIC_TIER_STYLE[id];
  return { bg, fg, label: SCORE_TIER_LABELS[id], glow };
}

// ---------------------------------------------------------------------------
// Audience grade — verbatim mirror of src/lib/audience-grade-utils.ts
// ---------------------------------------------------------------------------

function audienceGrade(score) {
  if (score == null) return { grade: '—', label: 'No Data', color: '#6b7280', textColor: '#ffffff' };
  if (score >= 90) return { grade: 'A+', label: 'Loving It', color: '#22c55e', textColor: '#ffffff' };
  if (score >= 88) return { grade: 'A',  label: 'Loving It', color: '#22c55e', textColor: '#ffffff' };
  if (score >= 83) return { grade: 'A-', label: 'Liking It', color: '#14b8a6', textColor: '#ffffff' };
  if (score >= 78) return { grade: 'B+', label: 'Liking It', color: '#14b8a6', textColor: '#ffffff' };
  if (score >= 73) return { grade: 'B',  label: 'Shrugging', color: '#d97706', textColor: '#1a1a1a' };
  if (score >= 68) return { grade: 'B-', label: 'Shrugging', color: '#d97706', textColor: '#1a1a1a' };
  if (score >= 63) return { grade: 'C+', label: 'Disliking It', color: '#ef4444', textColor: '#ffffff' };
  if (score >= 58) return { grade: 'C',  label: 'Disliking It', color: '#ef4444', textColor: '#ffffff' };
  if (score >= 53) return { grade: 'C-', label: 'Disliking It', color: '#ef4444', textColor: '#ffffff' };
  if (score >= 48) return { grade: 'D',  label: 'Loathing It', color: '#ef4444', textColor: '#ffffff' };
  return { grade: 'F', label: 'Loathing It', color: '#ef4444', textColor: '#ffffff' };
}

// ---------------------------------------------------------------------------
// Builders — produce HTML strings
// ---------------------------------------------------------------------------

// ScoreBadge — THE email critic score badge (BRO-9344). Same as the site's
// ScoreBadge: a square in the tier color with only the rounded number (no
// "CRITICS" caption, no label inside). Rendered as a PNG by
// /api/newsletter-badge because Gmail iOS dark mode flips CSS text color on a
// colored box (BRO-1392); pixels can't be recolored. Five emails used to
// hand-roll their own badge (CSS spans/tds at 40/56/72/80px, one with a
// caption); the email-design guard (email-design-guard.test.mjs) now fails
// on any badge built outside this file.
const BADGE_TIER_ID = { 'must-see': 'gold', recommended: 'rec', 'worth-seeing': 'worth', skippable: 'skip', 'stay-away': 'miss' };
const GOLD_GLOW = '0 0 16px rgba(218,165,32,0.45)';

function scoreBadge(score, market, { size = 56 } = {}) {
  if (score == null || !Number.isFinite(Number(score))) {
    return badgeImg({ tier: null, score: null, size, fontSize: Math.round(size * 0.24), radius: size >= 48 ? 12 : 8 });
  }
  const rounded = Math.round(Number(score));
  const id = getScoreTierId(rounded, market);
  const tier = { id: BADGE_TIER_ID[id], label: SCORE_TIER_LABELS[id] };
  return badgeImg({
    tier, score: rounded, size,
    fontSize: Math.round(size * 0.47),
    radius: size >= 48 ? 12 : 8,
    shadow: id === 'must-see' ? GOLD_GLOW : null,
  });
}

// Tier label above/beside the badge, in the tier's color (site ShowListCard:
// "Critical Gold" / "Recommended" / ... over the badge).
const TIER_TEXT_COLOR = { 'must-see': '#FFD700', recommended: '#22c55e', 'worth-seeing': '#14b8a6', skippable: '#d97706', 'stay-away': '#ef4444' };
function tierLabel(score, market, { fontSize = 12 } = {}) {
  if (score == null) return '';
  const id = getScoreTierId(Math.round(Number(score)), market);
  return `<span style="font-size:${fontSize}px;font-weight:700;line-height:1.2;color:${TIER_TEXT_COLOR[id]};white-space:nowrap;">${esc(SCORE_TIER_LABELS[id])}</span>`;
}

// No picture for the show yet: a neutral box that says so (owner, Dec 14:
// "Image coming soon", like TodayTix), never an empty gap or a broken image.
// A table cell centers the words in every mail client. fluid: full width up
// to `width` (the opening-night banner slot).
// `name` (the show title) goes in data-no-image so the newsletter pre-send
// check can list every blank tile by show (copy-bans findBlankImageTiles).
function noImageBox({ width = 64, height = 96, fluid = false, shadow = '', name = '' } = {}) {
  const size = width < 56 ? 9 : width < 90 ? 11 : 15;
  const pad = width < 56 ? 2 : 6;
  const w = fluid ? `width:100%;max-width:${width}px` : `width:${width}px`;
  return `<table data-no-image="${esc(name) || '1'}" role="presentation" cellpadding="0" cellspacing="0" border="0" ${fluid ? 'width="100%"' : `width="${width}"`} style="${w};border-collapse:separate;"><tr>`
    + `<td align="center" valign="middle" height="${height}" bgcolor="${TOKENS.surfaceOverlay}" style="height:${height}px;padding:0 ${pad}px;border-radius:${fluid ? 12 : 8}px;${shadow}background:${TOKENS.surfaceOverlay};color:${TOKENS.textMuted};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:${size}px;line-height:1.3;text-align:center;">Image coming soon</td>`
    + '</tr></table>';
}

// Poster tile — every email shows a show as a 2:3 poster of fixed size
// (BRO-9344). Never pick images.thumbnail yourself: ~38% are square crops.
function posterImg(show, { width = 64, href = null, alt = null, ring = null } = {}) {
  const height = Math.round(width * POSTER_RATIO);
  const { url, exact } = emailPoster(show);
  const shadow = ring ? `box-shadow:0 0 0 2px ${ring};` : '';
  // A 2:3 crop fills a fixed 2:3 box. Any other picture keeps its own shape
  // (height:auto): Gmail ignores object-fit, so a fixed box would stretch it.
  const inner = url
    ? (exact
      ? `<img src="${esc(url)}" alt="${esc(alt != null ? alt : (show && show.title) || '')}" width="${width}" height="${height}" style="display:block;width:${width}px;height:${height}px;border-radius:8px;${shadow}border:0;background:${TOKENS.surfaceOverlay};">`
      : `<img src="${esc(url)}" alt="${esc(alt != null ? alt : (show && show.title) || '')}" width="${width}" style="display:block;width:${width}px;height:auto;border-radius:8px;${shadow}border:0;background:${TOKENS.surfaceOverlay};">`)
    : noImageBox({ width, height, shadow, name: (show && show.title) || '' });
  return href ? `<a href="${esc(href)}" style="display:block;text-decoration:none;">${inner}</a>` : inner;
}

// Square show tile (money email, owner 2026-12-16). url comes from email-poster squareThumbUrl,
// which only returns a picture that is really square; anything else gets the square no-image box.
function thumbImg(url, { size = 56, href = null, alt = '', name = '' } = {}) {
  const inner = url
    ? `<img src="${esc(url)}" alt="${esc(alt)}" width="${size}" height="${size}" style="display:block;width:${size}px;height:${size}px;border-radius:8px;border:0;background:${TOKENS.surfaceOverlay};">`
    : noImageBox({ width: size, height: size, name });
  return href ? `<a href="${esc(href)}" style="display:block;text-decoration:none;">${inner}</a>` : inner;
}

// Stars — read-only "You gave it" stars. Site colors: filled #FFD700
// (StarRating.tsx), empty outline #6B7280. PNG icons so half stars render
// in every client and Gmail dark mode can't recolor them.
const STAR_ICON = {
  full: 'https://broadwayscorecard.com/email/stars/full.png',
  half: 'https://broadwayscorecard.com/email/stars/half.png',
  empty: 'https://broadwayscorecard.com/email/stars/empty.png',
};
const STAR_COLORS = { filled: '#FFD700', empty: '#6B7280' };
function starRow(rating, { size = 15, showEmpty = true } = {}) {
  const r = Math.max(0, Math.min(5, Math.round(Number(rating) * 2) / 2));
  const out = [];
  for (let i = 1; i <= 5; i++) {
    const kind = r >= i ? 'full' : r >= i - 0.5 ? 'half' : 'empty';
    if (kind === 'empty' && !showEmpty) continue;
    out.push(`<img src="${STAR_ICON[kind]}" width="${size}" height="${size}" alt="" style="display:inline-block;width:${size}px;height:${size}px;border:0;vertical-align:-2px;margin-right:1px;">`);
  }
  const label = `${r} out of 5 stars`;
  return `<span role="img" aria-label="${label}" title="${label}" style="white-space:nowrap;">${out.join('')}</span>`;
}

// Buttons — site primary (gold fill, dark text) and secondary (outlined).
function button(label, href, { variant = 'primary', fontSize = 15 } = {}) {
  const style = variant === 'secondary'
    ? `background:${TOKENS.surfaceRaised};color:${TOKENS.brand};border:1px solid rgba(212,165,116,0.35);`
    : `background:${TOKENS.brand};color:${TOKENS.surface};border:1px solid ${TOKENS.brand};`;
  return `<a href="${esc(href)}" style="display:inline-block;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;padding:12px 24px;border-radius:8px;${style}font-size:${fontSize}px;font-weight:700;line-height:1.2;text-decoration:none;">${esc(label)}</a>`;
}

// AudienceChip — small pill, "Audience: A+ · 87" format.
function audienceChip(audience) {
  if (!audience || audience.score == null) {
    return `<span style="display:inline-flex;align-items:center;gap:5px;padding:3px 8px;border-radius:9999px;background:rgba(107,114,128,0.20);color:#9ca3af;font-size:10px;font-weight:700;line-height:1;letter-spacing:0.02em;"><span style="opacity:0.6;font-weight:600;">Audience:</span><span>—</span></span>`;
  }
  const g = audienceGrade(audience.score);
  return `<span style="display:inline-flex;align-items:center;gap:5px;padding:3px 8px;border-radius:9999px;background:${g.color}33;color:${g.color};font-size:10px;font-weight:700;line-height:1;letter-spacing:0.02em;"><span style="opacity:0.6;font-weight:600;">Audience:</span><span>${esc(g.grade)} · ${audience.score}</span></span>`;
}

// FormatPill — outline. musical/play/opera/special.
// Labels come from scripts/lib/show-format.js (mirror of src/lib/show-format.ts)
// so email and web never disagree. The previous local map defaulted every
// unknown type to PLAY, which shipped 43 `type: 'special'` shows — concerts,
// galas, immersive experiences — labelled as plays, in digest email as well as
// on the site.
function formatPill(type) {
  const fmt = resolveShowFormat(type);
  const cfg = { label: fmt.label, color: fmt.emailColor };
  return `<span style="display:inline-flex;align-items:center;padding:3px 10px;border-radius:9999px;font-size:10px;line-height:1;font-weight:600;letter-spacing:0.05em;text-transform:uppercase;border:1px solid ${cfg.color}80;color:${cfg.color};background:transparent;">${esc(cfg.label)}</span>`;
}

// ProductionPill — solid muted fill. revival/original.
function productionPill(isRevival) {
  const cfg = isRevival
    ? { label: 'REVIVAL', color: '#9ca3af', bg: 'rgba(107,114,128,0.20)' }
    : { label: 'ORIGINAL', color: '#fbbf24', bg: 'rgba(245,158,11,0.20)' };
  return `<span style="display:inline-flex;align-items:center;padding:3px 10px;border-radius:9999px;font-size:10px;line-height:1;font-weight:600;letter-spacing:0.05em;text-transform:uppercase;color:${cfg.color};background:${cfg.bg};">${esc(cfg.label)}</span>`;
}

// CategoryBadge — off-broadway / west-end / off-WE. Broadway returns ''.
function categoryBadge(market) {
  const cfg = {
    'off-broadway': { label: 'OFF-BROADWAY', color: '#818cf8', border: 'rgba(99,102,241,0.30)', bg: 'rgba(99,102,241,0.15)' },
    'west-end':     { label: 'WEST END',     color: '#2dd4bf', border: 'rgba(20,184,166,0.30)', bg: 'rgba(20,184,166,0.15)' },
    'off-west-end': { label: 'Off-WE',       color: '#9ca3af', border: 'rgba(255,255,255,0.10)', bg: 'rgba(255,255,255,0.05)' },
  }[market];
  if (!cfg) return '';
  return `<span style="display:inline-flex;align-items:center;padding:3px 10px;border-radius:9999px;font-size:10px;line-height:1;font-weight:600;letter-spacing:0.05em;text-transform:uppercase;color:${cfg.color};background:${cfg.bg};border:1px solid ${cfg.border};">${esc(cfg.label)}</span>`;
}

// StatusPill — show status (open / closed / previews / upcoming / announced).
function statusPill(status) {
  const cfg = {
    open:      { label: 'NOW PLAYING', color: '#34d399', bg: 'rgba(16,185,129,0.15)' },
    closed:    { label: 'CLOSED',      color: '#9ca3af', bg: 'rgba(107,114,128,0.15)' },
    previews:  { label: 'IN PREVIEWS', color: '#c084fc', bg: 'rgba(168,85,247,0.15)' },
    upcoming:  { label: 'UPCOMING',    color: '#60a5fa', bg: 'rgba(59,130,246,0.15)' },
    announced: { label: 'ANNOUNCED',   color: '#60a5fa', bg: 'rgba(59,130,246,0.15)' },
  }[status] || { label: String(status || '').toUpperCase(), color: '#9ca3af', bg: 'rgba(107,114,128,0.15)' };
  return `<span style="display:inline-flex;align-items:center;padding:3px 10px;border-radius:9999px;font-size:10px;line-height:1;font-weight:600;letter-spacing:0.05em;text-transform:uppercase;color:${cfg.color};background:${cfg.bg};">${esc(cfg.label)}</span>`;
}

// Generic small pill with the site's metrics — for action chips like
// "Needs help", "Broadcast ready". Pass color from TOKENS so the gate
// stays clean.
function sitePill(label, { color = TOKENS.textMuted, bg = TOKENS.surfaceOverlay, border = null } = {}) {
  const borderStyle = border ? `border:1px solid ${border};` : '';
  return `<span style="display:inline-flex;align-items:center;padding:3px 10px;border-radius:9999px;font-size:10px;line-height:1;font-weight:600;letter-spacing:0.05em;text-transform:uppercase;color:${color};background:${bg};${borderStyle}">${esc(label)}</span>`;
}

// The newsletter's header/section pieces (scripts/newsletter/generate.mjs, the Sunday email), so other
// reader emails look the same (owner, Dec 15: "does this design match our other emails?").
// Two-tone wordmark: white "Broadway", gold "Scorecard", small grey (TM). Live text, so it shows with images blocked.
function wordmark({ size = 22, href = null } = {}) {
  const mark = `<span style="font-size:${size}px;font-weight:700;color:#ffffff;letter-spacing:-0.02em">Broadway</span><span style="font-size:${size}px;font-weight:700;color:${TOKENS.brand};letter-spacing:-0.02em">Scorecard</span><span style="font-size:${Math.round(size * 0.4)}px;color:#6b7280;font-weight:400;vertical-align:super;margin-left:1px">&trade;</span>`;
  return href ? `<a href="${esc(href)}" style="text-decoration:none;color:inherit;display:inline-block">${mark}</a>` : mark;
}
// Section heading: white 16px title (a link when href is given), optional grey note on the right.
function sectionHeading(title, { href = null, note = null } = {}) {
  const t = href ? `<a href="${esc(href)}" style="color:#ffffff;text-decoration:none">${esc(title)}</a>` : esc(title);
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr><td${title.length <= 22 ? ' style="white-space:nowrap;padding-right:10px"' : ''}><h2 style="margin:0;font-size:16px;font-weight:600;color:#ffffff;letter-spacing:-.01em">${t}</h2></td>${note ? `<td align="right"><span style="font-size:13px;color:#9ca3af;font-weight:400">${esc(note)}</span></td>` : ''}</tr></table>`;
}
// The rounded card a section's rows sit in, with the newsletter's "See all →" link at the bottom.
function sectionCard(innerHtml, { seeAll = null } = {}) {
  const link = seeAll ? `<tr><td style="padding:8px 16px 10px;border-top:1px solid rgba(255,255,255,0.05)"><a href="${esc(seeAll.href)}" style="font-size:12px;color:${TOKENS.brand};text-decoration:none;font-weight:600">${esc(seeAll.label)} &rarr;</a></td></tr>` : '';
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${TOKENS.surfaceRaised}" style="background:${TOKENS.surfaceRaised};border-radius:16px;border:1px solid rgba(255,255,255,.05)"><tr><td style="padding:4px 16px">${innerHtml}</td></tr>${link}</table>`;
}
const sectionWrap = (headingHtml, bodyHtml) => `<tr><td style="padding:24px 4px 12px">${headingHtml}</td></tr><tr><td style="padding:0 4px 4px">${bodyHtml}</td></tr>`;

module.exports = {
  wordmark,
  sectionHeading,
  sectionCard,
  sectionWrap,
  TOKENS,
  emailPosterUrl,
  esc,
  criticTier,
  audienceGrade,
  scoreBadge,
  tierLabel,
  posterImg,
  noImageBox,
  thumbImg,
  starRow,
  STAR_COLORS,
  button,
  BADGE_TIER_ID,
  audienceChip,
  formatPill,
  productionPill,
  categoryBadge,
  statusPill,
  sitePill,
};
