// Advice only. The existing pre-push hook decides what can ship.
export const OWNER_APPROVAL_INSTRUCTION = [
  '  2. Keep the manifest and local paths in the review record. Resolve any findings and rerun missing or stale checks first.',
  '  3. Use /visual-qa Step 5 to decide whether to ask. This sweep does not decide clearance.',
  '     For fix-only, use scripts/lib/visual-design-diff.js --self-clear with the actual push range and current passing verdict. Require exit 0 and JSON "allowed":true.',
  '     Already cleared by that check or an existing valid approval for this exact change? Do not ask again. Return to the normal release checks.',
  '     Only if Step 5 requires owner approval: Show the user the screenshots inline. Name each page, benefit and downside, and link the full-size view.',
  '     Request a plain affirmative for the specific reviewed items. A bare yes can confirm one unambiguous item. It cannot select among separate choices.',
].join('\n');
export const FAILED_VISUAL_INSTRUCTION =
  '  2. Failed visual check. Do not ask for release approval. Inspect the findings, fix the problem and rerun /visual-qa.';
export const DEMO_SCOPE_INSTRUCTION =
  '  Production excludes these flags. Rerun without them. If intentionally demo-only, confirm that scope separately with the owner if unresolved. This is not release approval.';
