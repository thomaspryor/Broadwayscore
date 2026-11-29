// BRO-8497: reads live Linear for out-of-time Codex hand-backs posted after the carry fix landed
// and says whether they carried the patch. Pure classifier + a fetcher.
const CARRY_MARKER = '<!-- codex-runner-swf-carry -->';
const LANDED_AT = '2026-11-29T19:09:12Z'; // ba3c5a389

function classify(comments, sinceIso = LANDED_AT) {
  const hits = (comments || []).filter((c) => c && c.createdAt >= sinceIso && /^(?:<!--[^\n]*-->\n)?## Codex runner: out of time/.test(c.body || ''));
  const carried = hits.filter((c) => String(c.body).startsWith(CARRY_MARKER) && /^kind: unjudged/m.test(c.body) && /Carried change \(gzip, base64\):/.test(c.body));
  const plain = hits.filter((c) => !carried.includes(c));
  return { total: hits.length, carried: carried.length, plain: plain.length, carriedIssues: [...new Set(carried.map((c) => c.issue))], plainIssues: [...new Set(plain.map((c) => c.issue))] };
}
function verdict(r) {
  if (r.total === 0) return { pass: false, why: 'no evidence yet: no out-of-time hand-backs since the fix landed' };
  if (r.carried === 0) return { pass: false, why: `${r.plain} post-landing hand-back(s), none carried a patch (check each: no change, 2-run cap or oversize are legitimate plain notes)` };
  return { pass: true, why: `${r.carried} of ${r.total} post-landing hand-back(s) carried the patch` };
}
async function fetchHandBacks(sinceIso = LANDED_AT, key = process.env.LINEAR_API_KEY) {
  if (!key) throw new Error('LINEAR_API_KEY not set');
  const out = []; let after = null;
  for (let i = 0; i < 20; i++) {
    const res = await fetch('https://api.linear.app/graphql', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: key }, signal: AbortSignal.timeout(30000), body: JSON.stringify({
      query: 'query($after:String,$since:DateTimeOrDuration){comments(first:100,after:$after,filter:{createdAt:{gte:$since},body:{contains:"Codex runner: out of time"}}){nodes{createdAt body issue{identifier}}pageInfo{hasNextPage endCursor}}}', variables: { after, since: sinceIso } }) });
    const j = await res.json();
    if (j.errors) throw new Error(JSON.stringify(j.errors).slice(0, 300));
    out.push(...j.data.comments.nodes.map((n) => ({ createdAt: n.createdAt, body: n.body, issue: n.issue.identifier })));
    const p = j.data.comments.pageInfo; if (!p.hasNextPage) break; after = p.endCursor;
  }
  return out;
}
module.exports = { classify, verdict, fetchHandBacks, LANDED_AT, CARRY_MARKER };
