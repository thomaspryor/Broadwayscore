#!/usr/bin/env node
// BRO-9104 class guard: audit-cms-handle-critics.js must have a recurring caller in the daily data health check.
require('./lib/refuse-under-bare-node-test.js'); // BRO-7984: exits 0 if the node --test runner picked this file up
require('./lib/cli-help').exitOnHelp(module); // BRO-1711 help-flag guard (after the BRO-7984 guard, which must load first)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const wf = yaml.load(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'data-health-check.yml'), 'utf8'));
const steps = (wf.jobs && wf.jobs['health-check'] && wf.jobs['health-check'].steps) || [];
const step = steps.find(s => typeof s.run === 'string' && s.run.includes('audit-cms-handle-critics.js'));

assert.ok(step, 'health-check job must run scripts/lib/audit-cms-handle-critics.js (BRO-9104)');
assert.match(step.run, /--max=\d+/, 'the step must pass --max=N so a new live admin-handle critic exits 1');
assert.strictEqual(step['continue-on-error'], true, 'lands advisory first (CLAUDE.md rule 19); drop this assertion when the gate is armed');
assert.ok(fs.existsSync(path.join(__dirname, 'lib', 'audit-cms-handle-critics.js')), 'audited script exists');
console.log('ok: data-health-check runs audit-cms-handle-critics with --max, advisory');
