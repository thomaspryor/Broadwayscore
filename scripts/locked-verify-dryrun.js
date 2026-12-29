#!/usr/bin/env node
// BRO-9010 EFFECT: over cards completed in the last N days (default 30), how many ended with a different
// VERIFY than the description's own, with no VERIFY-CHANGE reason? Read-only.
// Upper bound on what the lock would refuse (legit corrections count) and a lower bound on drift (a
// description edit leaves no history in the API). Usage: node scripts/locked-verify-dryrun.js [days]
const lc = require('./lib/linear-client.js');
const { evaluateVerifiability } = require('./lib/verify-gate.js');
const { norm, findVerifyChange, sameCheck } = require('./lib/locked-verify.js');

const Q = `query($teamKey:String!,$after:String,$since:DateTimeOrDuration!){ issues(first:50, after:$after, filter:{team:{key:{eq:$teamKey}}, completedAt:{gte:$since}}){ pageInfo{hasNextPage endCursor} nodes{ identifier title description comments(first:250){ nodes{ body createdAt } } } } }`;

async function main(days) {
  const since = new Date(Date.now() - days * 864e5).toISOString();
  const rows = [];
  let after = null;
  for (;;) {
    const d = await lc.graphql(Q, { teamKey: lc.TEAM_KEY || 'BRO', after, since });
    rows.push(...d.issues.nodes);
    if (!d.issues.pageInfo.hasNextPage) break;
    after = d.issues.pageInfo.endCursor;
  }
  let withVerify = 0;
  const drifted = [];
  for (const r of rows) {
    const bodies = [...r.comments.nodes].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))).map((n) => n.body);
    const first = evaluateVerifiability(r.description || '', []);
    if (!first.cmd) continue;
    withVerify++;
    const last = evaluateVerifiability(r.description || '', bodies);
    const now = last.cmd ? norm(last.cmd) : null;
    if (!sameCheck(norm(first.cmd), now) && !findVerifyChange([r.description || '', ...bodies])) drifted.push({ id: r.identifier, from: norm(first.cmd).slice(0, 70), to: now ? now.slice(0, 70) : (last.kind || 'none') });
  }
  return { days, completed: rows.length, withDescriptionVerify: withVerify, verifyDriftedNoReason: drifted.length, sample: drifted.slice(0, 8) };
}

if (require.main === module) {
  main(Number(process.argv[2]) || 30).then((o) => console.log(JSON.stringify(o, null, 2))).catch((e) => { console.error(e.message); process.exit(1); });
}
module.exports = { main };
