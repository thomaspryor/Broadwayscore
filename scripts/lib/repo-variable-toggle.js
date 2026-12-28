'use strict';
/**
 * BRO-8941: allowlist for .github/workflows/repo-variable-toggle.yml.
 * name -> values the readers accept (see the reader noted on each). 'read' prints the
 * current value without writing. The workflow calls this CLI before any `gh variable set`,
 * so a name or value outside the list is refused even if a dispatch bypasses the dropdown.
 */
const TOGGLES = {
  DEPLOY_SHOW_REFRESH_SKIP_ENABLED: ['true', 'false'], // should-deploy-gate.js / vercel-deploy.yml
  FREEZE_CLOCK_LIVE: ['true', 'false'], // automation-freeze.yml
  LAND_PRESS_HOLD: ['enforce', 'off'], // land.yml
  EXPENSE_EMAIL_ENABLED: ['true', 'false'], // finance-ingest.yml owner cost emails (BRO-9749)
  SCRAPER_COST_EMAIL_ENABLED: ['true', 'false'], // scraper-cost-report.yml scheduled email, retired BRO-9749
  AFFILIATE_EMAIL_V2: ['true', 'false'], // ceo-dashboard.yml sends the ticket revenue email; weekly-affiliate-report.yml stands aside (BRO-9749)
  APP_EMAIL_ENABLED: ['true', 'false'], // ceo-dashboard.yml: Monday iPhone app email (BRO-9749)
  CODEX_LANE_REPEAT_ALARM_DISABLED: ['true', 'false'], // codex-lane-health.yml: off switch for the armed alarm classes (BRO-10173)
};
const READ = 'read';

/** -> { ok: true, mode: 'read'|'set' } or { ok: false, error } */
function validateToggle(name, value) {
  if (!Object.prototype.hasOwnProperty.call(TOGGLES, name)) {
    return { ok: false, error: `name '${name}' is not allowlisted (${Object.keys(TOGGLES).join(', ')})` };
  }
  if (value === READ) return { ok: true, mode: 'read' };
  if (!TOGGLES[name].includes(value)) {
    return { ok: false, error: `value '${value}' is not valid for ${name} (valid: ${TOGGLES[name].join(', ')}, ${READ})` };
  }
  return { ok: true, mode: 'set' };
}

function allValues() {
  return [...new Set(Object.values(TOGGLES).flat()), READ];
}

if (require.main === module) {
  const r = validateToggle(process.argv[2], process.argv[3]);
  if (!r.ok) { console.error(`::error::${r.error}`); process.exit(1); }
  console.log(r.mode);
}

module.exports = { TOGGLES, READ, validateToggle, allValues };
