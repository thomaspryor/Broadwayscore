import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Run the real checker in fixture git trees without reading the repo's live data.
export function copyPendingPlanChecks(root) {
  const source = fileURLToPath(new URL('../../scripts/lib/', import.meta.url));
  const target = path.join(root, 'scripts/lib');
  fs.mkdirSync(target, { recursive: true });
  // Source modules used by these fixture actions, including lazy dependencies.
  // A new dependency fails the explicit pass assertions instead of reading live data.
  for (const name of [
    'cleared-field-guard', 'commercial-conversion', 'commercial-designations',
    'commercial-record-checks', 'commercial-sources', 'cost-split', 'data-edit-action',
    'feedback-pipeline-fields', 'html-handoff', 'market-label', 'nonprofit-venues',
    'our-recoup-estimate', 'pending-fix-limits', 'pending-fix-plan-checks', 'plan-status',
    'public-source-text', 'run-script-allowlist', 'run-script-args', 'synopsis-fact-check', 'synopsis-source', 'synopsis-identity', 'creative-roles',
    'synopsis-validation', 'title-match', 'url-slug', 'venue-metro',
  ]) fs.copyFileSync(path.join(source, `${name}.js`), path.join(target, `${name}.js`));
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  for (const [name, value] of Object.entries({
    'venue-metros.json': { venues: [], places: {} },
    'uk-regional-venues.json': [],
    'au-regional-venues.json': [],
    'awards.json': { shows: {} },
  })) fs.writeFileSync(path.join(root, 'data', name), JSON.stringify(value));
}
