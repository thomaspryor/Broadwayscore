// BRO-8812: minutes a vercel-deploy run spent in its `deploy` job, from the Actions jobs API.
// Run createdAt->updatedAt includes concurrency-queue wait (a 62 min run had a 13 min deploy job),
// so check-cron-health measures the job itself. Returns null when the job cannot be measured
// (missing, not successful, bad timestamps); callers skip such runs, never fall back to wall time.
'use strict';

function deployJobMinutes(jobs) {
  if (!Array.isArray(jobs)) return null;
  const job = jobs.find((j) => j && j.name === 'deploy' && j.conclusion === 'success');
  if (!job || !job.started_at || !job.completed_at) return null;
  const ms = Date.parse(job.completed_at) - Date.parse(job.started_at);
  if (!Number.isFinite(ms) || ms < 0) return null;
  return Math.floor(ms / 60000);
}

module.exports = { deployJobMinutes };

if (require.main === module) {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => (buf += d));
  process.stdin.on('end', () => {
    let jobs = null;
    try { jobs = JSON.parse(buf); } catch { /* unparseable: skip */ }
    const m = deployJobMinutes(jobs);
    if (m === null) process.exit(3); // 3 = not measurable (skipped job); other non-zero = real error
    console.log(m);
  });
}
