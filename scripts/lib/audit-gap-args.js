'use strict';
// BRO-10159: audit-show-review-gap.js read only `--show=ID`, so `--show ID` was ignored and the run
// audited every open show, spending SERP credits. Anything it does not parse is now refused.
const SWITCHES = ['--fail-on-gap', '--dispatch-gather', '--ingest-missing', '--dry-run', '--verbose', '--checkpoint', '--include-closed', '--help', '-h'];
const VALUED = ['--show', '--window', '--census-window', '--ingest-cap', '--time-budget-min', '--freshness-hours'];

/** PURE. null when every argument is one the audit reads, else the message to print. */
function gapAuditArgError(argv) {
  for (const a of argv) {
    if (SWITCHES.includes(a)) continue;
    // Exactly one "=" with text after it: the audit reads split('=')[1], so "--show==x" would filter nothing.
    const [flag, value, ...extra] = a.split('=');
    if (VALUED.includes(flag)) {
      if (value && !extra.length) continue;
      return `${flag} needs its value joined by one "=", e.g. ${flag}=VALUE`;
    }
    return `unrecognised argument: ${a}`;
  }
  return null;
}

module.exports = { gapAuditArgError, SWITCHES, VALUED };
