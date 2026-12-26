import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePlan } from '../src/autonomy/plan-schema.js';
import { validatePlan } from '../src/autonomy/plan-validator.js';
import { buildTemplatePlan } from '../src/autonomy/planner.js';

test('normalizePlan builds single-line prompts and defaults', () => {
  const plan = normalizePlan({ steps: [{ title: '做 A\n第二行', deps: ['s0'], acceptance: ['npm test'] }] });
  assert.equal(plan.steps[0].id, 's1');
  assert.equal(plan.steps[0].prompt.includes('\n'), false);
  assert.deepEqual(plan.steps[0].acceptance.commands, ['npm test']);
  assert.equal(plan.steps[0].risk, 'low');
});

test('validatePlan catches cycles, missing deps and missing acceptance', () => {
  const cycle = normalizePlan({ steps: [
    { id: 'a', title: 'A', deps: ['b'], acceptance: { manualGate: true } },
    { id: 'b', title: 'B', deps: ['a'], acceptance: { manualGate: true } },
  ] });
  assert.equal(validatePlan(cycle).ok, false);
  assert.ok(validatePlan(cycle).errors.some((e) => e.code === 'CYCLE'));

  const badDep = normalizePlan({ steps: [{ id: 'a', title: 'A', deps: ['ghost'], acceptance: { manualGate: true } }] });
  assert.ok(validatePlan(badDep).errors.some((e) => e.code === 'MISSING_DEP'));

  const noCheck = normalizePlan({ steps: [{ id: 'a', title: 'A' }] });
  assert.ok(validatePlan(noCheck).errors.some((e) => e.code === 'NO_ACCEPTANCE'));
});

test('validatePlan serializes overlapping parallel scopes and enforces budget/paths', () => {
  const overlapping = normalizePlan({ steps: [
    { id: 'a', title: 'A', scope: { paths: ['src/core.js'] }, acceptance: { commands: ['npm test'] } },
    { id: 'b', title: 'B', scope: { paths: ['src/core.js'] }, acceptance: { commands: ['npm test'] } },
  ] });
  const strict = validatePlan(overlapping, { autoSerialize: false });
  assert.equal(strict.ok, false);
  assert.ok(strict.errors.some((e) => e.code === 'PARALLEL_SCOPE_CONFLICT'));

  const serialized = validatePlan(overlapping, { autoSerialize: true });
  assert.equal(serialized.ok, true);
  assert.equal(serialized.plan.steps[1].deps.includes('a'), true);

  const budget = validatePlan(normalizePlan({ steps: [{ id: 'a', title: 'A', estimateUsd: 10, acceptance: { manualGate: true } }] }), { budgetUsd: 5 });
  assert.ok(budget.errors.some((e) => e.code === 'PLAN_BUDGET_EXCEEDED'));

  const forbidden = validatePlan(normalizePlan({ steps: [{ id: 'a', title: 'A', scope: { paths: ['secret/x'] }, acceptance: { manualGate: true } }] }), { forbiddenPaths: ['secret'] });
  assert.ok(forbidden.errors.some((e) => e.code === 'FORBIDDEN_PATH'));

  const unsafe = validatePlan(normalizePlan({ steps: [{ id: 'a', title: 'A', acceptance: { commands: ['git push --force'] } }] }));
  assert.ok(unsafe.errors.some((e) => e.code === 'UNSAFE_COMMAND'));
});

test('buildTemplatePlan provides deterministic steps with verification commands', () => {
  const plan = buildTemplatePlan({ title: '加自动开工', brief: '依赖完成后自动派发' }, { verifyCommands: ['npm test'] });
  assert.equal(plan.steps.length, 3);
  assert.deepEqual(plan.steps[1].deps, ['s1']);
  assert.deepEqual(plan.steps[1].acceptance.commands, ['npm test']);
});
