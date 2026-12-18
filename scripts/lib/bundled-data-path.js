'use strict';
// BRO-9568: the path of a file in the repo's data/ folder that works both from a script and from code
// the Next build bundles. Under webpack, __dirname is the build's output folder (.next/server/...), so
// path.join(__dirname, '..', '..', 'data', name) points at a file that does not exist; a loader that
// swallows the read error then runs on no data without a word (cost-prior.js) or throws (cost-for-week.js).
// The build always runs from the repo root, so data/ under the working directory is the fallback.
const fs = require('fs');
const path = require('path');

function bundledDataPath(name, ownDir = __dirname) {
  const own = path.join(ownDir, '..', '..', 'data', name);
  if (fs.existsSync(own)) return own;
  const cwd = path.join(process.cwd(), 'data', name);
  return fs.existsSync(cwd) ? cwd : own;
}

module.exports = { bundledDataPath };
