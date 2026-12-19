'use strict';

const { wouldCauseAliasCollision } = require('./outlet-alias-collision');

/**
 * outlet-registry-add: register ONE new, domainless outlet in
 * data/outlet-registry.json for execute-approved-fix.js (BRO-9223).
 *
 *   { type: 'outlet-registry-add', outletId, displayName, tier: 3|4, starScale?, aliases?, reason }
 *
 * Why it exists: ingest-manual-review.js refuses a review with no text from an
 * unregistered outlet ("unregistered-outlet-empty-stub"), and no pending-fix
 * action could register one. The first case was an owner-approved one-off: a
 * four-star review that only exists as an Instagram carousel, which our
 * pipeline cannot fetch, archive or verify.
 *
 * Deliberately narrow:
 *   - no `domain` is ever written, so no URL host (instagram.com, a link-tree)
 *     can start resolving to this outlet;
 *   - tier 3 or 4 only (never T1/T2 weight);
 *   - refuses an id or alias another outlet already owns;
 *   - already registered with the same displayName is an ok no-op.
 *
 * Pure: mutates the parsed registry, returns {ok, changed, msg} or {ok:false, reason}.
 */

const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const STAR_SCALES = [4, 5, 10];

const normAlias = (s) => String(s).trim().toLowerCase().replace(/\s+/g, ' ');

function applyOutletRegistryAdd(registry, action, { nowMs = Date.now() } = {}) {
  const { outletId, displayName, tier, reason } = action || {};
  const tag = `outlet-registry-add ${outletId}`;
  if (!outletId || !ID_RE.test(outletId)) return { ok: false, reason: 'outlet-registry-add: outletId missing or malformed' };
  if (!displayName || typeof displayName !== 'string' || displayName.trim().length < 2) return { ok: false, reason: `${tag}: displayName required` };
  if (tier !== 3 && tier !== 4) return { ok: false, reason: `${tag}: tier must be 3 or 4` };
  if (!reason || String(reason).trim().length < 10) return { ok: false, reason: `${tag}: reason (>=10 chars) required` };
  if (action.domain !== undefined) return { ok: false, reason: `${tag}: a domain is never written by this action` };
  const starScale = action.starScale === undefined ? 5 : action.starScale;
  if (!STAR_SCALES.includes(starScale)) return { ok: false, reason: `${tag}: starScale must be one of ${STAR_SCALES.join(', ')}` };
  if (action.aliases !== undefined && !(Array.isArray(action.aliases) && action.aliases.every((a) => typeof a === 'string' && a.trim()))) {
    return { ok: false, reason: `${tag}: aliases must be an array of non-empty strings` };
  }

  const outlets = registry && registry.outlets;
  const index = registry && registry._aliasIndex;
  if (!outlets || !index || typeof index !== 'object') return { ok: false, reason: `${tag}: registry has no outlets or _aliasIndex` };

  if (Object.prototype.hasOwnProperty.call(outlets, outletId)) {
    const cur = outlets[outletId];
    if (cur.displayName === displayName.trim() && cur.tier === tier && (cur.starScale || 5) === starScale && !cur.domain) {
      return { ok: true, changed: false, noop: true, msg: `${outletId}: already registered` };
    }
    return { ok: false, reason: `${tag}: already registered as "${cur.displayName}" (tier ${cur.tier}, scale ${cur.starScale || 5}${cur.domain ? ', has a domain' : ''}); it differs from this plan` };
  }

  const aliases = [...new Set([displayName, ...(action.aliases || [])].map(normAlias))];
  for (const a of aliases) {
    const owner = index[a];
    if (owner && owner !== outletId) return { ok: false, reason: `${tag}: alias "${a}" already belongs to ${owner}` };
    const clash = Object.entries(outlets).find(([id, o]) => id !== outletId && (o.aliases || []).some((x) => normAlias(x) === a));
    if (clash) return { ok: false, reason: `${tag}: alias "${a}" already belongs to ${clash[0]}` };
  }

  const entry = { displayName: displayName.trim(), tier, aliases, accessModel: 'free', starScale };
  // The wider surface buildRegistryAliasMap resolves through: "the " stripped, slug and concatenated forms, typos.
  if (wouldCauseAliasCollision(outlets, index, outletId, entry)) {
    return { ok: false, reason: `${tag}: "${outletId}" collides with an existing outlet's name or alias (see scripts/lib/outlet-alias-collision.js)` };
  }
  outlets[outletId] = entry;
  for (const a of aliases) index[a] = outletId;
  const at = new Date(nowMs).toISOString();
  registry._meta = { ...(registry._meta || {}), lastUpdated: at, lastChange: `BRO-9223: added ${outletId} (${String(reason).trim().slice(0, 120)})` };
  return { ok: true, changed: true, msg: `${outletId}: registered as tier ${tier}, no domain` };
}

module.exports = { applyOutletRegistryAdd };
