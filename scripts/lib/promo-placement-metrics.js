/** Keep low-volume placements visible in the weekly friction report (BRO-9721). */
function summarizePromoClicks(rows) {
  if (!rows.length) return '  (no promo clicks with placement data)';
  return rows.map(([placement, variant, n]) =>
    `  ${placement || '(unknown)'}${variant ? ` [${variant}]` : ''}: ${n}`
  ).join('\n');
}

module.exports = { summarizePromoClicks };
