import { apiFetch, getToken } from '../api.js';
import {
  GOAL_STATUS, RUN_STATUS, STEP_STATUS,
  statusInfo, escHtml, formatTime, formatDuration, formatUsd,
  currentPlan, runProgress, goalActions, runActions,
  decisionKindLabel, stepVerificationSummary,
  buildGoalPayload, buildPlanRequest, buildDecisionAnswerPayload,
  plannerProviderLabel, pickDefaultProjectPath, autoReplanLabel,
  RISK_TIER_OPTIONS, integrationSummary,
  buildPlanStreamRequest, parseNdjsonChunk, streamProgressText,
} from './logic.js';

const POLL_MS = 3500;
const BADGE_POLL_MS = 12000;

let initialized = false;

function badge(label, tone = 'muted') {
  return `<span class="au-badge is-${escHtml(tone)}">${escHtml(label)}</span>`;
}

function shortPath(value) {
  const text = String(value || '').replace(/[\\/]+$/, '');
  return text.split(/[\\/]/).pop() || text || '未指定工程';
}

const AU_EMPTY_ICONS = {
  inbox: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 13.5 6.3 5.6A2 2 0 0 1 8.2 4h7.6a2 2 0 0 1 1.9 1.6L20 13.5v3.1a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-3.1Z"></path><path d="M4 13.5h4.2l1.1 2h5.4l1.1-2H20"></path></svg>',
  archive: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.2"></circle><path d="M12 7.6V12l2.9 1.8"></path></svg>',
  target: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="7.8"></circle><circle cx="12" cy="12" r="3.2"></circle><path d="M12 2.8v2.4M12 18.8v2.4M2.8 12h2.4M18.8 12h2.4"></path></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="m20 20-3.2-3.2"></path></svg>',
};

function emptyState({ icon = 'target', title = '', text = '', compact = false, action = '' } = {}) {
  return `<div class="au-empty${compact ? ' au-empty-compact' : ''}">
    <span class="au-empty-icon" aria-hidden="true">${AU_EMPTY_ICONS[icon] || AU_EMPTY_ICONS.target}</span>
    ${title ? `<strong class="au-empty-title">${escHtml(title)}</strong>` : ''}
    ${text ? `<span class="au-empty-text">${escHtml(text)}</span>` : ''}
    ${action}
  </div>`;
}

function newGoalForm(projectPath = '') {
  return {
    title: '', projectPath, brief: '', budgetUsd: '', forbiddenPaths: '',
    maxParallel: '2', maxAttempts: '3', riskTier: 'L1', autoReplan: 'off', maxReplans: '2',
    integrationEnabled: false, integrationBranch: '', integrationBase: 'main', integrationOpenPr: false,
  };
}

function decisionDraftFor(drafts, decision) {
  const existing = drafts[decision.id];
  if (existing) return existing;
  const fallback = decision.recommended || decision.options?.[0]?.id || '';
  return { optionId: fallback, text: '' };
}

function renderPlanSteps(steps = []) {
  if (!steps.length) return '<div class="au-empty">暂无步骤</div>';
  return `<div class="au-step-list">${steps.map((step) => {
    const acceptance = step.acceptance || { commands: [] };
    const checks = acceptance.commands?.length
      ? acceptance.commands.map((cmd) => `<span class="au-code">${escHtml(cmd)}</span>`).join(' ')
      : (acceptance.manualGate ? '<span class="au-badge is-warning">人工验收</span>' : '未指定');
    const scope = step.scope?.paths?.length ? step.scope.paths.join(', ') : '整个工程（未限制）';
    return `<div class="au-step-card">
      <div class="au-step-head">
        <span class="au-step-id">${escHtml(step.id)}</span>
        <span class="au-step-title">${escHtml(step.title)}</span>
        ${badge(`风险 ${step.risk || 'low'}`, step.risk === 'high' ? 'danger' : step.risk === 'medium' ? 'warning' : 'muted')}
        ${badge(step.isolation === 'worktree' ? '独立 Worktree' : '共享目录', 'muted')}
        ${step.estimateUsd ? `<span class="au-muted">预估 ${formatUsd(step.estimateUsd)}</span>` : ''}
      </div>
      <div class="au-step-spec">${escHtml(step.spec || step.title)}</div>
      <div class="au-step-meta">
        <span>依赖：${escHtml(step.deps?.length ? step.deps.join(', ') : '无')}</span>
        <span>范围：${escHtml(scope)}</span>
      </div>
      <div class="au-step-meta" style="margin-top:4px">验收：${checks}</div>
    </div>`;
  }).join('')}</div>`;
}

