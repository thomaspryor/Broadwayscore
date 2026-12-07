// skip-file-unless-core-data.mjs: file-level companion of skipUnlessData (BRO-8824).
//
// Some tests read the private core data at module top level (fs reads, require of a data-reading
// helper), so the file dies at evaluation time in a bare worktree before any per-test skip can
// apply. Put this as the FIRST import of such a test file:
//   import '../../scripts/lib/skip-file-unless-core-data.mjs';
// ESM evaluates imports in order, so when the core data is absent this exits 0 (the file reports
// as passing with no tests, and prints a "# SKIP whole file" line) before the data read.
// It does NOT help a static `import x from '<missing>.json'`: ESM links the whole graph before
// evaluating anything, so use skipUnlessData plus a dynamic import for that shape.
// Under CI it never skips: absent data there is a real failure.
import { fileSkipReason } from './core-data-present.mjs';

const reason = fileSkipReason();
if (reason) {
  console.log(`# SKIP whole file: ${reason}`);
  process.exit(0);
}
