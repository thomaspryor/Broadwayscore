#!/usr/bin/env node
// BRO-9010: print the locked VERIFY commands of the given cards as a JSON array (used by the land preflight).
// Usage: node scripts/lib/locked-verify-lookup.js BRO-1 BRO-2. Read-only; prints [] on any problem.
const { parseLocks } = require('./locked-verify.js');

async function main(ids) {
  const { listIssueComments } = require('./linear-client.js');
  const byId = await listIssueComments(ids, undefined, { maxPerIssue: 200, includeArchived: true });
  const out = [];
  for (const [, nodes] of byId) {
    const bodies = [...nodes].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))).map((n) => n.body);
    const locks = parseLocks(bodies);
    if (locks.length) out.push(locks[0]);
  }
  return out;
}

if (require.main === module) {
  main(process.argv.slice(2).filter((a) => /^BRO-\d+$/.test(a)))
    .then((o) => process.stdout.write(JSON.stringify(o)))
    .catch(() => process.stdout.write('[]'));
}
module.exports = { main };
