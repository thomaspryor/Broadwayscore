import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const checks = require('./pending-fix-plan-checks.js');
const { planShapeProblems } = checks;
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

test('BRO-8432: a plan synopsis the site validator errors on is refused before it lands', () => {
  const plan = (synopsis) => ({ status: 'pending', planId: 'p', plan: { actions: [
    { type: 'data-edit', file: 'shows.json', showId: 'linda-fringe-2019', field: 'synopsis', oldValue: '', newValue: synopsis },
  ] } });
  const problems = (synopsis) => checks.pendingPlanProblems('bro-1.json', plan(synopsis));
  assert.match(problems('Buena Vista Social Club is a 2023 stage musical with a book by Marco Ramirez.').join(), /Buena Vista Social Club/);
  assert.deepEqual(problems('Linda Fringe is a play about a divorced man starting over.'), []);
  assert.deepEqual(problems("In 1986 New York, Tony is a playwright who isn't writing."), []);
  assert.match(problems('A comedy about two old friends who meet again,').join(), /trailing comma/);
  assert.match(problems('A new play.').join(), /very short/);
  // Another spelling of the right show passes: the edit has only the id to go on.
  const otherName = plan("Andrew Lloyd Webber's Fringe, produced in New York as Linda Fringe, is a musical about a fringe.");
  assert.deepEqual(checks.pendingPlanProblems('bro-1.json', otherName), []);
  const add = { status: 'pending', planId: 'p', plan: { actions: [
    { type: 'add-show', show: { id: 'x-2027', title: 'X Marks', synopsis: 'Tony Kushner is an American playwright and screenwriter.' } },
  ] } };
  assert.match(checks.pendingPlanProblems('bro-1.json', add).join(), /Tony Kushner/);
});
