// "Beyond NYC" band (owner, 2026-12-14, BRO-9294). The Broadway edition groups
// the out-of-town, tour, London and non-NYC opera sections after every NYC
// section, inside one panel in the West End Scorecard pink, so the switch from
// New York to everywhere else is obvious at a glance.
//
// beyondNycBlock(rows) takes already-rendered section rows (null for a section
// that did not fire) and returns one <tr>, or null when none rendered, so a
// quiet week shows no empty band.
//
// Light-mode clients: generate.mjs's prefers-color-scheme:light rule paints
// every table/td #0f0f14 !important, which would cover the tint. BEYOND_NYC_CSS
// pins the panel colour and makes the cells inside it transparent (cards keep
// their own bgcolor, so `table:not([bgcolor])` leaves them alone).
export const BEYOND_NYC_ACCENT = '#f472b6';
export const BEYOND_NYC_BG = '#2a1226';

export const BEYOND_NYC_CSS =
  `[bgcolor="${BEYOND_NYC_BG}"] { background-color: ${BEYOND_NYC_BG} !important; }\n` +
  `  [bgcolor="${BEYOND_NYC_BG}"] td, [bgcolor="${BEYOND_NYC_BG}"] table:not([bgcolor]) { background-color: transparent !important; }`;

export function beyondNycBlock(sectionRows) {
  const rows = (sectionRows || []).filter(Boolean);
  if (!rows.length) return null;
  return `<tr><td style="padding:36px 0 4px;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${BEYOND_NYC_BG}" data-beyond-nyc="1" style="background:${BEYOND_NYC_BG};border-radius:18px;border:1px solid rgba(244,114,182,.7);border-top:5px solid ${BEYOND_NYC_ACCENT};">
<tr><td style="padding:18px 4px 0;"><div style="font-size:11px;font-weight:700;letter-spacing:.14em;color:${BEYOND_NYC_ACCENT};">BEYOND NYC</div><div style="font-size:19px;font-weight:700;color:#fff;margin-top:4px;letter-spacing:-.01em;">Tryouts, tours, London &amp; more</div></td></tr>
<tr><td style="padding:0 0 14px;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">${rows.join('')}</table></td></tr>
</table></td></tr>`;
}
