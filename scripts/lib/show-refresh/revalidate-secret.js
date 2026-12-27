'use strict';
/**
 * The secret that authorizes /api/show-refresh/revalidate (BRO-8056).
 *
 * The repo is at GitHub's 100-secret cap (a new repo secret is refused with
 * HTTP 400), so the value is not stored: it is derived from
 * SUPABASE_SERVICE_ROLE_KEY. Whoever holds that key can already rewrite the
 * show-refresh store itself, so the derived value grants nothing new. An
 * explicit SHOW_REFRESH_REVALIDATE_SECRET still wins (local runs, a future
 * dedicated secret). Rotating the service-role key changes the value: dispatch
 * sync-vercel-env.yml with names=SHOW_REFRESH_REVALIDATE_SECRET, then redeploy.
 */
const crypto = require('node:crypto');

const LABEL = 'show-refresh-revalidate-v1';

/** @param {NodeJS.ProcessEnv} env @returns {string} '' when neither source is set */
function revalidateSecret(env = process.env) {
  const explicit = env.SHOW_REFRESH_REVALIDATE_SECRET || '';
  if (explicit) return explicit;
  const base = env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!base) return '';
  return crypto.createHmac('sha256', base).update(LABEL).digest('hex');
}

module.exports = { revalidateSecret, LABEL };

// CLI: prints the value for the sync workflow (which masks it first).
if (require.main === module) {
  const v = revalidateSecret();
  if (!v) { console.error('revalidate-secret: SUPABASE_SERVICE_ROLE_KEY unset'); process.exit(1); }
  process.stdout.write(v);
}
