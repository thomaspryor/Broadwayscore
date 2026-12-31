'use strict';

const { classifyVacuousCheck } = require('./card-premises-auditor.js');

function classifyDraftVacuousCheck(cmd, existsFn) {
  const command = String(cmd || '').trim();
  if (/^npx\s+tsc\s+--noEmit(?:\s+-p\s+scripts\/llm-scoring\/tsconfig\.json)?$/.test(command)) {
    return {
      kind: 'typecheck-only',
      polarity: 'not-proof-of-work',
      paths: [],
      reason: 'A TypeScript check alone can pass before the work starts; use a check that verifies the requested behavior.',
    };
  }
  return classifyVacuousCheck(cmd, existsFn);
}

module.exports = { classifyDraftVacuousCheck };
