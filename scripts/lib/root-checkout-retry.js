'use strict';

// BRO-10190: a root checkout can hang in git fetch until the job dies. The fix is a short limit on
// the first attempt plus one retry, proven on a real run (see .github/workflows/CLAUDE.md, "Root
// checkout retry"). This checks workflow structure, not the runner's cancellation semantics. It lists
// every scheduled workflow (advisory) and is asserted for the converted ones in
// tests/unit/root-checkout-retry.test.mjs.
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

const FIRST_LIMIT_MIN = 5;
// Longer than the first: one healthy but slow checkout took 554 s (test-yml-timeout-headroom.test.mjs).
const RETRY_LIMIT_MIN = 10;

function bounded(step, limit) {
  const minutes = step?.['timeout-minutes'];
  return typeof minutes === 'number' && minutes > 0 && minutes <= limit;
}

function bareExpression(condition) {
  return String(condition).trim().replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, '$1').trim();
}

// A conditional first checkout is also "not success" when it was skipped, so its retry must repeat
// the first step's own condition, in brackets, before testing the outcome.
function retryCondition(condition, id, firstCondition) {
  if (typeof condition !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(id || '')) return false;
  const expression = bareExpression(condition);
  if (firstCondition !== undefined) {
    return expression === `(${bareExpression(firstCondition)}) && steps.${id}.outcome != 'success'`;
  }
  // Deliberately narrow: an OR, failure(), or a conclusion comparison must
  // not hide a retry that skips a timeout or runs after a successful checkout.
  return new RegExp(`^(?:always\\(\\)\\s*&&\\s*|!cancelled\\(\\)\\s*&&\\s*)?steps\\.${id}\\.outcome\\s*!=\\s*'success'$`).test(expression);
}

// The step after a checkout is its retry, unless both are conditional alternatives (vercel-deploy's
// two gate checkouts), where only a step naming the first one's id belongs to it.
function retryOf(steps, index) {
  const first = steps[index];
  const next = steps[index + 1];
  if (!isRootCheckout(next)) return null;
  if (first.if !== undefined && !(first.id && String(next.if).includes(`steps.${first.id}.`))) return null;
  return next;
}

// Every checkout that can be the job's first network hop: each conditional one, up to and including
// the first unconditional one. Anything later is a refresh of a tree that already exists.
function firstAttempts(steps) {
  const found = [];
  for (let i = 0; i < steps.length; i++) {
    if (!isRootCheckout(steps[i])) continue;
    found.push(i);
    if (steps[i].if === undefined) break;
    if (retryOf(steps, i)) i++;
  }
  return found;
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
    for (const index of firstAttempts(steps)) {
      const first = steps[index];
      const retry = retryOf(steps, index);
      const reasons = [];
      if (!bounded(first, FIRST_LIMIT_MIN)) reasons.push(`first attempt needs a timeout of at most ${FIRST_LIMIT_MIN} minutes`);
      if (!/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(first.id || '')) reasons.push('first attempt needs an id');
      if (first['continue-on-error'] !== true) reasons.push('first attempt needs continue-on-error: true');
      if (!/^actions\/checkout@[a-f0-9]{40}$/i.test(first.uses)) reasons.push('checkout must retain a fixed commit pin');
      if (!retry) {
        reasons.push('missing adjacent root checkout retry');
      } else {
        if (!bounded(retry, RETRY_LIMIT_MIN)) reasons.push(`retry needs a timeout of at most ${RETRY_LIMIT_MIN} minutes`);
        if (!retryCondition(retry.if, first.id, first.if)) {
          reasons.push(`retry must test the first attempt outcome != 'success'${first.if === undefined ? '' : ', after the first attempt\'s own condition in brackets'}`);
        }
        if (retry['continue-on-error'] !== undefined && retry['continue-on-error'] !== false) {
          reasons.push('final retry must not suppress errors');
        }
        if (retry.uses !== first.uses || !isDeepStrictEqual(retry.with || {}, first.with || {}) ||
            !isDeepStrictEqual(retry.env || {}, first.env || {})) {
          reasons.push('retry must preserve the checkout pin, inputs and environment');
        }
        if (bounded(first, FIRST_LIMIT_MIN) && bounded(retry, RETRY_LIMIT_MIN) && typeof config['timeout-minutes'] === 'number' &&
            config['timeout-minutes'] <= first['timeout-minutes'] + retry['timeout-minutes']) {
          reasons.push('job timeout leaves no headroom after both checkout attempts');
        }
      }
      if (first.id && steps.filter(step => step.id === first.id).length !== 1) reasons.push('first attempt id must be unique');
      roots.push({ job, step: index + 1, reasons });
    }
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
  console.log(`Root checkout retry audit (advisory): ${roots} root checkouts; ${findings} need review; ${scheduledFindings} in scheduled workflows.`);
}
