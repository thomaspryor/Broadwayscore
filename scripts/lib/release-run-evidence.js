// BRO-10151: evidence for a release-only card. Shipping an app release has no
// commit of its own, so the Done gate had nothing to accept. A card qualifies
// only when it SAYS it is release-only, and only a run that really shipped the
// named commit counts. Every error refuses.
'use strict';

const { execFileSync } = require('node:child_process');

const APP_REPO = 'thomaspryor/BroadwayScorecard-app';
const RELEASE_WORKFLOW = '.github/workflows/eas-build.yml';
// The cloud-fallback ship job is left out on purpose: it only runs after the
// Mac job failed, so its run is red and red is refused.
const SHIP_JOB = 'Ship to TestFlight (build or OTA)';
// What scripts/ship.js in the app repo prints only when something went out. A
// Mac build test (--no-upload) and a duplicate-guard no-op print neither.
const SHIPPED_LINE_RE = /^(?:\S+Z\s+)?(?:served manifest verified:|\$ eas submit --platform ios)/m;
// Anchored both ends: "Release app abc1234 crashes on launch" is a bug card.
const TITLE_RE = /^(?:Ship|Release) (?:the )?(?:iOS )?app (?:main )?([0-9a-f]{7,40})(?: to TestFlight| once the full simulator suite passes(?: \([^)]*\))?)?$/i;
const DECLARED_RE = /^\s*RELEASE-ONLY:\s*([0-9a-f]{7,40})\s*$/im;
const EVIDENCE_RE = /^\s*RELEASE-EVIDENCE:\s*https:\/\/github\.com\/thomaspryor\/BroadwayScorecard-app\/actions\/runs\/(\d+)\/?\s*$/im;

/** The commit a release-only card asks to ship, or null for every other card. */
function releaseOnlySha({ title = '', description = '' } = {}) {
  const m = DECLARED_RE.exec(description || '') || TITLE_RE.exec(String(title || '').trim());
  return m ? m[1].toLowerCase() : null;
}

/** Run id cited by THIS close comment, or null. */
function releaseRunId(commentText = '') {
  const m = EVIDENCE_RE.exec(commentText || '');
  return m ? m[1] : null;
}

function ghApi(path) {
  const opts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, maxBuffer: 64 * 1024 * 1024 };
  try {
    return execFileSync('gh', ['api', path], opts);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    // Cloud containers can lack gh (BRO-4206). curl follows the job-log redirect.
    // secret-optional: GH_TOKEN only the no-gh fallback reads it; without one the app repo read fails and the close is refused
    // secret-optional: GITHUB_TOKEN same fallback
    const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
    // The token goes in on stdin, never on argv: execFileSync errors echo argv.
    return execFileSync('curl', ['-fsSL', '-K', '-', `https://api.github.com/${path}`], {
      ...opts, stdio: ['pipe', 'pipe', 'pipe'], input: token ? `header = "Authorization: Bearer ${token}"\n` : '',
    });
  }
}

/** @returns {{allowed:boolean, reason:string}} */
function verifyReleaseRun({ sha, runId }, { api = ghApi } = {}) {
  const no = (reason) => ({ allowed: false, reason });
  try {
    const base = `repos/${APP_REPO}`;
    const run = JSON.parse(api(`${base}/actions/runs/${runId}`));
    if (run.path !== RELEASE_WORKFLOW) return no(`run ${runId} is not the app release workflow (${RELEASE_WORKFLOW})`);
    if (run.conclusion !== 'success') return no(`run ${runId} concluded ${run.conclusion || 'nothing yet'}, not success`);
    if (run.head_branch !== 'main' || !['schedule', 'workflow_dispatch'].includes(run.event)) {
      return no(`run ${runId} is not a release from main`);
    }
    const { jobs = [] } = JSON.parse(api(`${base}/actions/runs/${runId}/jobs?per_page=100`));
    const ship = jobs.find((j) => j.name === SHIP_JOB && j.conclusion === 'success');
    if (!ship) return no(`run ${runId} has no successful "${SHIP_JOB}" job, so it shipped nothing`);
    if (!SHIPPED_LINE_RE.test(api(`${base}/actions/jobs/${ship.id}/logs`))) {
      return no(`run ${runId}'s ship job log shows no verified update and no store submission (a build test, or an unverified update)`);
    }
    const { status } = JSON.parse(api(`${base}/compare/${sha}...${run.head_sha}?per_page=1`));
    if (status !== 'ahead' && status !== 'identical') return no(`run ${runId} did not ship commit ${sha} (compare: ${status})`);
    return { allowed: true, reason: `release run ${runId} succeeded and shipped ${sha}` };
  } catch (err) {
    return no(`release run ${runId} could not be read with gh: ${String(err.message).split('\n')[0]}`);
  }
}

module.exports = { releaseOnlySha, releaseRunId, verifyReleaseRun };
