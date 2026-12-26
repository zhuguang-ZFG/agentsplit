import { openSessionHistory } from './session-history.js';

const number = new Intl.NumberFormat('zh-CN');
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
const fields = ['input', 'output', 'cacheRead', 'cacheWrite', 'reportedUsd', 'estimatedUsd', 'reported', 'estimated', 'events'];
const labels = { model: '模型', tool: '工具', day: '日期', session: '会话' };
const BUDGET_PREFIX = 'agentsplit:usage-budget:';
const BUDGET_THROTTLE_MS = 5 * 60 * 1000;
const budgetChecks = new Map();

function budgetKey(ctx) { return String(ctx.projectKey || ctx.projectPath || ''); }
function readBudget(key) {
  if (!key) return {};
  try {
    const value = JSON.parse(localStorage.getItem(`${BUDGET_PREFIX}${key}`) || '{}');
    return { day: Number.isFinite(value.day) && value.day > 0 ? value.day : null, month: Number.isFinite(value.month) && value.month > 0 ? value.month : null, notified: Array.isArray(value.notified) ? value.notified : [] };
  } catch { return { notified: [] }; }
}
function writeBudget(key, value) {
  try { localStorage.setItem(`${BUDGET_PREFIX}${key}`, JSON.stringify(value)); return true; } catch { return false; }
}
function budgetTotals(data, day, monthMode = false) {
  const month = day.slice(0, 7);
  const totals = { reported: 0, estimated: 0, total: 0, unknown: 0, priced: 0 };
  for (const row of data?.rows || []) {
    if (!row.day || row.day > day || (monthMode ? !row.day.startsWith(month) : row.day !== day)) continue;
    totals.reported += row.reportedUsd;
    totals.estimated += row.estimatedUsd;
    totals.total += row.reportedUsd + row.estimatedUsd;
    totals.priced += row.reported + row.estimated;
    totals.unknown += row.events - row.reported - row.estimated;
  }
  return totals;
}
function budgetPeriods(budget) { return [['day', budget.day, '今日'], ['month', budget.month, '本月']].filter(([, limit]) => limit); }
function coverageHint(data) {
  const coverage = data?.coverage || {};
  const excluded = [
    ...(Array.isArray(coverage.excluded) ? coverage.excluded : []),
    ...(coverage.openCode && coverage.openCode !== 'ok' ? ['OpenCode'] : []),
  ];
  return ['已读取 ' + data.scanned + ' 个会话', data.truncated && data.truncated + ' 个只读了尾部', data.unreadable && data.unreadable + ' 个无法读取', data.limited && '达到采样上限', excluded.length && `未计入 ${excluded.join('/')}`].filter(Boolean).join(' · ');
}
function budgetLine(label, limit, totals) {
  const percent = Math.round((totals.total / limit) * 100);
  const unknown = totals.unknown ? ` · ${totals.unknown} 条费用未知` : '';
  const known = totals.priced ? `${dollars.format(totals.total)}（${percent}%）` : '暂无已知费用';
  return `${label} ${known} / ${dollars.format(limit)}${unknown}`;
}
function updateBudgetStatus(element, data, budget) {
  const periods = budgetPeriods(budget);
  if (!periods.length) { element.textContent = '预算提醒未启用。'; return; }
  if (!data) { element.textContent = '已设置预算，等待读取用量。'; return; }
  element.textContent = periods.map(([period, limit, label]) =>
    budgetLine(label, limit, budgetTotals(data, data.today, period === 'month'))).join(' · ') +
    '。按上报与估算费用合计，达到 80% 和 100% 时提醒；任务调度、并行对比和委派在 100% 时阻止，需由用户在界面/API 调整预算，或操作者设置 AGENTSPLIT_ALLOW_BUDGET_OVERRIDE=1 才允许 overrideBudget 例外。';
}
function evaluateBudget(ctx, data, budget, key) {
  const day = data.today;
  const notified = new Set(budget.notified);
  for (const [period, limit, label] of budgetPeriods(budget)) {
    const totals = budgetTotals(data, day, period === 'month');
    const level = totals.total >= limit ? 100 : totals.total >= limit * 0.8 ? 80 : 0;
    if (!level) continue;
    const prefix = `${period}:${period === 'month' ? day.slice(0, 7) : day}:${limit}:`;
    if (notified.has(prefix + level)) continue;
    notified.add(prefix + 80);
    notified.add(prefix + level);
    ctx.showToast({ tone: level === 100 ? 'warning' : 'info', title: `${label}用量预算${level === 100 ? '已达到' : '接近'}上限`,
      text: `${budgetLine(label, limit, totals)} · 已上报 ${dollars.format(totals.reported)} · 估算 ${dollars.format(totals.estimated)} · ${coverageHint(data)}` });
  }
  if (notified.size !== budget.notified.length) writeBudget(key, { ...budget, notified: [...notified].slice(-200) });
}

