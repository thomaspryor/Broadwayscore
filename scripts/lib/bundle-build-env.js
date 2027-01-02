'use strict';

const { BUILD_ENV } = require('./autonomous-checks');

// The performance workflow builds without Vercel's environment. /blog and
// /studio import Sanity config even when feature flags are off. Reuse the
// public config other CI builds use, without changing which features we size.
function bundleBuildEnv(env = process.env) {
  const out = { ...env };
  for (const key of ['NEXT_PUBLIC_SANITY_PROJECT_ID', 'NEXT_PUBLIC_SANITY_DATASET', 'NEXT_PUBLIC_SANITY_API_VERSION']) {
    if (!out[key]) out[key] = BUILD_ENV[key];
  }
  return out;
}

// The build reached 10 minutes on a slow runner (Jan 2 2027) and was killed there, which read as a size breach (BRO-10574).
const BUNDLE_BUILD_TIMEOUT_MS = 15 * 60_000;

/** What to print when the build gave no sizes. execSync sets code ETIMEDOUT when its own limit killed the build. Pure. */
function buildFailureMessage(err, timeoutMs = BUNDLE_BUILD_TIMEOUT_MS) {
  return err && err.code === 'ETIMEDOUT'
    ? `Build stopped at its ${Math.round(timeoutMs / 60_000)}-minute limit, so no page size was measured. This is a slow build, not a size breach.`
    : 'Build failed without producing size output.';
}

module.exports = { BUNDLE_BUILD_TIMEOUT_MS, buildFailureMessage, bundleBuildEnv };
