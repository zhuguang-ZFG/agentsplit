import { esc } from './format-utils.js';
import { normalizeEmbitDefaultClient } from './settings-client.js';

export function embitHasLocalCredential(info) {
  return Boolean(
    info &&
      (info.apiKeySource === 'local-file' ||
        info.apiKeySource === 'windows-dpapi' ||
        info.credentialStore === 'local-file' ||
        info.credentialStore === 'windows-dpapi'),
  );
}

export function embitLocalCredentialLabel(info, keyEnvName) {
  if (!embitHasLocalCredential(info)) return '';
  const prefix =
    info.apiKeySource === 'windows-dpapi' || info.credentialStore === 'windows-dpapi' ? 'Windows DPAPI ' : '本地明文';
  return `${prefix}凭据 ${keyEnvName}`;
}

export function renderEmbitStatus(el, info, { embitDefault = null } = {}) {
  if (!el) return;
  if (!info?.installed) {
    el.hidden = false;
    el.dataset.state = 'warning';
    el.innerHTML =
      '<div class="embit-status-head"><span class="embit-status-name">Embit 环境</span></div>' +
      '<div class="embit-status-line is-error">未检测到 Embit 可执行文件。可设置 EMBIT_AGENT_CMD，或将 embit-agent 加入 PATH。</div>';
    return;
  }
  const title = [info.name || 'Embit', info.version, info.engineVersion ? `引擎 ${info.engineVersion}` : '']
    .filter(Boolean)
    .join(' · ');
  const chips = [`<span class="embit-chip">${esc(title)}</span>`];
  const project = info.projectInfo || {};
  if (project.manifest) {
    const target = project.target ? ` · ${project.target}` : '';
    chips.push(
      `<span class="embit-chip is-info" title="CMake 工程：${esc(project.name || '')}${project.targetSource ? ` · 目标来源 ${esc(project.targetSource)}` : ''}">${project.profile === 'esp-idf' ? 'ESP-IDF' : 'CMake'} · ${esc(project.name || 'project')}${esc(target)}</span>`,
    );
  }
  chips.push(
    info.initialized
      ? `<span class="embit-chip is-ok" title="${esc(info.configHome || '')}">工程已初始化</span>`
      : '<span class="embit-chip is-info">首次启动自动初始化</span>',
  );
  const modelReady = info.modelReady !== false;
  chips.push(
    info.modelConfigured
      ? `<span class="embit-chip ${modelReady ? 'is-ok' : 'is-warn'}">${modelReady ? '模型已配置' : '模型配置不完整'}</span>`
      : '<span class="embit-chip is-warn">模型未配置</span>',
  );
  const keyEnvName = info.apiKeyEnv || 'EMBIT_API_KEY';
  const localCredentialLabel = embitLocalCredentialLabel(info, keyEnvName);
  chips.push(
    info.apiKeyPresent
      ? `<span class="embit-chip is-ok">${esc(localCredentialLabel || `${keyEnvName} 已设置`)}</span>`
      : `<span class="embit-chip is-warn">${esc(keyEnvName)} 未设置</span>`,
  );
  if (info.gatewayConfigured) {
    const gatewayTitle = [
      info.gatewayHost,
      info.gatewayTunneled ? 'SSH 隧道' : '',
      info.gatewayFallbacks ? `${info.gatewayFallbacks} 个备用入口` : '',
    ]
      .filter(Boolean)
      .join(' · ');
    chips.push(`<span class="embit-chip is-info" title="${esc(gatewayTitle)}">网关已配置</span>`);
  }
  const notes = [];
  if (!info.enginePresent) {
    notes.push({
      tone: 'error',
      text: '缺少 Embit 运行时（runtime/embit 或旧版 runtime/kimi-code 下的 dist/main.mjs），请先运行 Embit 的 scripts/prepare-runtime.mjs。',
    });
  }
  if (info.credentialError) {
    notes.push({
      tone: 'error',
      text: '检测到本地 Embit 凭据文件但无法解锁或格式无效，已保持原文件不变；可在 Embit 中运行 model secure 或重新配置。',
    });
  }
  if (project.profile === 'esp-idf' && Array.isArray(project.targetConflicts) && project.targetConflicts.length > 1) {
    notes.push({
      tone: 'warning',
      text: `ESP-IDF 目标芯片配置不一致：${project.targetConflicts.map((item) => `${item.source}=${item.target}`).join('，')}`,
    });
  }
  const defaultPreset = normalizeEmbitDefaultClient(embitDefault);
  const hasDefaultPreset = Boolean(defaultPreset.model && defaultPreset.baseUrl);
  if (info.modelEnvMismatch && !info.initialized) {
    notes.push({ tone: 'error', text: 'EMBIT_MODEL 与 EMBIT_BASE_URL 必须同时设置；当前只设置了其中一个，首次初始化会失败。' });
  } else if (!info.initialized && hasDefaultPreset) {
    notes.push({
      tone: 'info',
      text: `首次启动将按默认模型配置自动初始化：${defaultPreset.model} @ ${defaultPreset.baseUrl}`,
    });
  } else if (!info.modelConfigured) {
    notes.push({
      tone: 'info',
      text: info.modelEnvConfigured
        ? '将使用环境变量 EMBIT_MODEL / EMBIT_BASE_URL 初始化模型配置。'
        : `模型未配置：启动后进入 Embit 的 /login 或 /provider 引导，也可提前设置 EMBIT_MODEL、EMBIT_BASE_URL、${keyEnvName}。`,
    });
  } else if (!modelReady) {
    notes.push({ tone: 'warning', text: '默认模型配置缺少 provider / base_url / model，启动前请在设置中心补全模型配置。' });
  }
  if (!info.initialized) {
    notes.push({ tone: 'info', text: '首次在该工程启动会自动执行 embit-agent init --project .（保留已有配置）。' });
  } else if (info.modelConfigured && modelReady && info.managedModel !== false && !info.apiKeyPresent) {
    notes.push({ tone: 'info', text: `未检测到 ${keyEnvName}：可在设置中心保存本地 API Key，或设置该环境变量。` });
  }
  const launchReady = info.launchReady !== undefined ? info.launchReady : info.initialized && info.modelConfigured;
  el.hidden = false;
  el.dataset.state =
    !info.enginePresent || info.credentialError || (info.modelEnvMismatch && !info.initialized)
      ? 'warning'
      : info.initialized && info.modelConfigured && modelReady
        ? launchReady
          ? 'ok'
          : 'info'
        : 'info';
  el.innerHTML = `
    <div class="embit-status-head"><span class="embit-status-name">Embit 环境</span><span class="embit-status-chips">${chips.join('')}</span></div>
    ${notes.map((note) => `<div class="embit-status-line is-${note.tone}">${esc(note.text)}</div>`).join('')}`;
}

