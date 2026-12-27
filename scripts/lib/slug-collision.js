'use strict';
/**
 * BRO-8432: the row in `pool` already holding entry's slug under a different id, or null.
 * Promoters mint slugs without a year, so a later run of a catalogued title collides and
 * validate-data refuses the duplicate slug. Callers give the NEW row its year-scoped id as slug
 * (promote-ob BRO-2026 convention).
 */
function slugCollision(pool, entry) {
  if (!entry || !entry.slug) return null;
  return pool.find(s => s && s.slug === entry.slug && s.id !== entry.id) || null;
}
module.exports = { slugCollision };
