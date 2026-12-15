'use strict';
// BRO-7512: pure decision for detect-star-band-regressions.js alert handling.
// 'resolve' = a clean corpus run (no actionable finding; false-truncation is report-only) so the
// open 'star-band:regressions' ledger row must be closed. Before this the detector returned
// silently and the row stayed open for weeks after the flagged reviews had drained.
function actionableFindings(findings) {
  return (findings || []).filter((f) => f && f.kind !== 'false-truncation');
}
function shouldResolveStarBandAlert(findings) {
  return actionableFindings(findings).length === 0;
}

// BRO-9421: the detector's own description says "no action needed" when --apply flagged the reviews
// (the normal drain re-scores them), yet the digest row was a plain task row, so digest-autofix
// filed a "BSC Daily: Star-band detector: N review(s) flagged..." card every time (4 in 30 days:
// BRO-8298/8405/9380/9385; the N in the title defeats title dedupe). An auto-repaired run is a
// receipt (info:true: one FYI line, never auto-dispatched). A dry run found nothing repaired, so
// it stays an actionable row.
function buildStarBandAlert({ actionable, byKind, byMarket, apply }) {
  const kinds = Object.fromEntries(Object.entries(byKind || {}).filter(([k]) => k !== 'false-truncation'));
  return {
    conditionKey: 'star-band:regressions',
    title: `Star-band detector: ${actionable.length} review(s) ${apply ? 'flagged for anchored re-score' : 'found'}`,
    description: `${JSON.stringify(kinds)} across the whole corpus, by market ${JSON.stringify(byMarket)}. ${apply ? 'Each was flagged needsRescore and the normal drain repairs it, no action needed.' : 'Dry run, nothing flagged.'}\n` + actionable.slice(0, 10).map(f => `- [${f.kind}] ${f.file} ${f.detail}`).join('\n'),
    severity: 'warning',
    disposition: 'digest',
    cooldownHours: 24,
    info: !!apply,
  };
}
module.exports = { actionableFindings, shouldResolveStarBandAlert, buildStarBandAlert };
