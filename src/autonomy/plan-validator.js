import { assertSafeVerifyCommand } from '../capabilities/verify.js';
import { MAX_STEP_DEPS, topologicalOrder } from './plan-schema.js';

function normalizeRelPath(value) {
  const text = String(value || '').replace(/\\/g, '/').trim();
  if (!text) return '';
  if (text.startsWith('/') || /^[A-Za-z]:/.test(text) || text.split('/').includes('..')) return null;
  return text.replace(/^\.\//, '').replace(/\/+$/, '') || '.';
}

function pathsOverlap(a, b) {
  if (a === '.' || b === '.') return true;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export function validatePlan(plan, options = {}) {
  const errors = [];
  const warnings = [];
  const { steps } = plan;
  const budgetUsd = Number(options.budgetUsd) || 0;
  const forbiddenPaths = (options.forbiddenPaths || []).map(normalizeRelPath).filter((p) => p !== null);

  const ids = new Set(steps.map((step) => step.id));
  for (const step of steps) {
    if (step.deps.length > MAX_STEP_DEPS) {
      errors.push({ code: 'DEPENDENCY_LIMIT', stepId: step.id, message: `步骤「${step.title}」依赖数量 ${step.deps.length} 超过上限 ${MAX_STEP_DEPS}` });
    }
    for (const dep of step.deps) {
      if (!ids.has(dep)) errors.push({ code: 'MISSING_DEP', stepId: step.id, message: `步骤 ${step.id} 依赖不存在的步骤 ${dep}` });
      if (dep === step.id) errors.push({ code: 'SELF_DEP', stepId: step.id, message: `步骤 ${step.id} 不能依赖自身` });
    }
  }

  const order = topologicalOrder(steps);
  if (!order) {
    errors.push({ code: 'CYCLE', message: '计划依赖存在循环' });
    return { ok: false, errors, warnings, order: [], plan };
  }

  const stepById = new Map(steps.map((step) => [step.id, step]));
  const ancestors = new Map(steps.map((step) => [step.id, new Set()]));
  const descendants = new Map(steps.map((step) => [step.id, new Set()]));
  for (const id of order) {
    const step = stepById.get(id);
    for (const dep of step.deps) {
      ancestors.get(id).add(dep);
      for (const up of ancestors.get(dep) || []) ancestors.get(id).add(up);
    }
  }
  for (let i = order.length - 1; i >= 0; i -= 1) {
    const id = order[i];
    for (const dep of stepById.get(id).deps) {
      if (!descendants.has(dep)) continue;
      descendants.get(dep).add(id);
      for (const down of descendants.get(id)) descendants.get(dep).add(down);
    }
  }
  const parallelPair = (a, b) => !ancestors.get(a.id).has(b.id) && !ancestors.get(b.id).has(a.id);

  let adjusted = null;
  const extraDeps = [];
  const scopeLists = new Map();
  for (const step of steps) {
    const commands = step.acceptance.commands || [];
    if (!commands.length && !step.acceptance.manualGate) {
      errors.push({ code: 'NO_ACCEPTANCE', stepId: step.id, message: `步骤「${step.title}」缺少验收命令，且未标记 manualGate` });
    }
    for (const command of commands) {
      try {
        assertSafeVerifyCommand(command);
      } catch (err) {
        errors.push({ code: 'UNSAFE_COMMAND', stepId: step.id, message: `验收命令不安全：${err.message}` });
      }
    }
    const cleanPaths = [];
    if (!step.scope.paths.length) {
      warnings.push(`步骤「${step.title}」未限制修改范围（scope.paths 为空），默认整个工程`);
      cleanPaths.push('.');
      for (const forbidden of forbiddenPaths) {
        if (pathsOverlap('.', forbidden)) {
          errors.push({ code: 'FORBIDDEN_PATH', stepId: step.id, message: `步骤「${step.title}」默认整个工程，命中禁止修改的范围 ${forbidden}` });
        }
      }
    } else {
      for (const rawPath of step.scope.paths) {
        const p = normalizeRelPath(rawPath);
        if (p === null) {
          errors.push({ code: 'INVALID_PATH', stepId: step.id, message: `路径必须为工程内相对路径：${rawPath}` });
          continue;
        }
        cleanPaths.push(p);
        for (const forbidden of forbiddenPaths) {
          if (pathsOverlap(p, forbidden)) {
            errors.push({ code: 'FORBIDDEN_PATH', stepId: step.id, message: `路径 ${p} 命中目标禁止修改的范围 ${forbidden}` });
          }
        }
      }
    }
    scopeLists.set(step.id, cleanPaths);
  }

  const orderedSteps = order.map((id) => stepById.get(id));
  const addSerialization = (a, b) => {
    extraDeps.push({ stepId: b.id, dep: a.id });
    // Keep both transitive closures up to date so subsequent pairs already
    // serialized by this edge are skipped instead of adding redundant deps.
    const gained = new Set([a.id, ...ancestors.get(a.id)]);
    const propagated = new Set([b.id, ...descendants.get(b.id)]);
    for (const id of propagated) {
      const set = ancestors.get(id);
      for (const up of gained) set.add(up);
    }
    for (const up of gained) {
      const set = descendants.get(up);
      if (!set) continue;
      for (const down of propagated) set.add(down);
    }
  };
  for (let j = 1; j < orderedSteps.length; j += 1) {
    const b = orderedSteps[j];
    const bPaths = scopeLists.get(b.id) || [];
    for (let i = j - 1; i >= 0; i -= 1) {
      const a = orderedSteps[i];
      if (!parallelPair(a, b)) continue;
      const aPaths = scopeLists.get(a.id) || [];
      const overlap = aPaths.some((pa) => bPaths.some((pb) => pathsOverlap(pa, pb)));
      if (!overlap) continue;
      if (options.autoSerialize) addSerialization(a, b);
      else errors.push({ code: 'PARALLEL_SCOPE_CONFLICT', message: `可并行步骤「${a.title}」与「${b.title}」修改范围重叠` });
    }
  }

  if (extraDeps.length) {
    const additionsByStep = new Map();
    for (const item of extraDeps) {
      const list = additionsByStep.get(item.stepId) || [];
      list.push(item.dep);
      additionsByStep.set(item.stepId, list);
    }
    adjusted = {
      ...plan,
      steps: steps.map((step) => {
        const additions = additionsByStep.get(step.id);
        return additions?.length ? { ...step, deps: [...new Set([...step.deps, ...additions])] } : step;
      }),
    };
    for (const step of adjusted.steps) {
      if (step.deps.length > MAX_STEP_DEPS) {
        errors.push({
          code: 'DEPENDENCY_LIMIT',
          stepId: step.id,
          message: `自动串行化后步骤「${step.title}」依赖数量 ${step.deps.length} 超过上限 ${MAX_STEP_DEPS}`,
        });
      }
    }
    warnings.push(`已自动串行化 ${extraDeps.length} 组修改范围重叠的并行步骤`);
  }

  const estimate = steps.reduce((sum, step) => sum + (Number(step.estimateUsd) || 0), 0);
  if (budgetUsd > 0 && estimate * 1.5 > budgetUsd) {
    errors.push({ code: 'PLAN_BUDGET_EXCEEDED', message: `计划预估 $${estimate.toFixed(2)}（×1.5 余量后超过预算 $${budgetUsd.toFixed(2)}）` });
  }

  const resultPlan = adjusted || plan;
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    order: topologicalOrder(resultPlan.steps) || order,
    estimateUsd: Math.round(estimate * 1000) / 1000,
    plan: resultPlan,
  };
}