export function renderOmpPiStatus(el, info) {
  if (!el) return;
  if (!info?.installed) {
    el.hidden = false;
    el.dataset.state = 'warning';
    el.innerHTML =
      '<div class="embit-status-head"><span class="embit-status-name">Agent 环境</span></div>' +
      '<div class="embit-status-line is-error">未检测到可执行文件，请检查 PATH 或重新安装。</div>';
    return;
  }
  const name = info.name || (info.id === 'pi' ? 'Pi' : 'Oh My Pi');
  const title = [name, info.version].filter(Boolean).join(' · ');
  const chips = [`<span class="embit-chip">${esc(title)}</span>`];
  chips.push(
    info.configExists
      ? `<span class="embit-chip is-ok" title="${esc(info.configDir || '')}">配置已就绪</span>`
      : `<span class="embit-chip is-warn" title="${esc(info.configDir || '')}">配置未找到</span>`,
  );
  if (info.id === 'omp' && info.profile && info.profile !== 'default') {
    chips.push(
      `<span class="embit-chip is-info" title="${esc(`Profile 配置目录：${info.configDir || ''}`)}">Profile ${esc(info.profile)}</span>`,
    );
  }
  if (info.modelLabel) {
    const roleHint = info.modelRoleCount > 1 ? ` · ${info.modelRoleCount} 个模型角色` : '';
    chips.push(`<span class="embit-chip is-ok" title="${esc(`默认模型${roleHint}`)}">模型 ${esc(info.modelLabel)}</span>`);
  } else {
    chips.push('<span class="embit-chip is-warn">未设置默认模型</span>');
  }
  if (info.id === 'omp' && info.defaultThinkingLevel) {
    chips.push(`<span class="embit-chip is-info" title="默认思考等级">思考 ${esc(info.defaultThinkingLevel)}</span>`);
  }
  if (info.id === 'pi') {
    chips.push(
      info.credentialsPresent
        ? `<span class="embit-chip is-ok">凭据 ${esc(info.credentialProviders)} 个</span>`
        : '<span class="embit-chip is-warn">未发现凭据</span>',
    );
  }
  if (info.extensionCount > 0) chips.push(`<span class="embit-chip is-info">扩展 ${esc(info.extensionCount)} 个</span>`);
  chips.push(
    info.herdrExtension
      ? '<span class="embit-chip is-ok" title="已安装 herdr 状态扩展，AgentSplit 启动时附加桥接扩展">Herdr 状态扩展 + 桥接</span>'
      : '<span class="embit-chip is-ok" title="从 AgentSplit 启动时自动注入内置状态扩展，不修改用户配置">内置状态扩展</span>',
  );
  if (info.id === 'omp' && info.mcpServers > 0) {
    const mcpLabel =
      info.mcpTotal > info.mcpServers ? `MCP ${info.mcpServers}/${info.mcpTotal} 个` : `MCP ${info.mcpServers} 个`;
    chips.push(
      `<span class="embit-chip is-info" title="${esc(info.mcpDisabled ? `${info.mcpDisabled} 个已禁用` : '')}">${esc(mcpLabel)}</span>`,
    );
  } else if (info.mcpServers > 0) {
    chips.push(`<span class="embit-chip is-info">MCP ${esc(info.mcpServers)} 个</span>`);
  }
  if (info.id === 'omp' && info.lspServers > 0) chips.push(`<span class="embit-chip is-info">LSP ${esc(info.lspServers)} 个</span>`);
  if (info.id === 'omp' && info.skillsCount > 0) chips.push(`<span class="embit-chip is-info">技能 ${esc(info.skillsCount)} 个</span>`);
  if (info.id === 'omp' && info.agentsCount > 0) chips.push(`<span class="embit-chip is-info">Agents ${esc(info.agentsCount)} 个</span>`);
  if (info.id === 'omp' && info.projectConfigExists) chips.push('<span class="embit-chip is-info">工程配置</span>');
  const notes = [];
  if (!info.configExists) {
    notes.push({ tone: 'info', text: `未找到配置文件（${info.configDir || '默认配置目录'}）；首次启动会进入初始配置/登录引导。` });
  }
  if (info.id === 'omp' && info.profileSource === 'OMP_PROFILE') {
    notes.push({ tone: 'info', text: `当前使用 OMP Profile「${info.profile}」，配置目录：${info.configDir}` });
  }
  if (info.id === 'omp' && info.projectConfigExists && info.projectConfigFile) {
    notes.push({ tone: 'info', text: `检测到工程级配置 ${info.projectConfigFile}，模型角色与状态已与全局配置合并显示。` });
  }
  if (info.herdrExtension) {
    notes.push({ tone: 'info', text: '已检测到 Herdr 状态扩展：从 AgentSplit 启动时会追加桥接扩展，把系统级 UI/权限提示转换为等待输入。' });
  } else {
    notes.push({
      tone: 'info',
      text: '未检测到 Herdr 状态扩展：从 AgentSplit 启动时会自动附加内置状态扩展，直接上报 工作中 / 等待输入 / 空闲、阻塞原因与会话 ID（不修改你的配置）。',
    });
  }
  if (info.id === 'omp' && !info.agentSplitExtension && info.configDir) {
    notes.push({
      tone: 'info',
      text: '当前配置目录尚未安装 AgentSplit 状态扩展：从启动器启动时会通过 --extension 注入，重启应用后也会尝试安装到已有目录。',
    });
  }
  notes.push({ tone: 'info', text: '重启窗格或重新启动应用后，会自动使用已上报的会话恢复 Pi / OMP 会话（Pi --session / OMP --resume）。' });
  if (info.id === 'omp' && info.isHomeDir) {
    notes.push({ tone: 'info', text: '当前工程是用户主目录：启动时自动追加 --allow-home，避免 OMP 切换到临时目录。' });
  }
  if (info.id === 'pi' && info.configExists && !info.credentialsPresent) {
    notes.push({ tone: 'info', text: 'auth.json 未发现凭据：如使用环境变量 API Key 可忽略。' });
  }
  if (info.id === 'omp' && !info.modelLabel) {
    notes.push({ tone: 'info', text: 'config.yml 未设置 modelRoles.default：启动后可在 TUI 内选择模型。' });
  }
  el.hidden = false;
  el.dataset.state = !info.configExists ? 'warning' : info.herdrExtension || info.agentSplitExtension ? 'ok' : 'info';
  el.innerHTML = `
    <div class="embit-status-head"><span class="embit-status-name">${esc(name)} 环境</span><span class="embit-status-chips">${chips.join('')}</span></div>
    ${notes.map((note) => `<div class="embit-status-line is-${note.tone}">${esc(note.text)}</div>`).join('')}`;
}
