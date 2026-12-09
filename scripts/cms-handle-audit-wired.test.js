// BRO-9104 class guard: audit-cms-handle-critics.js must have a recurring caller in the daily data health check,
// after the review-texts checkout (without the corpus the script exits 2). Collected by the unit batch (*.test.js).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const wf = yaml.load(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'data-health-check.yml'), 'utf8'));
const steps = (wf.jobs && wf.jobs['health-check'] && wf.jobs['health-check'].steps) || [];
const idx = steps.findIndex(s => typeof s.run === 'string' && /node scripts\/lib\/audit-cms-handle-critics\.js\b/.test(s.run));
assert.ok(idx >= 0, 'health-check job must run scripts/lib/audit-cms-handle-critics.js (BRO-9104)');
const step = steps[idx];
assert.match(step.run, /--max=\d+/, 'the step must pass --max=N so a new live admin-handle critic exits 1');
assert.strictEqual(step['continue-on-error'], true, 'lands advisory first (CLAUDE.md rule 19); drop this assertion when the gate is armed');
assert.ok(/always\(\)/.test(String(step.if)), 'step must run even after an earlier step failed');
const checkout = steps.findIndex(s => typeof s.uses === 'string' && s.uses.includes('checkout-review-texts'));
assert.ok(checkout >= 0 && checkout < idx, 'audit must run after the review-texts checkout');
assert.ok(fs.existsSync(path.join(__dirname, 'lib', 'audit-cms-handle-critics.js')), 'audited script exists');
