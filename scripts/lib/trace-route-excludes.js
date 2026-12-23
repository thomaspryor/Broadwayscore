'use strict';
/**
 * BRO-8155: which routes read data/reviews.json with their own fs call, and the
 * maxDuration that keeps them in a Vercel function of their own.
 *
 * BRO-9804: this file used to drop reviews.json from every other route's trace,
 * because webpack had inlined it into their JavaScript. It no longer does
 * (scripts/lib/runtime-json/index.js reads it from disk), so every route that
 * uses the data must keep the file and nothing is dropped here any more.
 */

const fs = require('fs');
const path = require('path');

/**
 * Vercel packs routes with equal function options (maxDuration, memory, regions)
 * into one function up to the size limit. The reader routes declare this
 * maxDuration, which no other route uses, so their group is theirs alone.
 */
const READER_MAX_DURATION = 60;

/** Routes (as Next names them) whose compiled code reads data/reviews.json with fs. */
const REVIEWS_JSON_FS_READERS = [
  '/api/health/drift',
  '/api/admin/ingest-review',
  '/api/admin/ingest-review/detect',
  '/api/admin/lock-score',
];

const ROUTE_FILE = /^(page|route)\.(tsx|ts|jsx|js)$/;
const METADATA_FILE = /^(sitemap|robots|manifest|opengraph-image|twitter-image|icon|apple-icon)\.(tsx|ts|js)$/;

/** Every app-router route under appDir, named the way Next names an entry. */
function listAppRoutes(appDir) {
  const routes = new Set();
  // next.config.js is also loaded from scratch trees with no src/app (tests that
  // stage a minimal checkout, BRO-5042's push-core-data refusal test). No app
  // dir means no routes to exclude; a real build always has one (unit-tested).
  if (!fs.existsSync(appDir)) return [];
  (function walk(dir, segs) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (e.name === '__tests__' || e.name.startsWith('_') || e.name.startsWith('@')) continue;
        const isGroup = /^\(.*\)$/.test(e.name);
        walk(path.join(dir, e.name), isGroup ? segs : [...segs, e.name]);
      } else if (ROUTE_FILE.test(e.name)) {
        routes.add('/' + segs.join('/'));
      } else if (METADATA_FILE.test(e.name)) {
        routes.add('/' + [...segs, e.name.replace(/\.[^.]+$/, '')].join('/'));
      }
    }
  })(appDir, []);
  return [...routes].sort();
}

module.exports = { READER_MAX_DURATION, REVIEWS_JSON_FS_READERS, listAppRoutes };
