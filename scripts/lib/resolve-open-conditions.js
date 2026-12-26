'use strict';
/**
 * BRO-8338: resolve every open alert-ledger condition whose key starts with a prefix.
 * regional-promotion:validate-failed:<ids> is keyed by the promoted ids, so a later clean run
 * can never name the key it should clear; the failure branch raised it and nothing resolved it,
 * leaving check-alert-condition-absent at "cannot tell" for ever. Pure over a ledger object.
 */
function openKeysWithPrefix(ledger, prefix) {
  const conditions = (ledger && ledger.conditions) || {};
  return Object.keys(conditions).filter((k) => k.startsWith(prefix) && conditions[k] && conditions[k].status === 'open');
}

function resolveOpenWithPrefix(router, prefix, reason) {
  const keys = openKeysWithPrefix(router.loadLedger(), prefix);
  const resolved = [];
  for (const k of keys) if (router.resolveCondition(k, { reason })) resolved.push(k);
  return resolved;
}

module.exports = { openKeysWithPrefix, resolveOpenWithPrefix };

if (require.main === module) {
  const prefix = process.argv[2];
  const reason = process.argv[3] || 'condition cleared';
  if (!prefix) { console.error('usage: resolve-open-conditions.js <key-prefix> [reason]'); process.exit(2); }
  // Sound only because the caller runs it after validate-data passed over the WHOLE corpus: every
  // earlier "promotion failed validate" condition is then over, whichever ids it named.
  const router = require('./owner-alert-router');
  const wanted = openKeysWithPrefix(router.loadLedger(), prefix);
  const done = resolveOpenWithPrefix(router, prefix, reason);
  console.log(`resolved ${done.length} of ${wanted.length} open condition(s) under ${prefix}`);
  for (const k of done) console.log(`  ${k.slice(0, 120)}`);
  if (done.length < wanted.length) { console.error('could not persist every resolve'); process.exit(1); }
}
