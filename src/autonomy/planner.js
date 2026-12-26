import { normalizePlan } from './plan-schema.js';

/**
 * Deterministic template planner used by A0 and tests.
 * - If steps are supplied (by user or an LLM planner agent), normalizes them and
 *   fills missing verification commands from project scripts.
 * - Otherwise builds a minimal baseline -> implement -> verify plan.
 * A full LLM planner can also POST a plan JSON via /api/goals/:id/plan (plan field).
 */
export function buildTemplatePlan(goal, { verifyCommands = [] } = {}) {
  const title = String(goal.title || '').trim();
  const brief = String(goal.brief || goal.description || '').trim();
  const defaults = [...new Set(verifyCommands)].filter(Boolean).slice(0, 3);

  const rawSteps = Array.isArray(goal.steps) && goal.steps.length
    ? goal.steps.map((item, index) => typeof item === 'string'
      ? { title: item, spec: index === 0 ? brief || item : item, deps: index > 0 ? [`s${index}`] : [], acceptance: { commands: [] } }
      : item)
    : null;

  let candidate;
  if (rawSteps) {
    candidate = {
      steps: rawSteps.map((step, index) => ({
        ...step,
        deps: step.deps || (index > 0 ? [`s${index}`] : []),
        acceptance: step.acceptance?.commands?.length || step.acceptance?.manualGate
          ? step.acceptance
          : defaults.length
            ? { commands: defaults }
            : { manualGate: true },
      })),
      openQuestions: goal.openQuestions || [],
    };
  } else {
    const checkCommands = defaults.length ? defaults : ['node --version'];
    const l3 = goal.policy?.riskTier === 'L3';
    candidate = {
      steps: [
        {
          id: 's1', title: '梳理现状与改动方案', risk: 'low', isolation: l3 ? 'worktree' : 'shared',
          spec: `阅读与「${title}」相关的代码与测试，明确改动文件与方案，不修改业务文件。${brief ? `目标背景：${brief}` : ''}`,
          acceptance: l3 ? { commands: checkCommands } : { manualGate: true },
          estimateUsd: 0.3,
        },
        {
          id: 's2', title, risk: goal.constraints?.risk === 'high' ? 'medium' : 'low', isolation: 'worktree',
          spec: `${title}。${brief ? `约束与背景：${brief}` : ''} 修改后自行运行相关检查。`,
          deps: ['s1'], acceptance: { commands: checkCommands }, estimateUsd: 1.0,
        },
        {
          id: 's3', title: '回归验证与结果整理', risk: 'low', isolation: l3 ? 'worktree' : 'shared',
          spec: `核对「${title}」的实现与验收标准，运行回归检查并整理结果。`,
          deps: ['s2'], acceptance: { commands: checkCommands }, estimateUsd: 0.4,
        },
      ],
      openQuestions: [],
    };
  }
  const plan = normalizePlan(candidate);
  // For manual-gate steps (analysis) without machine commands, keep manualGate=true.
  return plan;
}
