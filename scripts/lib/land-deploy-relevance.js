#!/usr/bin/env node
'use strict';

/**
 * land-deploy-relevance.js (BRO-8913): should land.yml dispatch a production
 * deploy for what it just landed?
 *
 * land.yml used to dispatch vercel-deploy.yml (source=land) after every
 * landing. 2,389 of the 3,128 Deploy to Vercel runs in a 7-day window ended
 * skipped or cancelled at the gate, because the content gate (should-deploy-gate.js)
 * judges a source=land dispatch like a scheduled tick: it only builds when a
 * SITE_PATHS file or core data differs from what is live. A landing whose
 * files are all outside SITE_PATHS (docs, workflows, tests, .claude, memory)
 * can never pass that gate on its own, so the dispatch is a no-op run.
 *
 * This reuses SITE_PATHS / SITE_DATA_FILES from should-deploy-gate.js, so the two
 * lists cannot drift. It answers only "were all landed files outside the site
 * paths?". Everything uncertain proceeds (dispatch): unknown file list, a missing
 * result file, an empty diff. Urgent deploys never come
 * through here: /go-live-now, the opening-night lane and press-night paths dispatch
 * vercel-deploy.yml with their own source (urgent, opening-night, lane-press-night),
 * not from this land.yml step.
 *
 * Kill switch: repo variable LAND_DEPLOY_PATH_FILTER_DISABLED=true (env
 * LAND_DEPLOY_PATH_FILTER_DISABLED) always dispatches, the old behaviour.
 *
 * CLI (land.yml): reads the files list from /tmp/land-result.json, appends `dispatch=true|false` and `reason=...` to $GITHUB_OUTPUT.
 */

const fs = require('fs');
const { SITE_PATHS } = require('./should-deploy-gate.js');

function isSitePath(file) {
  const f = String(file);
  return SITE_PATHS.some((p) => (p.endsWith('/') ? f.startsWith(p) : f === p));
}

/**
 * @param {{files: (string[]|null|undefined), disabled?: boolean}} o
 * @returns {{dispatch: boolean, reason: string}}
 */
function decideLandDeploy({ files, disabled = false } = {}) {
  if (disabled) return { dispatch: true, reason: 'path filter disabled (LAND_DEPLOY_PATH_FILTER_DISABLED=true)' };
  if (!Array.isArray(files)) return { dispatch: true, reason: 'landed file list unknown' };
  const list = files.map(String).filter(Boolean);
  if (list.length === 0) return { dispatch: true, reason: 'no landed files seen' };
  const hit = list.find(isSitePath);
  if (hit) return { dispatch: true, reason: `site path changed: ${hit} (${list.length} file(s))` };
  return { dispatch: false, reason: `${list.length} landed file(s), none under a site path` };
}

/**
 * Files the landing changed, from land.js's result file: `files` is the diff of
 * the tree it actually pushed, train riders included (land-branch.js). The Land
 * job's own checkout is not the landed commit, so no git diff is run here.
 * Unknown (null, fail open) when nothing was pushed by this run.
 */
function landedFiles(result) {
  if (!result || result.landed !== true || result.pushed !== true) return null;
  return Array.isArray(result.files) ? result.files : null;
}

function main() {
  let result = null;
  try { result = JSON.parse(fs.readFileSync(process.env.LAND_RESULT_FILE || '/tmp/land-result.json', 'utf8')); } catch { /* fail open */ }
  const d = decideLandDeploy({ files: landedFiles(result), disabled: process.env.LAND_DEPLOY_PATH_FILTER_DISABLED === 'true' });
  console.log(`[land-deploy-relevance] dispatch=${d.dispatch} (${d.reason})`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `dispatch=${d.dispatch}\nreason=${d.reason.replace(/\r?\n/g, ' ')}\n`);
}

if (require.main === module) main();
module.exports = { decideLandDeploy, isSitePath, landedFiles };
