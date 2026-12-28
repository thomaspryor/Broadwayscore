'use strict';
/** The line an ingest CLI prints for a landed write. A dry run must never claim it wrote (BRO-10020). */
function ingestResultLine(action, filepath, dryRun) {
  const verb = action === 'new' ? 'create' : 'update';
  if (dryRun) return `DRY RUN, nothing written. Would ${verb}: ${filepath}`;
  return `✅ ${action === 'new' ? 'Created' : 'Updated'}: ${filepath}`;
}
module.exports = { ingestResultLine };