export async function checkUsageBudget(ctx, suppliedData) {
  const key = budgetKey(ctx);
  const budget = readBudget(key);
  if (!key || !budgetPeriods(budget).length || !ctx.isCurrentProject()) return;
  if (suppliedData) {
    evaluateBudget(ctx, suppliedData, budget, key);
    budgetChecks.set(key, { at: Date.now() });
    return;
  }
  const previous = budgetChecks.get(key);
  const now = Date.now();
  if (previous?.promise) return previous.promise;
  if (previous?.at && now - previous.at < BUDGET_THROTTLE_MS) return;
  const promise = (async () => {
    try {
      const data = await ctx.apiFetch(`/api/session-history/usage?path=${encodeURIComponent(ctx.projectPath || key)}`);
      if (ctx.isCurrentProject() && budgetChecks.get(key)?.promise === promise) evaluateBudget(ctx, data, readBudget(key), key);
    } catch { /* A manual refresh surfaces session read errors. */ }
  })();
  budgetChecks.set(key, { at: now, promise });
  await promise;
  if (budgetChecks.get(key)?.promise === promise) budgetChecks.set(key, { at: Date.now() });
}

function startDay(period, today) {
  if (period === 'all') return '';
  if (period === 'month') return `${today.slice(0, 7)}-01`;
  // Date keys are calendar days on the server, not instants in the browser's timezone.
  const date = new Date(`${today}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - Number(period) + 1);
  return date.toISOString().slice(0, 10);
}

function total(row) { return row.input + row.output + row.cacheRead + row.cacheWrite; }
function cost(value, count) { return count ? dollars.format(value) : '—'; }
function counters() { return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reportedUsd: 0, estimatedUsd: 0, reported: 0, estimated: 0, events: 0 }; }

function summarize(data, period, tool, by) {
  const from = startDay(period, data.today);
  const sums = counters();
  const groups = new Map();
  const sessions = new Set();
  for (const row of data.rows) {
    if (tool && row.tool !== tool) continue;
    if (from && (row.day < from || row.day > data.today)) continue;
    const session = `${row.tool}:${row.id}`;
    sessions.add(session);
    const key = by === 'session' ? session : by === 'model' ? `${row.tool}:${row.model}` : row[by];
    let group = groups.get(key);
    if (!group) {
      const name = by === 'session' ? row.id : row[by] || (by === 'model' ? '未知模型' : '日期未知');
      group = { ...counters(), name, tool: row.tool, id: row.id };
      groups.set(key, group);
    }
    for (const field of fields) {
      sums[field] += row[field];
      group[field] += row[field];
    }
  }
  const sorted = [...groups.values()].sort((a, b) => by === 'day' ? b.name.localeCompare(a.name) : total(b) - total(a));
  return { sums, sorted, count: sessions.size };
}

export function openSessionUsage(ctx) {
  const { esc, modalHeader, apiFetch, projectPath } = ctx;
  const controller = new AbortController();
  ctx.openModal({
    html: `${modalHeader('工程用量统计', projectPath)}
      <div class="modal-body su-body">
        <div class="sh-controls">
          <select class="text-input" id="su-period" aria-label="统计时间" autofocus>
            <option value="1">今天</option><option value="7" selected>近 7 天</option>
            <option value="month">本月</option><option value="30">近 30 天</option><option value="all">全部采样（含未知日期）</option>
          </select>
          <select class="text-input" id="su-tool" aria-label="按工具筛选">
            <option value="">全部工具</option><option>Claude</option><option>Codex</option><option>Pi</option><option>OMP</option><option>OpenCode</option>
          </select>
          <select class="text-input" id="su-group" aria-label="汇总方式">
            ${Object.entries(labels).map(([id, name]) => `<option value="${id}">按${name}汇总</option>`).join('')}
          </select>
        </div>
        <div class="su-budget" aria-label="费用预算">
          <div class="su-budget-fields"><label>每日预算 USD <input class="text-input" id="su-budget-day" type="number" min="0.000001" step="any" inputmode="decimal" placeholder="关闭"></label>
            <label>每月预算 USD <input class="text-input" id="su-budget-month" type="number" min="0.000001" step="any" inputmode="decimal" placeholder="关闭"></label>
            <button class="btn" id="su-budget-save" type="button">保存预算</button></div>
          <div class="window-hint" id="su-budget-status">预算提醒未启用。</div>
        </div>
        <div id="su-results" role="status"></div>
        <div id="su-breakdown"></div>
        <p class="window-hint">仅统计当前工程本机记录。输入不含缓存，输出已含推理；缓存读写单独计入总量。费用按美元分列，缺失显示「—」，不代表免费。未叠加网关或订阅账单。</p>
      </div>
      <div class="modal-foot"><button class="btn btn-ghost" data-modal-close>关闭</button><span class="foot-spacer"></span>
        <button class="btn" id="su-history">会话历史</button><button class="btn btn-primary" id="su-refresh">刷新</button></div>`,
    onClose() { controller.abort(); },
    onMount(modal) {
      const period = modal.querySelector('#su-period');
      const tool = modal.querySelector('#su-tool');
      const group = modal.querySelector('#su-group');
      const results = modal.querySelector('#su-results');
      const breakdown = modal.querySelector('#su-breakdown');
      const refresh = modal.querySelector('#su-refresh');
      const budgetDay = modal.querySelector('#su-budget-day');
      const budgetMonth = modal.querySelector('#su-budget-month');
      const budgetSave = modal.querySelector('#su-budget-save');
      const budgetStatus = modal.querySelector('#su-budget-status');
      const projectKey = budgetKey(ctx);
      let budget = readBudget(projectKey);
      if (budget.day) budgetDay.value = budget.day;
      if (budget.month) budgetMonth.value = budget.month;
      let data;
      const serverProjectPath = ctx.projectPath || projectKey;
      (async () => {
        try {
          const saved = await apiFetch(`/api/project-budgets?path=${encodeURIComponent(serverProjectPath)}`);
          if (controller.signal.aborted || !ctx.isCurrentProject()) return;
          const serverDay = saved?.budget?.dayLimitUsd ?? null;
          const serverMonth = saved?.budget?.monthLimitUsd ?? null;
          if (serverDay || serverMonth) {
            budget = { ...budget, day: serverDay, month: serverMonth };
            writeBudget(projectKey, budget);
            budgetDay.value = serverDay || '';
            budgetMonth.value = serverMonth || '';
            if (data) updateBudgetStatus(budgetStatus, data, budget);
          } else if (budget.day || budget.month) {
            await apiFetch('/api/project-budgets', {
              method: 'PUT',
              body: { projectPath: serverProjectPath, dayLimitUsd: budget.day, monthLimitUsd: budget.month },
            }).catch(() => {});
          }
        } catch {
          // Keep localStorage budgets when the server store is unavailable.
        }
      })();
      function render() {
        if (!data) return;
        updateBudgetStatus(budgetStatus, data, budget);
        const by = group.value;
        const { sums, sorted, count } = summarize(data, period.value, tool.value, by);
        const priced = sums.reported + sums.estimated;
        const coverage = coverageHint(data);
        results.innerHTML = `<div class="su-stats">
          <div>Token 总量<strong>${sums.events ? number.format(total(sums)) : '—'}</strong>${count} 个会话 · ${sums.events} 条用量</div>
          <div>记录费用<strong>${cost(sums.reportedUsd, sums.reported)}</strong>${sums.reported} 条有上报值</div>
          <div>估算费用<strong>${cost(sums.estimatedUsd, sums.estimated)}</strong>${sums.estimated} 条有估算值</div>
        </div>
        <p class="window-hint">${coverage}。最多 80 个会话，每个取末尾 2 MiB，合计最多 32 MiB。${priced < sums.events ? `<b>另有 ${sums.events - priced} 条费用未知。</b>` : ''}</p>`;
        if (!sorted.length) {
          breakdown.innerHTML = `<div class="sh-empty">${data.rows.length ? '所选范围内无用量记录，可切换到「全部采样」查看。' : '未读取到用量。支持当前工程下带用量字段的 Claude、Codex、Pi、OMP 与 OpenCode 会话；Embit 暂未计入。'}</div>`;
          return;
        }
        breakdown.innerHTML = `<div class="su-scroll" tabindex="0" role="region" aria-label="用量明细"><table>
          <thead><tr>${[labels[by], '输入', '输出', '缓存读', '缓存写', '总计', '记录费用', '估算费用'].map((x) => `<th scope="col">${x}</th>`).join('')}</tr></thead>
          <tbody>${sorted.map((row) => {
            const name = by === 'session'
              ? (row.tool === 'OpenCode'
                  ? `<span title="OpenCode 会话详情暂不支持">${esc(row.name)}</span>`
                  : `<button class="link-btn" data-tool="${esc(row.tool)}" data-session="${esc(row.id)}" title="查看会话 ${esc(row.id)}">${esc(row.name)}</button>`)
              : esc(row.name);
            return `<tr><th scope="row">${name}${by === 'model' || by === 'session' ? `<small>${esc(row.tool)}</small>` : ''}</th>
              ${[row.input, row.output, row.cacheRead, row.cacheWrite, total(row)].map((n) => `<td>${number.format(n)}</td>`).join('')}
              <td>${cost(row.reportedUsd, row.reported)}</td><td>${cost(row.estimatedUsd, row.estimated)}</td></tr>`;
          }).join('')}</tbody></table></div>`;
      }
      async function load() {
        refresh.disabled = true;
        data = null;
        updateBudgetStatus(budgetStatus, data, budget);
        results.textContent = '正在读取本机会话用量…';
        breakdown.textContent = '';
        try {
          data = await apiFetch(`/api/session-history/usage?path=${encodeURIComponent(projectPath)}`, { signal: controller.signal });
          render();
          await checkUsageBudget(ctx, data);
        } catch (err) {
          results.textContent = `读取失败：${err.message}`;
        } finally { refresh.disabled = false; }
      }
      for (const select of [period, tool, group]) select.addEventListener('change', render);
      refresh.addEventListener('click', load);
      budgetSave.addEventListener('click', async () => {
        const parseLimit = (input) => input.value.trim() === '' ? null : Number(input.value);
        const day = parseLimit(budgetDay), month = parseLimit(budgetMonth);
        if (!budgetDay.checkValidity() || !budgetMonth.checkValidity()) {
          ctx.showToast?.({ tone: 'error', title: '预算无效', text: '请输入正数，或清空输入以关闭。' }); return;
        }
        try {
          await apiFetch('/api/project-budgets', {
            method: 'PUT',
            body: { projectPath: serverProjectPath, dayLimitUsd: day, monthLimitUsd: month },
          });
        } catch (err) {
          ctx.showToast?.({ tone: 'error', title: '预算保存失败', text: err?.message || '服务端预算存储不可用' });
          return;
        }
        const next = { ...readBudget(projectKey), day, month };
        if (!writeBudget(projectKey, next)) { ctx.showToast({ tone: 'error', title: '预算保存失败', text: '浏览器存储不可用。' }); return; }
        budget = next;
        updateBudgetStatus(budgetStatus, data, budget);
        await checkUsageBudget(ctx, data);
        ctx.showToast?.({ title: day || month ? '预算已保存并启用调度护栏' : '预算已关闭' });
      });
      modal.querySelector('#su-history').addEventListener('click', () => openSessionHistory(ctx));
      breakdown.addEventListener('click', (event) => {
        const button = event.target.closest('button[data-session]');
        if (button && button.dataset.tool !== 'OpenCode') {
          openSessionHistory(ctx, { tool: button.dataset.tool, id: button.dataset.session });
        }
      });
      load();
    },
  });
}
