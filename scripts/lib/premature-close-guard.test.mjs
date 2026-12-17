import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { dropPrematureClose } = require('./premature-close-guard.js');

const TODAY = '2026-12-15';
const edit = (showId, field, newValue) => ({ type: 'data-edit', file: 'shows.json', showId, field, oldValue: null, newValue });
// The real 2026-12-15 plan for reader report #1248 (Galileo closes 2027-01-10).
const galileoPlan = () => ({
  summary: "Set the closing date for Galileo to January 10, 2027 and update the show's status to 'closed', reflecting the announced final performance date.",
  steps: ["Set closingDate on galileo-2026 to '2027-01-10'", "Update status from 'open' to 'closed' to reflect the announced closure"],
  actions: [edit('galileo-2026', 'closingDate', '2027-01-10'), edit('galileo-2026', 'status', 'closed')],
});

test('announced future closing: status->closed is dropped, closingDate kept', () => {
  const { plan, dropped } = dropPrematureClose(galileoPlan(), [{ id: 'galileo-2026', status: 'open' }], TODAY);
  assert.deepEqual(plan.actions.map((a) => a.field), ['closingDate']);
  assert.equal(plan.steps.length, 1);
  assert.equal(dropped[0].closingDate, '2027-01-10');
  assert.doesNotMatch(plan.summary, /status/i);
});

test('order does not matter: status action before the closingDate action is still dropped', () => {
  const p = galileoPlan(); p.actions.reverse();
  assert.equal(dropPrematureClose(p, [], TODAY).plan.actions.length, 1);
});

test('existing future closingDate on the show also blocks the close', () => {
  const p = { actions: [edit('x', 'status', 'closed')], steps: [] };
  assert.equal(dropPrematureClose(p, [{ id: 'x', closingDate: '2027-02-01' }], TODAY).plan.actions.length, 0);
});

test('a past closing date keeps the close; an unknown date keeps it too', () => {
  assert.equal(dropPrematureClose({ actions: [edit('x', 'status', 'closed')] }, [{ id: 'x', closingDate: '2026-12-01' }], TODAY).plan.actions.length, 1);
  assert.equal(dropPrematureClose({ actions: [edit('x', 'status', 'closed')] }, [{ id: 'x' }], TODAY).plan.actions.length, 1);
});

test('other fields and other shows are untouched', () => {
  const p = { actions: [edit('a', 'closingDate', '2027-01-10'), edit('b', 'status', 'closed')] };
  assert.equal(dropPrematureClose(p, [{ id: 'b', closingDate: '2026-06-01' }], TODAY).plan.actions.length, 2);
});

test('a plan whose only action was the early close becomes a refusal; steps of other shows survive', () => {
  const only = { canCreatePlan: true, actions: [edit('x', 'status', ' Closed ')], steps: [] };
  const r = dropPrematureClose(only, [{ id: 'x', closingDate: '2027-02-01' }], TODAY);
  assert.equal(r.plan.canCreatePlan, false);
  const multi = { canCreatePlan: true, actions: [edit('a', 'status', 'closed'), edit('a', 'closingDate', '2027-01-10'), edit('b', 'status', 'closed')], steps: [] };
  assert.equal(dropPrematureClose(multi, [{ id: 'b', closingDate: '2026-01-01' }], TODAY).plan.canCreatePlan, false);
});

test('closing day itself stays open; non-ISO dates parse; unreadable shows file refuses a close', () => {
  assert.equal(dropPrematureClose({ actions: [edit('x', 'status', 'closed')] }, [{ id: 'x', closingDate: TODAY }], TODAY).plan.actions.length, 0);
  const p = { actions: [edit('x', 'closingDate', 'January 10, 2027'), edit('x', 'status', 'closed')] };
  assert.equal(dropPrematureClose(p, [], TODAY).dropped.length, 1);
  const n = dropPrematureClose({ canCreatePlan: true, actions: [edit('x', 'status', 'closed')] }, null, TODAY);
  assert.equal(n.plan.canCreatePlan, false);
  assert.equal(dropPrematureClose({ actions: [edit('x', 'title', 'T')] }, null, TODAY).plan.actions.length, 1);
});

test('class guard: generate-remediation-plan.js runs the guard on every plan; planner prompt states the rule', () => {
  const gen = fs.readFileSync(new URL('../generate-remediation-plan.js', import.meta.url), 'utf8');
  assert.match(gen, /dropPrematureClose\(plan/);
  const prompt = fs.readFileSync(new URL('./remediation-planner-prompt.js', import.meta.url), 'utf8');
  assert.match(prompt, /NEVER set status to "closed" while the closing date is in the future/);
});
