// Report matrix jobs that directly invoke the main-repository push helper.
// These are candidates for concurrent writers, not proof that they overlap.
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

function findMatrixPushes(source) {
  const workflow = yaml.load(source) || {};
  return Object.entries(workflow.jobs || {}).flatMap(([job, config]) => {
    if (!config || !config.strategy || !config.strategy.matrix) return [];
    const steps = (config.steps || []).filter(step =>
      typeof step.run === 'string' && /^\s*(?:bash\s+)?(?:\.\/)?scripts\/lib\/push-with-retry\.sh(?:\s|$)/m.test(step.run));
    return steps.length ? [{ job, steps: steps.map(step => step.name || '(unnamed)') }] : [];
  });
}

function auditDirectory(dir) {
  return fs.readdirSync(dir).filter(file => /\.ya?ml$/.test(file)).sort().flatMap(file =>
    findMatrixPushes(fs.readFileSync(path.join(dir, file), 'utf8')).map(result => ({ file, ...result })));
}

if (require.main === module) {
  const results = auditDirectory(process.argv[2] || '.github/workflows');
  console.log(JSON.stringify(results, null, 2));
}

module.exports = { findMatrixPushes, auditDirectory };
