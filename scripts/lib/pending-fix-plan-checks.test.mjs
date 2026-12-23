import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { planShapeProblems } = require('./pending-fix-plan-checks.js');
const { dataEditAllowProblem } = require('./data-edit-action.js');

test('pending data edits use the executor allowlist for every file and field', () => {
  const cases = [
    { file: 'shows.json', field: 'closingDateUpdatedAt' },
    { file: 'shows.json', field: 'humanCorrectedClosingDate' },
    { file: 'shows.json', field: 'closingDate' },
    { file: 'commercial.json', field: 'notes' },
    { file: 'audience-buzz.json', field: 'sources' },
    { file: 'reviews.json', field: 'venue' },
  ];
  for (const action of cases) {
    const edit = { type: 'data-edit', showId: 'example', ...action };
    const plan = { planId: 'p', status: 'pending', plan: { actions: [edit] } };
    const refusal = dataEditAllowProblem(edit);
    const problems = planShapeProblems('bro-1.json', plan);
    assert.deepEqual(problems, refusal ? [`bro-1.json: data-edit ${refusal}`] : [], JSON.stringify(action));
    plan.status = 'applied';
    assert.deepEqual(planShapeProblems('bro-1.json', plan), []);
  }
});
