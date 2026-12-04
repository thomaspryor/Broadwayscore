// BRO-8746: every review-text field an alert hint or CLI message tells a person
// to set through a fix plan must be one review-field-edit.js accepts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { extractHintFields, findUnlistedHintFields } = require('./alert-hint-fields.js');
const { REVIEW_TEXT_EDITABLE_FIELDS } = require('./review-field-edit.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// Every script under scripts/ (recursive) plus workflow YAML, where hints also
// live. Tests are excluded: they hold deliberately bad fixtures.
function scriptSources() {
  const files = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const file = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name !== 'node_modules' && !ent.name.startsWith('.')) walk(file);
        continue;
      }
      if (!ent.isFile() || !/\.((c|m)?js|ya?ml)$/.test(ent.name) || /\.test\.(c|m)?js$/.test(ent.name)) continue;
      files.push({ file, source: fs.readFileSync(path.join(ROOT, file), 'utf8') });
    }
  };
  walk('scripts');
  walk('.github/workflows');
  return files;
}

test('extractor finds the strict-audit-alerts hint fields (not vacuous)', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts/lib/strict-audit-alerts.js'), 'utf8');
  const fields = new Set(extractHintFields(source).map((h) => h.field));
  assert.ok(fields.has('heldOutFlagStands'), 'set heldOutFlagStands=true hint not extracted');
  assert.ok(fields.has('wrongProduction'), 'review-edit=<file>:wrongProduction hint not extracted');
  const via = fs.readFileSync(path.join(ROOT, 'scripts/lib/url-place-included-alert.js'), 'utf8');
  assert.ok(extractHintFields(via).some((h) => h.field === 'wrongProduction'), '"set <field> via a pending-fix plan" hint not extracted');
});

test('the repo scan reaches hints in top-level scripts/ CLIs too (not vacuous)', () => {
  const topLevel = scriptSources().filter((f) => path.dirname(f.file) === 'scripts');
  assert.ok(topLevel.some((f) => extractHintFields(f.source).length > 0), 'no fix-plan hint found in any top-level script');
});

test('every field a fix-plan hint names is in REVIEW_TEXT_EDITABLE_FIELDS', () => {
  const bad = findUnlistedHintFields(scriptSources(), REVIEW_TEXT_EDITABLE_FIELDS);
  assert.deepEqual(
    bad.map((b) => `${b.file}:${b.line} ${b.kind} ${b.field}`),
    [],
    'these hints tell a person to set a field review-field-edit.js rejects; add the field to REVIEW_TEXT_EDITABLE_FIELDS or fix the hint',
  );
});

test('dropping heldOutFlagStands from the allowlist is caught (BRO-8265 regression)', () => {
  const without = REVIEW_TEXT_EDITABLE_FIELDS.filter((f) => f !== 'heldOutFlagStands');
  const bad = findUnlistedHintFields(scriptSources(), without);
  assert.ok(bad.some((b) => b.field === 'heldOutFlagStands' && b.file.endsWith('strict-audit-alerts.js')));
});

test('placeholders and unrelated prose are not treated as fields', () => {
  const src = [
    "hint: 'clear it with --review-edit=<file>:<field>=false then rerun.'",
    "die(`fix it: node scripts/new-fix-plan.js --review-edit='${show}/<file>.json:${field}=${raw}'`)",
    '// Ops should set recouped=true once Variety confirms.',
    "hint: 'If the flag is right, set heldOutFlagStands=true through a fix plan.'",
    '// a hint written as `set wrongShowManualClear=true` through a fix plan',
    '',
    "hint: 'Set the flag with a fix plan: node scripts/new-fix-plan.js ' +",
    "  '--review-edit=\"my-show/outlet critic.json:spacedFileField=true\"',",
    '',
    '// Set up a fix plan, then set it via the plan.',
    '// Wrong total: set recouped=true through a fix plan using --commercial-edit=show.recouped=true',
    '',
    '// Another production: Set wrappedField=true on that file',
    '// through a fix plan.',
  ].join('\n');
  assert.deepEqual(
    extractHintFields(src).map((h) => h.field).sort(),
    ['heldOutFlagStands', 'spacedFileField', 'wrappedField', 'wrongShowManualClear'],
  );
});
