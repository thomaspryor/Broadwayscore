'use strict';

const { isDeepStrictEqual } = require('util');

// Keyed-object merge for data/audit/alert-ledger.json (BRO-2413).
//
// Why this exists: this ledger has 12 independent writers (routeAlert()
// callers across the whole alert-router fanout — see core-data-merge-
// registry.js's "NOT added, deliberately" comment and scripts/lib/push-
// content-survival.js's CONTENT_SURVIVAL_EXEMPT_LEDGERS entry), so it was
// deliberately excluded from apiFallbackSafe (that flag means "no merge
// needed" — false here) and from push-via-git-api.sh's fast Git Data API
// path entirely (whole-file "ours wins outright" would silently discard
// every OTHER writer's condition that landed since our checkout). That left
// it on the slow local fetch+rebase+push loop, which is what was losing
// races and exhausting retries (task evidence: data-health-check.yml runs
// 32943226287, 33869398248). This merge function is what makes it SAFE to
// route through the fast path instead: real reconciliation, not a bypass.
//
// Loss here is already explicitly accepted at a coarser grain than this
// merge even attempts to fix — owner-alert-router.js's own module header
// (and push-content-survival.js's exemption) documents that a losing
// writer's ENTIRE commit getting overwritten by the old last-writer-wins
// flow is "a duplicate card/email, not a crash or lost alert — acceptable
// for a single-owner project". This merge is a strict improvement on that
// baseline (it unions conditions instead of dropping a whole side), not a
// new correctness bar the file didn't already clear.
//
// Merge rules:
//   * shape: { conditions: { conditionKey: {status, disposition, title,
//     firstSeen, lastSeen, lastNotifiedAt, notifyCount, cardId, ...} } }
//   * Union of conditionKeys is kept: a key present on only one side survives
//     — EXCEPT (BRO-2413 round-2, Codex adversarial ship-check P0 finding):
//     `deleteCondition()` (owner-alert-router.js) HARD-DELETES a key (used
//     for synthetic/test conditions, e.g. the E2E canary) — a naive 2-way
//     union would silently resurrect it from remote's stale copy, exactly
//     the "our intentional clear gets undone" bug class BASE snapshots
//     exist to prevent elsewhere in this codebase (reconcile-shows-fields.js's
//     `baseAvailable && !baseMap.has(id)` check is the same pattern). When a
//     `base` snapshot is supplied and a remote-only key was ALSO present in
//     base, it is treated as an intentional local delete and NOT restored.
//     `base` is optional (two-way callers keep prior behavior — every
//     remote-only key is restored) since not every call site can supply a
//     merge-base snapshot; three-way callers (push-via-git-api.sh) always can.
//   * On key collision (BRO-8555 rewrite, three steps):
//     1. With a `base` holding the key: if OUR record deep-equals base (key
//        order ignored) we never touched it, so take remote's whatever its
//        clocks say; if REMOTE's deep-equals base, keep ours. This carries
//        changes that advance no clock at all (releaseSweptTracker,
//        patchCondition) whenever only one side made them.
//     2. Otherwise the later lastSeen wins; on an exact lastSeen tie the
//        later resolvedAt wins. resolveCondition() flips status and stamps
//        resolvedAt WITHOUT advancing lastSeen, so comparing lastSeen alone
//        let a stale writer's untouched "open" copy tie with remote's fresh
//        resolve and win (2026-12-08, commit 9f246946d12 re-opened
//        corpus-drift:sibling-title-misroute 15 minutes after it resolved).
//        lastSeen stays primary so a resolve made from a snapshot that never
//        saw a newer fire (resolveQuietConditions on a stale checkout) cannot
//        hide that fire; routeAlert() rewrites a reopen with lastSeen=now.
//     3. Exact tie or both unparsable keeps ours (mergeReviewsJson's
//        snapshotIsNewer convention).
//   * KNOWN LIMITATION: when BOTH sides changed the same record, step 2
//     picks the whole record, so an un-clocked change on the losing side is
//     lost. Narrower than the old lastSeen-only pick; a per-field overlay
//     would close it.

function tsOrNull(v) {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

// Is `a` strictly fresher than `b`? lastSeen first, resolvedAt breaks a
// lastSeen tie; an unparsable clock loses to a parsable one (BRO-8555).
function cmpTs(x, y) {
  if (x === y) return 0;
  if (x === null) return -1;
  if (y === null) return 1;
  return x > y ? 1 : -1;
}
function isFresher(a, b) {
  const seen = cmpTs(tsOrNull(a && a.lastSeen), tsOrNull(b && b.lastSeen));
  if (seen !== 0) return seen > 0;
  return cmpTs(tsOrNull(a && a.resolvedAt), tsOrNull(b && b.resolvedAt)) > 0;
}

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function mergeAlertLedger(local, remote, base) {
  const localConditions = (local && typeof local.conditions === 'object' && local.conditions) || {};
  const remoteConditions = (remote && typeof remote.conditions === 'object' && remote.conditions) || {};
  const baseConditions = (base && typeof base.conditions === 'object' && base.conditions) || null;

  const merged = { ...localConditions };
  let remoteOnly = 0;
  let deletesHonored = 0;
  let conflictsResolvedToRemote = 0;
  let untouchedTakenFromRemote = 0;

  for (const key of Object.keys(remoteConditions)) {
    if (!(key in merged)) {
      if (baseConditions && key in baseConditions) {
        // Present in base, present on remote, absent locally: WE deleted it
        // (deleteCondition()) — do not let remote's stale copy resurrect it.
        deletesHonored++;
        continue;
      }
      merged[key] = remoteConditions[key];
      remoteOnly++;
      continue;
    }
    if (baseConditions && key in baseConditions) {
      if (isRecord(remoteConditions[key]) && isDeepStrictEqual(merged[key], baseConditions[key])) {
        if (!isDeepStrictEqual(merged[key], remoteConditions[key])) untouchedTakenFromRemote++;
        merged[key] = remoteConditions[key];
        continue;
      }
      if (isDeepStrictEqual(remoteConditions[key], baseConditions[key])) continue;
    }
    if (isRecord(remoteConditions[key]) && isFresher(remoteConditions[key], merged[key])) {
      merged[key] = remoteConditions[key];
      conflictsResolvedToRemote++;
    }
  }

  return {
    merged: { ...local, conditions: merged },
    stats: {
      localKeys: Object.keys(localConditions).length,
      remoteKeys: Object.keys(remoteConditions).length,
      mergedKeys: Object.keys(merged).length,
      remoteOnly,
      deletesHonored,
      conflictsResolvedToRemote,
      untouchedTakenFromRemote,
    },
  };
}

module.exports = { mergeAlertLedger };
