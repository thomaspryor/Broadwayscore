// skip-file-unless-core-data.mjs: file-level companion of skipUnlessData (BRO-8824).
//
// Some tests import the private core data statically (`import shows from '../../data/shows.json'`)
// or load it at module top level, so the file dies at link time in a bare worktree before any
// per-test skip can apply. Put this as the FIRST import of such a test file:
//   import '../../scripts/lib/skip-file-unless-core-data.mjs';
// ESM evaluates imports in order, so when the core data is absent this exits 0 (the file reports
// as passing with no tests) before the data import is reached. Under CI it never skips.
import { fileSkipReason } from './core-data-present.mjs';

const reason = fileSkipReason();
if (reason) {
  console.log(`# SKIP whole file: ${reason}`);
  process.exit(0);
}
