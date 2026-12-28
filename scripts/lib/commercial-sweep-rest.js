'use strict';

// The weekly workflow commits pending results + progress together, then pushes
// commercial.json separately. Spend rows can land alone even on a failed run.
// Respect the existing rest ONLY if both public files match a completed final
// attempt and the private file still has the exact pre-save counter and date.
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { researchAttemptsExhausted, MAX_RESEARCH_ATTEMPTS } = require('./commercial-gap-targets');
const { isCommercialScope } = require('./commercial-scope');
const instant = v => typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const active = (at, now) => instant(at) && instant(now) && at <= now
  && researchAttemptsExhausted({ researchAttempts: MAX_RESEARCH_ATTEMPTS, lastResearchedAt: at }, now);

// Empty objects and older resume formats are valid. A corrupt file or an
// array would lose completion entries when serialized after a paid call.
function parseSweepProgress(text) {
  let p;
  try { p = JSON.parse(text); } catch { /* never echo file contents to a public log */ }
  const record = v => v && typeof v === 'object' && !Array.isArray(v);
  if (!record(p)
      || ('completed' in p && (!Array.isArray(p.completed) || !p.completed.every(v => typeof v === 'string' && v)))
      || ('completedAt' in p && !record(p.completedAt))
      || ('backlogRests' in p && !Array.isArray(p.backlogRests))) {
    throw new Error('Research progress is damaged. Restore the last valid checkpoint before retrying.');
  }
  return p;
}

// Both workflows serialize writers in the same concurrency group. Save via
// a private sibling on the same filesystem so interruption never truncates
// the previous file and a failed write only cleans up its own files. Each
// replace is atomic on its own. Cross-file recovery still needs a match.
function writeSweepJson(file, data) {
  const dir = fs.mkdtempSync(path.join(path.dirname(file), '.sweep-'));
  try {
    const temp = path.join(dir, 'checkpoint');
    fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// This is a match key, not authorization. No research terms, figures or private
// records are copied into progress. A changed production or window misses.
function key(show, entry, charge, at) {
  if (!show?.id || !show.slug || !show.status || !isCommercialScope(show) || !show.openingDate
    || entry?.designation !== 'TBD' || entry.researchAttempts !== MAX_RESEARCH_ATTEMPTS - 1
    || !active(entry.lastResearchedAt, at) || !instant(charge?.timestamp)
    || charge.timestamp <= entry.lastResearchedAt || charge.timestamp > at
    || charge.slug !== show.slug || !charge.model || charge.role || charge.error
    || charge.status !== 'completed' || !Number.isFinite(charge.cost) || charge.cost <= 0) return null;
  return createHash('sha256').update(JSON.stringify(['backlog-v1', show.id, show.slug, show.status,
    show.openingDate, show.closingDate || null, entry.researchAttempts, entry.lastResearchedAt,
    charge.model, charge.timestamp, at])).digest('hex');
}

// Only called after pending and the attempt counter both saved locally.
function completedRest(show, before, saved, pending, charge, completedAt) {
  const at = saved?.lastResearchedAt;
  if (!show || !before || !saved || !pending || !charge || !instant(at)
    || saved.researchAttempts !== MAX_RESEARCH_ATTEMPTS || saved.researchTrigger !== 'backlog'
    || !instant(completedAt) || completedAt < at || pending?.slug !== show?.slug
    || pending?.model !== charge?.model || pending?.researchTrigger !== 'backlog'
    || pending.openingDate !== show.openingDate || pending.status !== show.status || pending.noData
    || !instant(pending.researchedAt) || pending.researchedAt < charge.timestamp || pending.researchedAt > at) return null;
  const match = key(show, before, charge, at);
  return match && { slug: show.slug, at, match };
}

// Separate from the 48-hour resume list. Never carry arbitrary fields forward.
function liveRests(progress, now) {
  if (!Array.isArray(progress?.backlogRests)) return [];
  return progress.backlogRests.filter(r => active(r?.at, now) && typeof r.slug === 'string'
    && /^[a-z0-9-]+$/.test(r.slug) && typeof r.match === 'string' && /^[a-f0-9]{64}$/.test(r.match))
    .map(({ slug, at, match }) => ({ slug, at, match }));
}

function resting(show, entry, rests, costs, now) {
  if (!show || !entry || !Array.isArray(rests) || !Array.isArray(costs)) return false;
  const matches = rests.filter(r => r?.slug === show.slug && active(r?.at, now));
  if (matches.length !== 1) return false;
  const [receipt] = matches;
  const attempts = costs.filter(c => c?.slug === show.slug && !c.role && c.status === 'completed'
    && (!instant(c.timestamp) || c.timestamp > entry?.lastResearchedAt));
  if (attempts.length !== 1 || attempts[0].backlogSavedAt !== receipt.at) return false;
  return key(show, entry, attempts[0], receipt.at) === receipt.match;
}

module.exports = { completedRest, liveRests, resting, parseSweepProgress, writeSweepJson };
