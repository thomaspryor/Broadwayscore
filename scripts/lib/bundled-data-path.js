'use strict';
// BRO-9568: the path of a file in the repo's data/ folder that works both from a script and from code
// the Next build bundles. Under webpack, __dirname is the build's output folder (.next/server/...), so
// path.join(__dirname, '..', '..', 'data', name) points at a file that does not exist; a loader that
// swallows the read error then runs on no data without a word (cost-prior.js) or throws (cost-for-week.js).
// The build always runs from the repo root, so data/ under the working directory is the fallback.
//
// Callers pass BOTH paths as literal path.join(...) calls. Next's file tracer follows path expressions: joining the
// working directory, data/ and a variable file name made it trace every file in data/ into each
// function that loads a caller (the homepage grew 50 MB, past the deploy size guard, Dec 19). A literal
// file name traces that one file.
const fs = require('fs');

function bundledDataPath(own, cwd) {
  if (fs.existsSync(own)) return own;
  return cwd && fs.existsSync(cwd) ? cwd : own;
}

module.exports = { bundledDataPath };
