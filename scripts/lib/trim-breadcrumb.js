'use strict';
// A later trim must not make an old Theatre Record lift appear new or erase it.
function preserveTrimBreadcrumb(prior, trim) {
  if (!prior || !/BRO-6154/.test(String(prior.reason || ''))) return trim;
  return { ...trim, reason: `${prior.reason}; ${trim.reason}`, at: prior.at };
}
module.exports = { preserveTrimBreadcrumb };
