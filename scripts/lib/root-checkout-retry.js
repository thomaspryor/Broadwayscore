'use strict';

// BRO-10190: advisory only until a real Actions timeout/retry rehearsal passes.
// This checks workflow structure, not the runner's cancellation semantics.
const yaml = require('js-yaml');
const { isDeepStrictEqual } = require('node:util');
const path = require('node:path');

function isRootCheckout(step) {
  if (!/^actions\/checkout@/.test(step?.uses || '')) return false;
  const destination = step.with?.path;
  return destination === undefined || destination === '' ||
    (typeof destination === 'string' && path.posix.normalize(destination).replace(/\/$/, '') === '.') ||
    /^\$\{\{\s*github\.workspace\s*\}\}$/.test(destination || '');
}

function bounded(step) {
  const minutes = step?.['timeout-minutes'];
  return typeof minutes === 'number' && minutes > 0 && minutes <= 5;
}

function retryCondition(condition, id) {
  if (typeof condition !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(id || '')) return false;
  const expression = condition.trim().replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, '$1').trim();
  // Deliberately narrow: an OR, failure(), or a conclusion comparison must
  // not hide a retry that skips a timeout or runs after a successful checkout.
  return new RegExp(`^(?:always\\(\\)\\s*&&\\s*|!cancelled\\(\\)\\s*&&\\s*)?steps\\.${id}\\.outcome\\s*!=\\s*'success'$`).test(expression);
}

function scanRootCheckoutRetries(raw) {
  const workflow = yaml.load(raw) || {};
  const triggers = workflow.on;
  const scheduled = triggers === 'schedule' ||
    (Array.isArray(triggers) ? triggers.includes('schedule') :
      Boolean(triggers && Object.hasOwn(triggers, 'schedule')));
  const roots = [];
  for (const [job, config] of Object.entries(workflow.jobs || {})) {
    const steps = config.steps || [];
    const index = steps.findIndex(isRootCheckout);
    if (index < 0) continue;
    const first = steps[index];
    const retry = steps[index + 1];
    const reasons = [];
    if (!bounded(first)) reasons.push('first attempt needs a timeout of at most 5 minutes');
    if (!/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(first.id || '')) reasons.push('first attempt needs an id');
    if (first['continue-on-error'] !== true) reasons.push('first attempt needs continue-on-error: true');
    if (first.if !== undefined) reasons.push('conditional first checkout needs a separate retry review');
    if (!/^actions\/checkout@[a-f0-9]{40}$/i.test(first.uses)) reasons.push('checkout must retain a fixed commit pin');
    if (!isRootCheckout(retry)) {
      reasons.push('missing adjacent root checkout retry');
    } else {
      if (!bounded(retry)) reasons.push('retry needs a timeout of at most 5 minutes');
      if (!retryCondition(retry.if, first.id)) reasons.push("retry must test the first attempt outcome != 'success'");
      if (retry['continue-on-error'] !== undefined && retry['continue-on-error'] !== false) {
        reasons.push('final retry must not suppress errors');
      }
      if (retry.uses !== first.uses || !isDeepStrictEqual(retry.with || {}, first.with || {}) ||
          !isDeepStrictEqual(retry.env || {}, first.env || {})) {
        reasons.push('retry must preserve the checkout pin, inputs and environment');
      }
      if (bounded(first) && bounded(retry) && typeof config['timeout-minutes'] === 'number' &&
          config['timeout-minutes'] <= first['timeout-minutes'] + retry['timeout-minutes']) {
        reasons.push('job timeout leaves no headroom after both checkout attempts');
      }
    }
    if (first.id && steps.filter(step => step.id === first.id).length !== 1) reasons.push('first attempt id must be unique');
    roots.push({ job, step: index + 1, reasons });
  }
  return { scheduled, roots, findings: roots.filter(root => root.reasons.length) };
}

function scheduledCheckoutAdvisory(file, raw) {
  const scan = scanRootCheckoutRetries(raw);
  if (!scan.scheduled) return [];
  return scan.findings.map(({ job, step, reasons }) =>
    `${file}: job ${job}, step ${step}: ${reasons.join('; ')}`);
}

module.exports = { scanRootCheckoutRetries, scheduledCheckoutAdvisory };

// A read-only local inventory. CI uses the same function through the existing
// workflow hygiene audit, without adding a workflow or a blocking gate.
if (require.main === module) {
  const fs = require('node:fs');
  const directory = path.join(__dirname, '../../.github/workflows');
  let roots = 0;
  let findings = 0;
  let scheduledFindings = 0;
  for (const file of fs.readdirSync(directory).filter(name => /\.ya?ml$/.test(name)).sort()) {
    const raw = fs.readFileSync(path.join(directory, file), 'utf8');
    const scan = scanRootCheckoutRetries(raw);
    roots += scan.roots.length;
    findings += scan.findings.length;
    const rows = scheduledCheckoutAdvisory(file, raw);
    scheduledFindings += rows.length;
    for (const row of rows) console.log(row);
  }
  console.log(`Root checkout retry audit (advisory): ${roots} root checkouts; ${findings} need review; ${scheduledFindings} in scheduled workflows. No workflows changed.`);
}
