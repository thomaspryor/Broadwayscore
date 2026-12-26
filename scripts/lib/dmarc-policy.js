'use strict';
// BRO-2593: pure parser for a DMARC TXT record, so the policy check is testable offline.
function parseDmarc(txt) {
  // DoH joins long TXT strings as "a" "b": drop the inner quotes before parsing.
  const rec = String(txt || '').replace(/"\s+"/g, '').replace(/^"|"$/g, '').trim();
  if (!/^v=DMARC1\b/i.test(rec)) return null;
  const tags = {};
  for (const part of rec.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) tags[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
  }
  return { policy: (tags.p || '').toLowerCase(), pct: tags.pct ? Number(tags.pct) : 100, rua: tags.rua || '', tags };
}
module.exports = { parseDmarc };
