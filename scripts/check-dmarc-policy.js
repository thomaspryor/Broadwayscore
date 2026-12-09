#!/usr/bin/env node
'use strict';
/**
 * Live DMARC policy check (BRO-2593). Reads the published record over DNS-over-HTTPS.
 *   node scripts/check-dmarc-policy.js --expect=reject [--domain=broadwayscorecard.com]
 * Exit 0 policy matches, 1 differs, 3 cannot verify (network or no record).
 */
require('./lib/cli-help').exitOnHelp(module);
const { parseDmarc } = require('./lib/dmarc-policy.js');
const arg = (n, d) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || `--${n}=${d}`).split('=').slice(1).join('=');
(async () => {
  const domain = arg('domain', 'broadwayscorecard.com');
  const expect = arg('expect', 'reject');
  let rec = null;
  try {
    const r = await fetch(`https://dns.google/resolve?name=_dmarc.${domain}&type=TXT`, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(`DNS lookup HTTP ${r.status}`);
    const j = await r.json();
    rec = (j.Answer || []).map((a) => parseDmarc(a.data)).find(Boolean) || null;
  } catch (e) { console.error(`cannot verify: ${e.message}`); process.exit(3); }
  if (!rec) { console.error(`no DMARC record found for ${domain}`); process.exit(3); }
  console.log(`_dmarc.${domain}: p=${rec.policy} pct=${rec.pct} rua=${rec.rua ? 'set' : 'none'}`);
  process.exit(rec.policy === String(expect).toLowerCase() ? 0 : 1);
})();