export function initAutonomyPanel() {
  if (initialized || typeof document === 'undefined') return;
  initialized = true;

  // ---- Topbar launcher & open-decision badge ----
  const launchBtn = document.createElement('button');
  launchBtn.id = 'autonomy-topbar-btn';
  launchBtn.type = 'button';
  launchBtn.className = 'btn btn-ghost autonomy-topbar-btn';
  launchBtn.title = '自主目标编排与决策收件箱（审批计划、回答 Agent 升级提问）';
  launchBtn.setAttribute('aria-label', '目标 / 决策：打开自主目标与决策收件箱');
  launchBtn.setAttribute('aria-haspopup', 'dialog');
  launchBtn.innerHTML = '<span>目标 / 决策</span><span class="autonomy-badge" id="autonomy-decision-badge" hidden></span>';
  const anchor = document.getElementById('new-pane-btn');
  if (anchor?.parentNode) anchor.parentNode.insertBefore(launchBtn, anchor);
  else document.querySelector('.topbar')?.appendChild(launchBtn);

  let lastOpenDecisionCount = 0;
  let badgeSeq = 0;
  async function refreshBadge() {
    const seq = ++badgeSeq;
    try {
      const data = await apiFetch('/api/decisions?status=open', { timeoutMs: 15000 });
      if (seq !== badgeSeq) return;
      const count = Array.isArray(data?.decisions) ? data.decisions.length : 0;
      lastOpenDecisionCount = count;
      const badgeEl = launchBtn.querySelector('#autonomy-decision-badge');
      if (badgeEl) {
        badgeEl.textContent = count > 99 ? '99+' : String(count);
        badgeEl.hidden = count === 0;
      }
    } catch {
      // Server may still be starting or token not ready yet; keep last badge state.
    }
  }
  setInterval(() => {
    if (document.visibilityState !== 'hidden') refreshBadge();
  }, BADGE_POLL_MS).unref?.();
  refreshBadge();

  // ---- Modal state ----
  let root = null;
  let modalEl = null;
  let bodyEl = null;
  let bannerEl = null;
  let previousFocus = null;
  let pollTimer = null;
  let loadGeneration = 0;
  let openSeq = 0;
  let dirtySinceEdit = false;
  let activePlanStream = null;
  let streamTickTimer = null;

  const state = {
    tab: 'goals',
    goals: [],
    runs: [],
    decisions: [],
    plannerStatus: null,
    defaultProvider: 'workbuddy',
    defaultCwd: '',
    selectedGoalId: '',
    showNewGoal: false,
    decisionFilter: 'open',
    goalSearch: '',
    goalForm: newGoalForm(),
    planStream: null,
    planForms: {},
    decisionDrafts: {},
    busyLabel: '',
    errorText: '',
    noticeText: '',
  };

  const planFormFor = (goal) => {
    if (!state.planForms[goal.id]) {
      state.planForms[goal.id] = {
        provider: state.defaultProvider || 'workbuddy',
        timeoutSec: '180',
        maxRetries: '1',
        model: '',
        fallbackToTemplate: false,
      };
    }
    return state.planForms[goal.id];
  };

  function setError(text) {
    state.errorText = text || '';
    state.noticeText = '';
  }

  function renderBanner() {
    if (!bannerEl) return;
    if (state.busyLabel) {
      bannerEl.className = 'au-banner';
      bannerEl.textContent = `正在处理：${state.busyLabel}（请勿重复点击）…`;
      bannerEl.hidden = false;
    } else if (state.errorText) {
      bannerEl.className = 'au-banner is-error';
      bannerEl.textContent = state.errorText;
      bannerEl.hidden = false;
    } else if (state.noticeText) {
      bannerEl.className = 'au-banner';
      bannerEl.textContent = state.noticeText;
      bannerEl.hidden = false;
    } else {
      bannerEl.hidden = true;
      bannerEl.textContent = '';
    }
  }

  function openDecisionsCount() {
    return state.decisions.filter((item) => item.status === 'open').length;
  }

  function renderTabs() {
    if (!modalEl) return;
    const inboxCount = openDecisionsCount();
    const openBtn = modalEl.querySelector('[data-au-tab="inbox"]');
    const goalsBtn = modalEl.querySelector('[data-au-tab="goals"]');
    if (openBtn) {
      openBtn.classList.toggle('is-active', state.tab === 'inbox');
      openBtn.setAttribute('aria-selected', String(state.tab === 'inbox'));
      openBtn.innerHTML = `决策收件箱${inboxCount ? `<span class="au-count-pill">${inboxCount}</span>` : ''}`;
    }
    if (goalsBtn) {
      goalsBtn.classList.toggle('is-active', state.tab === 'goals');
      goalsBtn.setAttribute('aria-selected', String(state.tab === 'goals'));
    }
  }

  function renderInbox() {
    bodyEl.className = 'autonomy-body is-scroll';
    const filter = state.decisionFilter;
    const items = state.decisions.filter((d) => !filter || d.status === filter);
    const inboxEmpty = filter === 'open'
      ? emptyState({ icon: 'inbox', title: '太棒了，当前没有等待你处理的 Agent 决策。', text: '新决策出现时会自动显示在这里。' })
      : emptyState({ icon: 'archive', title: '暂无决策记录。' });
    const options = [
      `<option value="open"${filter === 'open' ? ' selected' : ''}>待处理</option>`,
      `<option value="answered"${filter === 'answered' ? ' selected' : ''}>已处理</option>`,
      `<option value=""${filter === '' ? ' selected' : ''}>全部</option>`,
    ].join('');

    const cards = items.length ? items.map((decision) => {
      const isOpen = decision.status === 'open';
      const draft = decisionDraftFor(state.decisionDrafts, decision);
      const answeredLabel = decision.options?.find((o) => o.id === decision.answer?.optionId)?.label || decision.answer?.optionId || '';
      const run = state.runs.find((r) => r.id === decision.runId);
      const replanStepsHtml = decision.kind === 'plan_replan' && Array.isArray(decision.payload?.steps) && decision.payload.steps.length
        ? `<div class="au-replan-steps"><div class="au-dim" style="margin:8px 0 4px">拟应用的新增/替换步骤（已完成与运行中的步骤保持不变）</div>${renderPlanSteps(decision.payload.steps)}</div>`
        : '';
      const radioHtml = isOpen
        ? `<div role="radiogroup" aria-label="选择处理方案">${(decision.options || []).map((option) => {
            const checked = option.id === draft.optionId || (!draft.optionId && option.id === decision.recommended);
            return `<label class="au-option">
              <input type="radio" name="au-opt-${escHtml(decision.id)}" value="${escHtml(option.id)}" data-decision-option="${escHtml(decision.id)}"${checked ? ' checked' : ''} />
              <span>${escHtml(option.label)}${option.id === decision.recommended ? ' <span class="au-option-recommended">（推荐）</span>' : ''}</span>
            </label>`;
          }).join('')}</div>
          <div class="au-answer-box">
            <textarea class="text-input" data-decision-text="${escHtml(decision.id)}" placeholder="补充说明（可选；选择重试/退回时会随指令传给重新执行的 Agent）" aria-label="决策补充说明">${escHtml(draft.text)}</textarea>
          </div>
          <div class="au-actions" style="margin-top:8px">
            <button class="btn btn-primary" type="button" data-au-answer="${escHtml(decision.id)}"${state.busyLabel ? ' disabled' : ''}>提交决定</button>
          </div>`
        : `<div class="au-dim">处理结果：<strong>${escHtml(answeredLabel || '—')}</strong>${decision.answer?.text ? ` · ${escHtml(decision.answer.text)}` : ''}</div>
           <div class="au-muted">处理时间：${formatTime(decision.answer?.at)}</div>`;

      return `<section class="au-decision-card${isOpen ? '' : ' is-answered'}">
        <div class="au-decision-meta">
          <div class="au-actions">
            ${badge(decisionKindLabel(decision), 'accent')}
            ${badge(isOpen ? '待处理' : '已处理', isOpen ? 'warning' : 'muted')}
            <span class="au-muted">${formatTime(decision.createdAt)}</span>
          </div>
          ${run ? `<button class="btn btn-mini" type="button" data-au-jump-run="${escHtml(run.id)}">查看所属运行：${escHtml(run.title.slice(0, 24))}</button>` : ''}
        </div>
        <div style="font-weight:600;font-size:14px;color:var(--text)">${escHtml(decision.title)}</div>
        ${decision.detail ? `<div class="au-decision-detail">${escHtml(decision.detail)}</div>` : ''}
        ${replanStepsHtml}
        ${radioHtml}
      </section>`;
    }).join('') : inboxEmpty;

    bodyEl.innerHTML = `
      <div class="au-toolbar">
        <label class="au-dim" for="au-decision-filter">显示</label>
        <select class="text-input" id="au-decision-filter">${options}</select>
        <span class="au-muted">共 ${items.length} 条 · 页面每 ${POLL_MS / 1000} 秒自动刷新（输入时暂停覆盖）</span>
        <span class="au-spacer"></span>
        <button class="btn btn-mini" type="button" data-au-refresh>立即刷新</button>
      </div>
      ${cards}`;
  }

  function renderNewGoalForm() {
    const f = state.goalForm;
    const val = (key) => escHtml(f[key]);
    return `<div class="au-section">
      <div class="au-section-head">
        <h3>新建自主目标</h3>
        <button class="btn btn-ghost btn-mini" type="button" data-au-cancel-new>收起</button>
      </div>
      <div class="au-form-grid">
        <label class="au-field is-wide">目标标题（必填）
          <input class="text-input" data-goal-field="title" maxlength="200" placeholder="例如：给 MCP 工具补齐参数说明并通过全部测试" value="${val('title')}" />
        </label>
        <label class="au-field is-wide">背景与约束说明
          <textarea class="text-input" rows="3" data-goal-field="brief" placeholder="补充业务背景、希望遵循的规范、完成标准等，供规划器生成更准确的 DAG 步骤">${val('brief')}</textarea>
        </label>
        <label class="au-field is-wide">工程绝对路径（必填）
          <input class="text-input" data-goal-field="projectPath" placeholder="/path/to/project 或 D:/path/to/project" value="${val('projectPath')}" />
        </label>
        <label class="au-field">预算上限 USD（0 为不限）
          <input class="text-input" type="number" min="0" step="0.5" data-goal-field="budgetUsd" value="${val('budgetUsd')}" />
        </label>
        <label class="au-field">禁改路径（逗号分隔，可选）
          <input class="text-input" data-goal-field="forbiddenPaths" placeholder="secrets/, src/legacy" value="${val('forbiddenPaths')}" />
        </label>
        <label class="au-field">最大并行步骤数（1–6）
          <input class="text-input" type="number" min="1" max="6" data-goal-field="maxParallel" value="${val('maxParallel')}" />
        </label>
        <label class="au-field">失败最大尝试次数（1–10）
          <input class="text-input" type="number" min="1" max="10" data-goal-field="maxAttempts" value="${val('maxAttempts')}" />
        </label>
        <label class="au-field">风险分级与自主等级
          <select class="text-input" data-goal-field="riskTier">
            ${RISK_TIER_OPTIONS.map((item) => `<option value="${item.value}"${f.riskTier === item.value ? ' selected' : ''}>${escHtml(item.label)}</option>`).join('')}
          </select>
        </label>
        ${f.riskTier === 'L3' ? `<div class="au-field is-wide">
          <div class="au-field-inline" style="margin:0">
            <label><input type="checkbox" data-goal-field="integrationEnabled"${f.integrationEnabled ? ' checked' : ''} /> 允许 L3 把已完成步骤的 worktree 在本地合并到集成分支（仅本地，不推送远端）</label>
          </div>
          <div class="au-plan-options">
            <label class="au-field">集成分支名（必填）
              <input class="text-input" data-goal-field="integrationBranch" maxlength="100" placeholder="agentsplit/integration" value="${val('integrationBranch')}" />
            </label>
            <label class="au-field">基线分支（合并前对齐）
              <input class="text-input" data-goal-field="integrationBase" maxlength="100" placeholder="main" value="${val('integrationBase')}" />
            </label>
            <div class="au-field">合并后创建 PR
              <label class="au-field-inline" style="margin:0"><input type="checkbox" data-goal-field="integrationOpenPr"${f.integrationOpenPr ? ' checked' : ''}${f.integrationEnabled ? '' : ' disabled'} /> 推送远端并创建 PR（不可逆外部动作，默认关闭）</label>
            </div>
          </div>
          ${f.integrationEnabled ? '<div class="au-dim">L3 只在步骤 worktree 内做本地合并；冲突或验证失败仍会升级为人工决策。</div>' : '<div class="au-badge is-warning">L3 需要先勾选上面的合并授权，并填写集成分支名后才能创建目标</div>'}
        </div>` : ''}
        <label class="au-field">失败自动重规划策略
          <select class="text-input" data-goal-field="autoReplan">
            ${['off', 'propose', 'auto'].map((value) => `<option value="${value}"${f.autoReplan === value ? ' selected' : ''}>${escHtml(autoReplanLabel(value))}</option>`).join('')}
          </select>
        </label>
        <label class="au-field">自动重规划次数上限（0–5）
          <input class="text-input" type="number" min="0" max="5" data-goal-field="maxReplans" value="${val('maxReplans')}" />
        </label>
      </div>
      <div class="au-actions" style="margin-top:12px">
        <button class="btn btn-primary" type="button" data-au-create-goal${state.busyLabel ? ' disabled' : ''}>创建目标</button>
        <span class="au-muted">创建后下一步：生成计划 → 审阅并批准 → 自动派发执行</span>
      </div>
    </div>`;
  }

  function renderPlanSection(goal) {
    const acts = goalActions(goal);
    const planEntry = currentPlan(goal);
    const form = planFormFor(goal);
    const plannerStatus = state.plannerStatus || {};
    const disabledAttr = state.busyLabel ? ' disabled' : '';
    const llmAvailable = plannerStatus[form.provider]?.available !== false;

    const plannerControls = acts.canPlan ? `
      <div class="au-plan-options">
        <label class="au-field">无头规划模型（只读 plan 模式）
          <select class="text-input" data-goal-id="${escHtml(goal.id)}" data-plan-field="provider">
            ${['workbuddy', 'zcode'].map((name) => `<option value="${name}"${form.provider === name ? ' selected' : ''}>${escHtml(plannerProviderLabel(name, plannerStatus[name]))}</option>`).join('')}
          </select>
        </label>
        <label class="au-field">单次模型超时（秒，30–600）
          <input class="text-input" type="number" min="30" max="600" data-goal-id="${escHtml(goal.id)}" data-plan-field="timeoutSec" value="${escHtml(form.timeoutSec)}" />
        </label>
        <label class="au-field">校验失败自动修正重试（0–3 次）
          <input class="text-input" type="number" min="0" max="3" data-goal-id="${escHtml(goal.id)}" data-plan-field="maxRetries" value="${escHtml(form.maxRetries)}" />
        </label>
        <label class="au-field">指定模型（可选，仅 WorkBuddy）
          <input class="text-input" data-goal-id="${escHtml(goal.id)}" data-plan-field="model" placeholder="默认使用 CLI 已配置模型" value="${escHtml(form.model)}" />
        </label>
      </div>
      <div class="au-field-inline">
        <label><input type="checkbox" data-goal-id="${escHtml(goal.id)}" data-plan-field="fallbackToTemplate"${form.fallbackToTemplate ? ' checked' : ''} /> AI 规划失败时自动回退到模板计划</label>
        ${!llmAvailable ? `<span class="au-badge is-warning">所选 CLI 未检测到，可切换模型来源或勾选模板回退</span>` : ''}
      </div>` : '';

    let planBody = '<div class="au-empty">尚未生成计划。可选择无头 AI 规划（自动生成 DAG 与验收命令）或模板规划。</div>';
    if (planEntry) {
      const warnings = planEntry.validation?.warnings || [];
      const llmInfo = planEntry.llm
        ? ` · 模型耗时 ${formatDuration(planEntry.llm.durationMs)}（${planEntry.llm.attempts} 次调用）`
        : '';
      planBody = `
        <div class="au-dim" style="margin-bottom:8px">
          计划 v${planEntry.revision} · 规划器：<span class="au-code">${escHtml(planEntry.planner)}</span> · 预估成本 ${formatUsd(planEntry.validation?.estimateUsd || 0)} · ${formatTime(planEntry.createdAt)}${escHtml(llmInfo)}
        </div>
        ${planEntry.llmFallbackReason ? `<div class="au-banner" style="margin:0 0 10px">已回退到模板计划。原因：${escHtml(planEntry.llmFallbackReason)}</div>` : ''}
        ${warnings.length ? `<div class="au-banner" style="margin:0 0 10px">校验提示：${warnings.map(escHtml).join('；')}</div>` : ''}
        ${planEntry.openQuestions?.length ? `<div class="au-banner" style="margin:0 0 10px">规划中提出的待确认问题：<br />${planEntry.openQuestions.map((q) => `· ${escHtml(q)}`).join('<br />')}</div>` : ''}
        ${renderPlanSteps(planEntry.steps)}`;
    }

    return `<div class="au-section">
      <div class="au-section-head">
        <h3>执行计划</h3>
        <div class="au-actions">
          ${acts.canPlan ? `<button class="btn" type="button" data-au-plan="template" data-goal-id="${escHtml(goal.id)}"${disabledAttr}>模板快速规划</button>` : ''}
          ${acts.canPlan ? `<button class="btn btn-primary" type="button" data-au-plan="llm" data-goal-id="${escHtml(goal.id)}"${disabledAttr}>AI 生成 / 重新生成计划</button>` : ''}
          ${acts.canApprove ? `<button class="btn" type="button" data-au-approve="${escHtml(goal.id)}"${disabledAttr}>批准计划</button>` : ''}
          ${acts.canAutoStart ? `<button class="btn" type="button" data-au-start="${escHtml(goal.id)}" data-auto-approve="1"${disabledAttr}>批准并自动开工</button>` : ''}
          ${acts.canStart ? `<button class="btn btn-primary" type="button" data-au-start="${escHtml(goal.id)}" data-auto-approve="0"${disabledAttr}>启动运行</button>` : ''}
        </div>
      </div>
      ${plannerControls}
      ${renderPlanStream(goal.id)}
      ${planBody}
    </div>`;
  }

  function renderRunsSection(goal) {
    const runs = state.runs.filter((run) => run.goalId === goal.id);
    if (!runs.length) {
      return `<div class="au-section"><div class="au-section-head"><h3>运行实例</h3></div><div class="au-muted">暂无运行实例。批准计划后点击「启动运行」即可让编排器自动派发任务。</div></div>`;
    }
    const blocks = runs.map((run) => {
      const info = statusInfo(RUN_STATUS, run.status);
      const progress = runProgress(run);
      const acts = runActions(run);
      const disabledAttr = state.busyLabel ? ' disabled' : '';
      const steps = Object.values(run.steps || {});
      const stepCards = steps.map((step) => {
        const st = statusInfo(STEP_STATUS, step.status);
        const verification = stepVerificationSummary(step);
        return `<div class="au-step-card">
          <div class="au-step-head">
            <span class="au-step-id">${escHtml(step.id)}</span>
            <span class="au-step-title">${escHtml(step.title)}</span>
            ${badge(st.label, st.tone)}
            <span class="au-muted">尝试 ${step.attempts || 0}/${run.policy?.maxAttempts || 3}</span>
            ${step.taskId ? `<span class="au-muted">任务 ${escHtml(String(step.taskId).slice(0, 14))}</span>` : ''}
          </div>
          ${step.summary ? `<div class="au-step-spec">结果：${escHtml(step.summary)}</div>` : ''}
          <div class="au-step-meta"><span>${escHtml(verification.text)}</span></div>
          ${verification.failed?.outputTail ? `<details style="margin-top:4px"><summary class="au-muted" style="cursor:pointer">查看失败输出尾部</summary><div class="au-pre-line">${escHtml(verification.failed.outputTail)}</div></details>` : ''}
        </div>`;
      }).join('');

      const events = (run.events || []).slice(-25).reverse();
      return `<div class="au-step-card" style="margin-bottom:10px;background:var(--surface)">
        <div class="au-step-head" style="justify-content:space-between">
          <div class="au-actions">
            ${badge(info.label, info.tone)}
            <span class="au-dim">完成 ${progress.done}/${progress.total} · 开始于 ${formatTime(run.createdAt)}</span>
          </div>
          <div class="au-actions">
            ${acts.canReconcile ? `<button class="btn btn-mini" type="button" data-au-run-action="reconcile" data-run-id="${escHtml(run.id)}"${disabledAttr}>立即对账</button>` : ''}
            ${acts.canPause ? `<button class="btn btn-mini" type="button" data-au-run-action="pause" data-run-id="${escHtml(run.id)}"${disabledAttr}>暂停</button>` : ''}
            ${acts.canResume ? `<button class="btn btn-mini" type="button" data-au-run-action="resume" data-run-id="${escHtml(run.id)}"${disabledAttr}>恢复</button>` : ''}
            ${acts.canCancel ? `<button class="btn btn-mini" type="button" data-au-run-action="cancel" data-run-id="${escHtml(run.id)}"${disabledAttr}>终止</button>` : ''}
          </div>
        </div>
        <div class="au-progress"><div class="au-progress-bar" style="width:${progress.pct}%"></div></div>
        ${run.context?.length ? `<details style="margin:6px 0"><summary class="au-muted" style="cursor:pointer">共享上下文（${run.context.length} 条，含人工决定）</summary>${run.context.slice(-10).map((note) => `<div class="au-pre-line">${escHtml(note.text)}</div>`).join('')}</details>` : ''}
        ${renderPlanStepsFallback(steps, stepCards)}
        ${!['completed', 'cancelled'].includes(run.status) ? `<div class="au-replan-bar">
          <input class="text-input" data-replan-reason="${escHtml(run.id)}" placeholder="${run.status === 'running' ? '输入调整要求后可手动触发 AI 重规划剩余步骤' : '调整要求/失败原因补充（可选）'}" aria-label="重规划补充说明" />
          <button class="btn btn-mini" type="button" data-au-replan="propose" data-run-id="${escHtml(run.id)}"${disabledAttr}>AI 重规划建议…</button>
          <button class="btn btn-mini" type="button" data-au-replan="auto" data-run-id="${escHtml(run.id)}"${disabledAttr}>AI 重规划并自动执行</button>
        </div>` : ''}
        ${events.length ? `<details style="margin-top:8px"><summary class="au-muted" style="cursor:pointer">事件时间线（最近 ${events.length} 条）</summary><div class="au-events">${events.map((ev) => `<div>[${escHtml(formatTime(ev.at))}] [${escHtml(ev.type)}] ${escHtml(ev.text)}</div>`).join('')}</div></details>` : ''}
      </div>`;
    }).join('');

    return `<div class="au-section"><div class="au-section-head"><h3>运行实例（${runs.length}）</h3></div>${blocks}</div>`;
  }

  function renderPlanStepsFallback(steps, html) {
    return steps.length ? `<div class="au-step-list">${html}</div>` : '<div class="au-muted">无步骤</div>';
  }

  function renderGoals() {
    bodyEl.className = 'autonomy-body';
    const query = state.goalSearch.trim().toLowerCase();
    const filteredGoals = state.goals.filter((goal) => {
      if (!query) return true;
      return `${goal.title} ${goal.brief} ${goal.projectPath}`.toLowerCase().includes(query);
    });
    const selected = state.goals.find((goal) => goal.id === state.selectedGoalId)
      || filteredGoals[0]
      || null;

    const listHtml = filteredGoals.length ? filteredGoals.map((goal) => {
      const st = statusInfo(GOAL_STATUS, goal.status);
      return `<button type="button" class="au-goal-card${selected && goal.id === selected.id ? ' is-selected' : ''}" data-au-select-goal="${escHtml(goal.id)}">
        <div class="au-goal-card-title">${escHtml(goal.title)}</div>
        <div class="au-goal-card-meta">
          ${badge(st.label, st.tone)}
          <span title="${escHtml(goal.projectPath)}">${escHtml(shortPath(goal.projectPath))}</span>
        </div>
      </button>`;
    }).join('') : emptyState({
      icon: state.goals.length ? 'search' : 'target',
      title: state.goals.length ? '没有匹配搜索的目标' : '还没有自主目标',
      compact: true,
    });

    let detailHtml = emptyState({
      icon: 'target',
      title: '尚未选择目标',
      text: '点击左侧「新建目标」创建第一个目标，或从列表选择已有目标。',
      action: '<button class="btn btn-primary" type="button" data-au-new-goal>＋ 新建目标</button>',
    });
    if (selected) {
      const st = statusInfo(GOAL_STATUS, selected.status);
      const validationErrors = selected.lastValidation?.errors || [];
      detailHtml = `
        <div class="au-section">
          <div class="au-section-head">
            <div class="au-actions">
              ${badge(st.label, st.tone)}
              <h3>${escHtml(selected.title)}</h3>
            </div>
            <div class="au-muted">创建于 ${formatTime(selected.createdAt)}</div>
          </div>
          ${selected.brief ? `<div class="au-step-spec" style="white-space:pre-wrap">${escHtml(selected.brief)}</div>` : ''}
          <div class="au-step-meta">
            <span>工程：<span class="au-code">${escHtml(selected.projectPath)}</span></span>
            ${selected.constraints?.budgetUsd ? `<span>预算 ${formatUsd(selected.constraints.budgetUsd)}</span>` : ''}
            <span>并行上限 ${selected.policy?.maxParallel || 2} · 重试上限 ${selected.policy?.maxAttempts || 3}</span>
            <span>自主等级 ${escHtml(selected.policy?.riskTier || 'L1')}</span>
            ${integrationSummary(selected.policy) ? `<span>集成：${escHtml(integrationSummary(selected.policy))}</span>` : ''}
            <span>自动重规划：${escHtml(autoReplanLabel(selected.policy?.autoReplan))}${selected.policy?.autoReplan && selected.policy.autoReplan !== 'off' ? `（最多 ${selected.policy.maxReplans ?? 2} 次）` : ''}</span>
            ${selected.constraints?.forbiddenPaths?.length ? `<span>禁改：${escHtml(selected.constraints.forbiddenPaths.join(', '))}</span>` : ''}
          </div>
        </div>
        ${validationErrors.length ? `<div class="au-banner is-error" style="margin:0 0 12px">上次计划校验未通过：<br />${validationErrors.map((item) => escHtml(item.message || item)).join('<br />')}</div>` : ''}
        ${renderPlanSection(selected)}
        ${renderRunsSection(selected)}`;
    }

    bodyEl.innerHTML = `
      <div class="au-toolbar">
        <button class="btn btn-primary" type="button" data-au-new-goal${state.busyLabel ? ' disabled' : ''}>＋ 新建目标</button>
        <input class="text-input" id="au-goal-search" type="search" placeholder="搜索目标标题或路径…" value="${escHtml(state.goalSearch)}" aria-label="搜索目标" style="max-width:280px" />
        <span class="au-spacer"></span>
        <span class="au-muted">共 ${state.goals.length} 个目标 · 自动刷新</span>
      </div>
      <div class="au-split">
        <div class="au-goal-list">${listHtml}</div>
        <div class="au-goal-detail">${state.showNewGoal ? renderNewGoalForm() : detailHtml}</div>
      </div>`;
  }

  function renderAll() {
    if (!modalEl) return;
    renderTabs();
    renderBanner();
    if (state.tab === 'inbox') renderInbox();
    else renderGoals();
  }

  async function loadData({ forceRender = false } = {}) {
    const generation = ++loadGeneration;
    try {
      const [goalsRes, runsRes, decisionsRes] = await Promise.all([
        apiFetch('/api/goals'),
        apiFetch('/api/runs'),
        apiFetch('/api/decisions'),
      ]);
      // A slower earlier poll must not overwrite state from a newer load/mutation.
      if (generation !== loadGeneration) return;
      state.goals = goalsRes?.goals || [];
      state.runs = runsRes?.runs || [];
      state.decisions = decisionsRes?.decisions || [];
      if (!forceRender && (dirtySinceEdit || modalEl?.querySelector('input:focus, textarea:focus, select:focus'))) {
        return;
      }
      renderAll();
    } catch (error) {
      if (generation !== loadGeneration) return;
      if (modalEl) setError(`读取数据失败：${error?.message || error}`);
      renderBanner();
    }
  }

  async function runBusy(label, task, successText = '') {
    if (state.busyLabel) return;
    state.busyLabel = label;
    setError('');
    renderBanner();
    try {
      await task();
      if (successText) state.noticeText = successText;
      await refreshBadge();
      await loadData({ forceRender: true });
      if (successText) state.noticeText = successText;
    } catch (error) {
      if (error?.code === 'ABORTED') {
        state.errorText = '';
        state.noticeText = '已取消';
      } else {
        setError(`${error?.message || '操作失败'}${error?.code ? `（${error.code}）` : ''}`);
      }
    } finally {
      state.busyLabel = '';
      dirtySinceEdit = false;
      renderBanner();
      renderAll();
    }
  }

  // ---- Live LLM planning stream (POST /api/goals/:id/plan-stream, NDJSON) ----
  function streamStatusText(stream) {
    const elapsed = Math.max(0, Math.round((Date.now() - stream.startedAt) / 1000));
    const tail = `已用 ${elapsed}s · ${stream.lines.length} 条实时输出`;
    if (stream.status === 'running') return `正在调用无头模型规划（${stream.label || '实时输出'}）：${tail}`;
    if (stream.status === 'cancelled') return `已取消（${tail}）`;
    if (stream.status === 'error') return `规划失败：${stream.error || '未知错误'}（${tail}）`;
    if (stream.status === 'done') return `规划完成：${stream.summary || '已生成计划'}（${tail}）`;
    return tail;
  }

  function updateStreamStatus() {
    const stream = state.planStream;
    const el = modalEl?.querySelector('[data-au-stream-status]');
    if (stream && el) el.textContent = streamStatusText(stream);
  }

  function startStreamTicker() {
    stopStreamTicker();
    streamTickTimer = setInterval(() => updateStreamStatus(), 1000);
    streamTickTimer.unref?.();
  }

  function stopStreamTicker() {
    clearInterval(streamTickTimer);
    streamTickTimer = null;
  }

  function renderPlanStream(goalId) {
    const stream = state.planStream;
    if (!stream || stream.goalId !== goalId) return '';
    const tone = stream.status === 'running' ? 'accent' : stream.status === 'error' ? 'danger' : stream.status === 'cancelled' ? 'muted' : 'success';
    const statusLabel = { running: '进行中', error: '失败', cancelled: '已取消', done: '已完成' }[stream.status] || stream.status;
    return `<div class="au-step-card" style="margin:10px 0;background:var(--surface)">
      <div class="au-step-head" style="justify-content:space-between">
        <div class="au-actions">
          <span class="au-step-title">AI 规划实时输出</span>
          ${badge(statusLabel, tone)}
        </div>
        <span class="au-actions">
          ${stream.status === 'running' ? '<button class="btn btn-mini" type="button" data-au-plan-cancel>取消规划</button>' : ''}
        </span>
      </div>
      <div class="au-muted" data-au-stream-status>${escHtml(streamStatusText(stream))}</div>
      <div class="au-events" data-au-stream-log style="max-height:240px">${stream.lines.map((line) => `<div>${escHtml(line)}</div>`).join('')}</div>
      ${!stream.lines.length ? '<div class="au-dim">模型尚未输出，可继续等待或取消。</div>' : ''}
    </div>`;
  }

  function appendStreamLine(text) {
    const stream = state.planStream;
    if (!stream || !text) return;
    stream.lines.push(text);
    if (stream.lines.length > 200) stream.lines.splice(0, stream.lines.length - 200);
    const log = modalEl?.querySelector('[data-au-stream-log]');
    if (!log) return;
    const line = document.createElement('div');
    line.textContent = text;
    log.appendChild(line);
    while (log.childElementCount > 200) log.removeChild(log.firstElementChild);
    log.scrollTop = log.scrollHeight;
    updateStreamStatus();
  }

  /** Feed parsed NDJSON events; returns { data } | { error, code } | null. */
  function streamOutcomeFrom(events) {
    for (const event of events) {
      if (!event) continue;
      if (event.type === 'progress') { appendStreamLine(streamProgressText(event)); continue; }
      if (event.type === 'result') return { data: event.data };
      if (event.type === 'error') return { error: event.error, code: event.code };
    }
    return null;
  }

  async function planWithLiveStream(goalId, request, label) {
    const controller = new AbortController();
    activePlanStream = { controller, goalId };
    state.planStream = { goalId, status: 'running', lines: [], startedAt: Date.now(), label, error: '', summary: '' };
    startStreamTicker();
    renderAll();
    let timedOut = false;
    const watchdogMs = Math.max(5000, Math.min(10 * 60 * 1000, Number(request.timeoutMs) || 300000));
    const watchdog = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, watchdogMs);
    const planUrl = `/api/goals/${encodeURIComponent(goalId)}/plan`;
    try {
      const token = getToken();
      const response = await fetch(`${planUrl}-stream`, {
        method: 'POST',
        headers: {
          Accept: 'application/x-ndjson, application/json',
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(request.body),
        signal: controller.signal,
        cache: 'no-store',
      });
      if (response.status === 404 || response.status === 405) {
        // Streaming endpoint not wired on this server: keep the feature working.
        state.planStream.summary = '服务端未提供实时流式接口，已改用普通规划请求';
        updateStreamStatus();
        return await apiFetch(planUrl, { method: 'POST', body: request.body, timeoutMs: request.timeoutMs, signal: controller.signal });
      }
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { /* plain-text error body */ }
        const error = new Error(data?.error || text.slice(0, 300) || `规划请求失败（HTTP ${response.status}）`);
        error.code = data?.code;
        error.status = response.status;
        throw error;
      }
      const contentType = String(response.headers.get('content-type') || '');
      if (contentType.includes('application/json')) {
        const data = await response.json();
        state.planStream.summary = '已生成计划';
        updateStreamStatus();
        return data;
      }
      const reader = response.body?.getReader?.();
      if (!reader) {
        const outcome = streamOutcomeFrom(parseNdjsonChunk(`${await response.text()}\n`, '').events);
        if (!outcome) throw new Error('规划流未返回结果（可重试或改用模板规划）');
        if (outcome.error !== undefined) throw Object.assign(new Error(String(outcome.error || '模型规划失败')), { code: outcome.code });
        state.planStream.summary = '已生成计划';
        updateStreamStatus();
        return outcome.data;
      }
      const decoder = new TextDecoder();
      let buffer = '';
      let outcome = null;
      while (!outcome) {
        const chunk = await reader.read();
        if (chunk.done) break;
        const parsed = parseNdjsonChunk(buffer, decoder.decode(chunk.value, { stream: true }));
        buffer = parsed.rest;
        outcome = streamOutcomeFrom(parsed.events);
      }
      if (!outcome && buffer.trim()) outcome = streamOutcomeFrom(parseNdjsonChunk(`${buffer}\n`, '').events);
      if (!outcome) throw new Error('规划流意外结束，未收到结果（可重试或改用模板规划）');
      if (outcome.error !== undefined) {
        throw Object.assign(new Error(String(outcome.error || '模型规划失败').slice(0, 500)), { code: outcome.code });
      }
      state.planStream.summary = '已生成计划';
      updateStreamStatus();
      return outcome.data;
    } catch (error) {
      const stream = state.planStream;
      if (stream) {
        if (controller.signal.aborted) {
          stream.status = timedOut ? 'error' : 'cancelled';
          stream.error = timedOut ? '本地等待超时，已停止规划' : '已取消';
        } else {
          stream.status = 'error';
          stream.error = String(error?.message || error).slice(0, 300);
        }
        updateStreamStatus();
      }
      if (timedOut) throw Object.assign(new Error('本地等待规划结果超时，请稍后重试'), { code: 'TIMEOUT' });
      if (controller.signal.aborted) throw Object.assign(new Error('规划已取消'), { code: 'ABORTED' });
      throw error;
    } finally {
      clearTimeout(watchdog);
      stopStreamTicker();
      activePlanStream = null;
    }
  }

  // ---- Event handlers ----
  async function handleClick(event) {
    const target = event.target.closest('button');
    if (!target || !modalEl.contains(target)) {
      if (event.target === root) close();
      return;
    }
    if (target.matches('[data-au-close], [data-modal-close]')) { close(); return; }

    if (target.matches('[data-au-plan-cancel]')) {
      if (state.planStream && state.planStream.status === 'running') {
        state.planStream.status = 'cancelled';
        updateStreamStatus();
      }
      activePlanStream?.controller?.abort();
      return;
    }

    const tabBtn = target.closest('[data-au-tab]');
    if (tabBtn) {
      state.tab = tabBtn.dataset.auTab;
      dirtySinceEdit = false;
      renderAll();
      return;
    }

    if (target.matches('[data-au-refresh]')) {
      dirtySinceEdit = false;
      state.noticeText = '已刷新';
      await loadData({ forceRender: true });
      setTimeout(() => { state.noticeText = ''; renderBanner(); }, 1500);
      return;
    }

    if (target.matches('[data-au-new-goal]')) {
      state.showNewGoal = true;
      if (!state.goalForm.projectPath) state.goalForm.projectPath = state.defaultCwd;
      renderAll();
      modalEl.querySelector('[data-goal-field="title"]')?.focus();
      return;
    }

    if (target.matches('[data-au-cancel-new]')) {
      state.showNewGoal = false;
      renderAll();
      return;
    }

    const selectGoal = target.dataset.auSelectGoal;
    if (selectGoal) {
      state.selectedGoalId = selectGoal;
      dirtySinceEdit = false;
      renderAll();
      return;
    }

    const jumpRunId = target.dataset.auJumpRun;
    if (jumpRunId) {
      const run = state.runs.find((r) => r.id === jumpRunId);
      if (run) {
        state.selectedGoalId = run.goalId;
        state.showNewGoal = false;
        state.tab = 'goals';
        renderAll();
      }
      return;
    }

    if (target.matches('[data-au-create-goal]')) {
      await runBusy('创建目标', async () => {
        const payload = buildGoalPayload(state.goalForm);
        const created = await apiFetch('/api/goals', { method: 'POST', body: payload });
        state.goalForm = newGoalForm(state.goalForm.projectPath);
        state.showNewGoal = false;
        state.selectedGoalId = created?.id || '';
      }, '目标已创建，接下来生成执行计划');
      return;
    }

    const planMode = target.dataset.auPlan;
    if (planMode && target.dataset.goalId) {
      const goalId = target.dataset.goalId;
      const form = planFormFor({ id: goalId });
      if (planMode === 'llm') {
        const request = buildPlanStreamRequest({
          provider: form.provider,
          timeoutMs: Number(form.timeoutSec) * 1000,
          maxRetries: Number(form.maxRetries),
          model: form.model,
          fallbackToTemplate: form.fallbackToTemplate,
        });
        await runBusy(`AI 模型规划中（实时输出，单次超时 ${Math.round(Number(form.timeoutSec || 180))}s）`, async () => {
          await planWithLiveStream(goalId, request, `${form.provider} · 单次超时 ${Math.round(Number(form.timeoutSec || 180))}s`);
        }, 'AI 计划已生成并通过校验，请审阅后批准');
        return;
      }
      const request = buildPlanRequest({ mode: 'template' });
      await runBusy('模板规划', async () => {
        await apiFetch(`/api/goals/${encodeURIComponent(goalId)}/plan`, { method: 'POST', body: request.body, timeoutMs: request.timeoutMs });
      }, '模板计划已生成，请审阅后批准');
      return;
    }

    const approveId = target.dataset.auApprove;
    if (approveId) {
      await runBusy('批准计划并创建看板任务', async () => {
        await apiFetch(`/api/goals/${encodeURIComponent(approveId)}/plan/approve`, { method: 'POST', body: {}, timeoutMs: 120000 });
      }, '计划已批准，任务已同步到任务看板');
      return;
    }

    const startId = target.dataset.auStart;
    if (startId) {
      const autoApprove = target.dataset.autoApprove === '1';
      await runBusy('启动自主运行', async () => {
        await apiFetch(`/api/goals/${encodeURIComponent(startId)}/runs`, {
          method: 'POST', body: { autoApprove }, timeoutMs: 120000,
        });
      }, '运行已启动，编排器将按依赖自动派发任务');
      return;
    }

    const runAction = target.dataset.auRunAction;
    if (runAction && target.dataset.runId) {
      const labels = { pause: '暂停运行', resume: '恢复运行', cancel: '终止运行', reconcile: '立即对账' };
      await runBusy(labels[runAction] || runAction, async () => {
        await apiFetch(`/api/runs/${encodeURIComponent(target.dataset.runId)}/${runAction}`, { method: 'POST', body: {}, timeoutMs: 120000 });
      }, runAction === 'cancel' ? '运行已终止（不会强杀正在运行的 Agent 进程）' : '操作已完成');
      return;
    }

    const replanMode = target.dataset.auReplan;
    if ((replanMode === 'propose' || replanMode === 'auto') && target.dataset.runId) {
      const runId = target.dataset.runId;
      const safeId = runId.replace(/[^A-Za-z0-9_-]/g, '');
      const reason = modalEl.querySelector(`[data-replan-reason="${safeId}"]`)?.value || '';
      await runBusy('AI 正在重新规划剩余步骤（可能需要 1–4 分钟）', async () => {
        await apiFetch(`/api/runs/${encodeURIComponent(runId)}/replan`, { method: 'POST', body: { reason, mode: replanMode }, timeoutMs: 300000 });
        if (replanMode === 'propose') state.tab = 'inbox';
      }, replanMode === 'propose' ? '重规划建议已生成，请在「决策收件箱」审阅批准' : '已应用重规划并继续执行');
      return;
    }

    const answerId = target.dataset.auAnswer;
    if (answerId) {
      const draft = state.decisionDrafts[answerId] || {};
      if (!draft.optionId) { setError('请选择处理方案'); renderBanner(); return; }
      await runBusy('提交决策并恢复编排', async () => {
        await apiFetch(`/api/decisions/${encodeURIComponent(answerId)}/answer`, {
          method: 'POST', body: buildDecisionAnswerPayload(draft.optionId, draft.text), timeoutMs: 180000,
        });
        delete state.decisionDrafts[answerId];
      }, '决策已提交，编排器将继续执行');
    }
  }

  function handleInput(event) {
    if (!modalEl.contains(event.target)) return;
    if (event.target.matches('[data-goal-field], [data-plan-field], [data-decision-text], #au-goal-search')) {
      dirtySinceEdit = true;
    }
    // Sync lightweight text state without re-rendering focused input.
    if (event.target.matches('[data-goal-field]')) {
      state.goalForm[event.target.dataset.goalField] = event.target.type === 'checkbox' ? event.target.checked : event.target.value;
    } else if (event.target.matches('[data-plan-field]')) {
      planFormFor({ id: event.target.dataset.goalId })[event.target.dataset.planField] = event.target.type === 'checkbox' ? event.target.checked : event.target.value;
    } else if (event.target.matches('[data-decision-text]')) {
      const id = event.target.dataset.decisionText;
      const draft = state.decisionDrafts[id] || { optionId: '', text: '' };
      state.decisionDrafts[id] = { ...draft, text: event.target.value };
    }
  }

  function handleChange(event) {
    if (!modalEl.contains(event.target)) return;
    if (event.target.id === 'au-decision-filter') {
      state.decisionFilter = event.target.value;
      dirtySinceEdit = false;
      renderAll();
      return;
    }
    if (event.target.matches('[data-plan-field]')) {
      const el = event.target;
      planFormFor({ id: el.dataset.goalId })[el.dataset.planField] = el.type === 'checkbox' ? el.checked : el.value;
      if (el.dataset.planField === 'provider') renderAll();
      return;
    }
    if (event.target.matches('[data-goal-field]')) {
      const el = event.target;
      state.goalForm[el.dataset.goalField] = el.type === 'checkbox' ? el.checked : el.value;
      if (el.dataset.goalField === 'riskTier' || el.dataset.goalField === 'integrationEnabled') {
        dirtySinceEdit = false;
        renderAll();
      }
    }
    if (event.target.matches('[data-decision-option]') && event.target.checked) {
      const id = event.target.dataset.decisionOption;
      const draft = state.decisionDrafts[id] || { optionId: '', text: '' };
      state.decisionDrafts[id] = { ...draft, optionId: event.target.value };
    }
    if (event.target.matches('#au-goal-search')) {
      state.goalSearch = event.target.value;
      dirtySinceEdit = false;
      renderAll();
    }
  }

  function onKeyDown(event) {
    if (!root) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    // Keep app.js global shortcuts (Ctrl/Cmd/Alt chords) and drawer traps from
    // acting on background panes while our modal is open. Plain typing is untouched.
    if (event.ctrlKey || event.metaKey || event.altKey) {
      const editable = event.target && typeof event.target.closest === 'function'
        && event.target.closest('input, textarea, select, [contenteditable="true"]');
      const key = String(event.key || '').toLowerCase();
      const nativeEdit = Boolean(editable) && (event.ctrlKey || event.metaKey) && !event.altKey
        && ['a', 'c', 'v', 'x', 'z', 'y'].includes(key);
      // Let native copy/paste/undo/select-all run inside form controls while
      // still blocking background global shortcuts.
      if (nativeEdit) {
        event.stopPropagation();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.key !== 'Tab' || !modalEl) return;
    event.stopPropagation();
    const focusables = [...modalEl.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
      .filter((el) => !el.hidden && el.offsetParent !== null);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  async function open(options = {}) {
    if (root) {
      if (options.tab) { state.tab = options.tab; renderAll(); }
      return;
    }
    const myOpen = ++openSeq;
    previousFocus = document.activeElement;
    state.errorText = '';
    state.noticeText = '';
    state.tab = options.tab || (lastOpenDecisionCount > 0 ? 'inbox' : 'goals');

    root = document.createElement('div');
    root.className = 'modal-backdrop autonomy-backdrop';
    root.innerHTML = `
      <div class="modal autonomy-modal" role="dialog" aria-modal="true" aria-labelledby="au-modal-title" tabindex="-1">
        <div class="modal-head">
          <div class="modal-head-main">
            <h2 class="modal-title" id="au-modal-title">自主目标与决策收件箱</h2>
            <p class="modal-sub">AI 无头规划 → 人工审批计划 → 编排器自动派发与验证 → 异常只在此处打扰你</p>
          </div>
          <button class="icon-btn modal-close" type="button" data-au-close aria-label="关闭">✕</button>
        </div>
        <div class="autonomy-tabs" role="tablist" aria-label="自主编排视图">
          <button type="button" class="autonomy-tab" role="tab" data-au-tab="inbox">决策收件箱</button>
          <button type="button" class="autonomy-tab" role="tab" data-au-tab="goals">目标与运行</button>
        </div>
        <div class="au-banner" id="au-banner" hidden></div>
        <div class="autonomy-body" id="au-body"></div>
        <div class="modal-foot">
          <span class="au-muted" id="au-foot-status">自动对账已开启</span>
          <span class="foot-spacer"></span>
          <button class="btn" type="button" data-au-refresh>刷新</button>
          <button class="btn btn-ghost" type="button" data-au-close>关闭</button>
        </div>
      </div>`;
    document.body.appendChild(root);
    modalEl = root.querySelector('.autonomy-modal');
    bodyEl = root.querySelector('#au-body');
    bannerEl = root.querySelector('#au-banner');
    modalEl.addEventListener('click', (e) => { handleClick(e).catch((err) => { setError(err?.message || String(err)); renderBanner(); }); });
    modalEl.addEventListener('input', handleInput);
    modalEl.addEventListener('change', handleChange);
    root.addEventListener('click', (e) => { if (e.target === root) close(); });
    window.addEventListener('keydown', onKeyDown, true);

    modalEl.focus();
    await loadData({ forceRender: true });
    if (myOpen !== openSeq || !root) return;
    try {
      const [plannerStatus, statePayload] = await Promise.all([
        apiFetch('/api/planner/status'),
        apiFetch('/api/state'),
      ]);
      if (myOpen !== openSeq || !root) return;
      state.plannerStatus = plannerStatus?.providers || {};
      state.defaultProvider = plannerStatus?.defaultProvider || 'workbuddy';
      state.defaultCwd = pickDefaultProjectPath(statePayload);
      if (!state.goalForm.projectPath) state.goalForm.projectPath = state.defaultCwd;
      if (modalEl) renderAll();
    } catch {
      // Planner status or state endpoint unavailable; defaults remain usable.
    }
    if (myOpen !== openSeq || !root) return;
    if (!state.decisions.some((d) => d.status === 'open') && !options.tab) {
      state.tab = 'goals';
      if (modalEl) renderAll();
    }
    clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      if (modalEl && document.visibilityState !== 'hidden') loadData();
    }, POLL_MS);
  }

  function close() {
    if (!root) return;
    // Invalidate a still-pending open() so it cannot create a polling timer after close.
    openSeq += 1;
    loadGeneration += 1;
    // Cancel any in-flight live planning stream when the modal closes.
    activePlanStream?.controller?.abort();
    activePlanStream = null;
    stopStreamTicker();
    state.planStream = null;
    clearInterval(pollTimer);
    pollTimer = null;
    window.removeEventListener('keydown', onKeyDown, true);
    root.remove();
    root = null;
    modalEl = null;
    bodyEl = null;
    bannerEl = null;
    dirtySinceEdit = false;
    if (previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus();
    previousFocus = null;
    refreshBadge();
  }

  launchBtn.addEventListener('click', () => open());
  window.addEventListener('agentsplit:open-autonomy', (event) => open(event.detail || {}));
  window.AgentSplitAutonomy = { open, close, refreshBadge };
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => initAutonomyPanel(), { once: true });
  } else {
    initAutonomyPanel();
  }
}
