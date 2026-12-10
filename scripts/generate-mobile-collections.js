#!/usr/bin/env node
'use strict';
/**
 * Writes the app's ranked-list feeds (BRO-9116), gitignored build outputs:
 *   public/data/box-office-mobile.json    (native Box Office screen)
 *   public/data/audience-buzz-mobile.json (native Audience Buzz screen, NYC + West End)
 *
 * The rows come from the same TS functions the web pages call
 * (src/lib/mobile-box-office.ts, src/lib/mobile-audience-buzz.ts), loaded
 * through tsx, so the app lists match /box-office and /audience-buzz.
 *
 * Called from scripts/prebuild.sh on both CI paths with `|| echo ::warning::`
 * (prebuild.sh runs `set -e`; a failed app feed must not hold back a deploy).
 * Run it directly to refresh locally: node scripts/generate-mobile-collections.js
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `generate-mobile-collections.js: write the app's Box Office and Audience Buzz feeds.

Usage:
  node scripts/generate-mobile-collections.js            write public/data/{box-office,audience-buzz}-mobile.json
  node scripts/generate-mobile-collections.js --help, -h  print this usage and exit`;

require('module').createRequire(__filename)('tsx/cjs');

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'public', 'data');

/** Builds both payloads from the site's data. Exported for tests/unit/mobile-collections.test.mjs. */
function buildCollections({ generatedAt = new Date().toISOString() } = {}) {
  const { getBroadwayShows, getWestEndShows } = require('../src/lib/data-core.ts');
  const { getShowGrosses, getGrossesWeekEnding, getGrossesLastUpdated } = require('../src/lib/data-grosses.ts');
  const { getAudienceBuzz, getAudienceBuzzLastUpdated } = require('../src/lib/data-audience.ts');
  const { buildBoxOfficeMobile } = require('../src/lib/mobile-box-office.ts');
  const { buildAudienceBuzzMobile } = require('../src/lib/mobile-audience-buzz.ts');
  const { versionedImagePath } = require('./lib/versioned-image-path');

  const broadwayShows = getBroadwayShows();
  const boxOffice = buildBoxOfficeMobile({
    shows: broadwayShows,
    grossesFor: getShowGrosses,
    weekEnding: getGrossesWeekEnding(),
    lastUpdated: getGrossesLastUpdated(),
    generatedAt,
    imagePath: versionedImagePath,
  });
  const audienceBuzz = buildAudienceBuzzMobile({
    broadwayShows,
    westEndShows: getWestEndShows(),
    buzzFor: getAudienceBuzz,
    lastUpdated: getAudienceBuzzLastUpdated(),
    generatedAt,
    imagePath: versionedImagePath,
  });
  return { 'box-office-mobile.json': boxOffice, 'audience-buzz-mobile.json': audienceBuzz };
}

function sizes(text) {
  const buf = Buffer.from(text);
  return { raw: buf.length, gzip: zlib.gzipSync(buf, { level: 9 }).length };
}

function main() {
  const outputs = buildCollections();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  for (const [name, payload] of Object.entries(outputs)) {
    const text = JSON.stringify(payload);
    fs.writeFileSync(path.join(OUT_DIR, name), text);
    const { raw, gzip } = sizes(text);
    const counts = name.startsWith('box-office')
      ? `${payload.week.length} this week, ${payload.allTime.length} all-time, week ending ${payload.weekEnding}`
      : `${payload.nyc.rows.length} NYC, ${payload.westEnd.rows.length} West End`;
    console.log(`[mobile-collections] ${name}: ${counts}; ${raw} B raw, ${gzip} B gzip -9`);
  }
}

module.exports = { buildCollections, sizes };

if (require.main === module) {
  if (hasHelpFlag(process.argv.slice(2))) {
    console.log(USAGE);
    process.exit(0);
  }
  main();
}
