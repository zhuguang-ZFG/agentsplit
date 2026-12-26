import {
  leaf,
  splitPane,
  removePane,
  reconcileLayout,
  collectPaneIds,
  findLeaf,
  firstLeaf,
  rightmostLeaf,
  clampRatio,
  swapPaneIds,
  movePane,
  buildDefaultLayout,
  appendLayout,
} from '/src/layout.js';
import {
  initToken,
  setToken,
  apiFetch,
  readClipboard,
  writeClipboard,
  openExternal,
  SocketClient,
} from '/src/api.js';
import {
  joinDroppedPaths,
  findWrappedFileLinks,
  osc8LinkNeedsConfirm,
  parseTerminalLinkUri,
  resolveFileLink,
  isMultilinePasteText,
  summarizePasteText,
} from '/src/terminal-input.js';
import { TerminalInputQueue, splitTerminalInput } from '/src/terminal-input-queue.js';
import { parseGithubNotificationTarget, pickLocalProjectForRepo } from '/src/notification-target.js';
import {
  buildAgentContextPrompt,
  contextItemTitle,
  contextKindLabel,
  sanitizeContextText,
} from '/src/context-bridge.js';
import { PendingOutputStore } from '/src/pending-output.js';
import { createAttentionCenter } from '/src/attention.js';
import { createRiskMonitor, workbenchCommands, workbenchContext } from '/src/workbench.js';
import { openWorkbenchHub } from '/src/workbench-hub.js';
import { checkUsageBudget } from '/src/session-usage.js';
import {
  DEFAULT_SHORTCUTS,
  SHORTCUT_DEFS,
  formatShortcutLabel,
  matchesShortcut,
  normalizeShortcut,
  normalizeShortcutMap,
} from '/src/shortcuts.js';
import {
  esc,
  formatBytesForTitle,
  formatFileSize,
  formatLocalTimestamp,
  uniqueStrings,
} from '/src/format-utils.js';
import {
  clampCommandNotifyThresholdMs,
  clampTerminalScrollback,
  normalizeEmbitDefaultClient,
  normalizeTerminalCursorStyle,
} from '/src/settings-client.js';
import {
  embitHasLocalCredential,
  embitLocalCredentialLabel,
  renderEmbitStatus,
  renderOmpPiStatus,
} from '/src/agent-insight.js';
import { filterCommandPalette } from '/src/command-palette.js';
import {
  GITHUB_RECOMMENDATION_PRESETS,
  GITHUB_REPO_SORTS,
  normalizeGithubRepoSort,
} from '/src/github-recommendations.js';
import {
  githubCheckLabel,
  githubCheckTone,
  githubRunLabel,
  githubRunTone,
  githubUrlFromInput,
} from '/src/github-format.js';
import {
  GITHUB_ACTIONS_STATUS_OPTIONS,
  GITHUB_DASHBOARD_LIMIT,
  GITHUB_DASHBOARD_VIEWS,
  GITHUB_ISSUE_FILTERS,
  GITHUB_PR_REVIEW_FILTERS,
  githubActionsStatusLabel,
  githubDashboardStats,
  githubDashboardStateLabel,
  githubDashboardSectionHasMore,
  githubDashboardLoadMoreKinds,
  githubIssueFilterLabel,
  githubPrReviewDecisionLabel,
  githubPrReviewFilterLabel,
  moveGithubDashboardView,
  normalizeGithubActionsStatus,
  normalizeGithubDashboardState,
  normalizeGithubDashboardView,
  normalizeGithubIssueFilter,
  normalizeGithubPrReviewFilter,
  formatGithubDashboardCount,
} from '/src/github-dashboard.js';
import {
  commandCompletionDecision,
  commandMarkCurrentDuration,
  commandMarkEndLine,
  commandMarkLine,
  commandMarkStatusClass,
  commandMarkStatusLabel,
  commandMarkTooltip,
  currentTerminalBufferLine,
  formatCommandDuration,
} from '/src/terminal-command-marks.js';
import { fitLayoutToWorkspaceSize } from '/src/workspace-layout.js';
import {
  createPaneSearchMatcher,
  findPaneSearchMatches,
  findPaneSearchMatchRanges,
  formatPaneHtml,
  formatPaneLog,
  formatPaneSearchResults,
  formatReplayHtml,
  sanitizeExportFilename,
  validatePaneSearchQuery,
} from '/src/terminal-export.js';
import { TextEditHistory, editInputGroup } from '/src/edit-history.js';
import {
  capturePaneFrame,
  collectPaneBufferLines,
  collectPaneStyledLines,
  snapshotPaneText,
  startPaneRecording,
  stopPaneRecording,
} from '/src/terminal-capture.js';
import {
  collectPaneDescriptors,
  formatPaneResource,
  isPathInsideProjectClient,
  mapLayoutPaneIds,
  normalizeProjectKeyClient,
} from '/src/workspace-model.js';
import {
  clampTerminalLineHeight,
  normalizeCustomTerminalThemeClient,
  normalizeTerminalFontFamily,
  parseCustomThemeJson,
  themeConfigToJson,
} from '/src/terminal-preferences.js';
import {
  TERMINAL_THEMES,
  normalizeTerminalTheme,
  resolveTerminalThemeConfig,
} from '/src/terminal-themes.js';
import {
  buildCodeSuggestionFence,
  parsePullRequestDiff,
} from '/src/pr-diff.js';

const LAYOUT_KEY = 'agentsplit.prefs.v2';
const RECENT_KEY = 'agentsplit.recent.v1';
const FONT_KEY = 'agentsplit.font.v1';
const OSC52_KEY = 'agentsplit.osc52.v1';
const BROWSER_ZOOM_KEY = 'agentsplit.zoom.v1';
const SHELL_PROFILE_KEY = 'agentsplit.shellProfile.v1';
const LAUNCH_PLACEMENT_KEY = 'agentsplit.launchPlacement.v1';
const RECENT_SCRIPTS_KEY = 'agentsplit.scripts.recent.v1';
const QUICK_OPEN_RECENT_KEY = 'agentsplit.quickOpenRecent.v1';
const PALETTE_RECENT_KEY = 'agentsplit.paletteRecent.v1';
const QUICK_OPEN_RECENT_LIMIT = 8;
const PALETTE_RECENT_LIMIT = 6;
const NOTIFY_MUTE_KEY = 'agentsplit.notify-mute.v1';
const ONBOARDING_KEY = 'agentsplit.onboarding.v1';
const RECENT_AGENTS_KEY = 'agentsplit.agents.recent.v1';
const FAVORITE_AGENTS_KEY = 'agentsplit.agents.fav.v1';
const SEARCH_HISTORY_KEY = 'agentsplit.searchHistory.v1';
const OSC52_QUEUE_LIMIT = 8;
const TERMINAL_INPUT_CHUNK_CHARS = 128 * 1024;
const SEARCH_HISTORY_LIMIT = 10;
const TERMINAL_SEARCH_HIGHLIGHT_LIMIT = 5000;
const ALL_PANES_SEARCH_LIMIT = 300;
const MAX_CLIENT_WRITE_BACKLOG = 1536 * 1024;
const RETAINED_INACTIVE_VIEW_LIMIT = 6;

const STATUS_TEXT = {
  working: '工作中',
  blocked: '等待输入',
  idle: '空闲',
  unknown: '已识别',
  exited: '已退出',
};

const SOURCE_TEXT = {
  process: '进程树',
  title: '窗口标题',
  screen: '屏幕输出',
  extension: '扩展上报',
  'program-status': '程序上报',
  manual: '手动指定',
  none: '自动',
};

const AGENT_INSIGHT_ENDPOINTS = {
  embit: '/api/embit/status',
  omp: '/api/omp/status',
  pi: '/api/pi/status',
};

const RULE_HINTS = {
  project_trust_prompt: '等待确认项目信任',
  model_login_required: '需要配置模型（/login 或 /provider）',
  current_approval_panel: '等待确认工具审批',
  question_panel: '等待回答提问',
  legacy_approval_panel: '等待审批',
  background_agent_status_working: '后台任务运行中',
  moon_spinner_working: '生成中',
  braille_spinner_working: '生成中',
};

const FONT_FAMILY =
  "'CaskaydiaCove Nerd Font Mono', 'CaskaydiaCove NF Mono', 'JetBrainsMono Nerd Font', 'FiraCode Nerd Font', 'MesloLGS NF', 'Cascadia Mono', 'Cascadia Code', 'JetBrains Mono', 'SFMono-Regular', Consolas, 'Courier New', monospace";

const COMMAND_MARK_LIMIT = 100;
const MAX_WRAPPED_LINK_ROWS = 200;
const WEBGL_RECOVERY_DELAYS = [1200, 3000, 6000];
const MAX_WEBGL_CONTEXTS = 3;
const UI_THEMES = new Set(['light', 'dark', 'system']);

function normalizeUiTheme(value) {
  return UI_THEMES.has(value) ? value : 'light';
}

function resolvedUiTheme() {
  const pref = normalizeUiTheme(state.settings?.uiTheme);
  if (pref !== 'system') return pref;
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

function effectiveTerminalThemeId() {
  if (state.settings?.terminalThemeFollowUi === true) {
    return resolvedUiTheme() === 'light' ? 'light' : 'dark';
  }
  return normalizeTerminalTheme(state.settings?.terminalTheme);
}

let appliedNativeUiTheme = '';

function applyUiTheme() {
  const resolved = resolvedUiTheme();
  const preference = normalizeUiTheme(state.settings?.uiTheme);
  const root = document.documentElement;
  if (root.dataset.uiTheme !== resolved) root.dataset.uiTheme = resolved;
  root.style.colorScheme = resolved;
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) meta.setAttribute('content', resolved === 'dark' ? 'dark' : 'light');
  const nativeKey = `${preference}:${resolved}`;
  if (nativeKey !== appliedNativeUiTheme) {
    appliedNativeUiTheme = nativeKey;
    try {
      const desktop = window.agentsplitDesktop;
      if (desktop?.setUiTheme) {
        Promise.resolve(desktop.setUiTheme({ preference, resolved })).catch(() => {});
      }
    } catch {
      // browser mode or older preload without native theme bridge
    }
  }
  return resolved;
}

async function setUiThemePreference(value) {
  const next = normalizeUiTheme(value);
  const label = next === 'light' ? '浅色' : next === 'dark' ? '深色' : '跟随系统';
  try {
    await saveSettings({ uiTheme: next });
    showToast({ tone: 'success', title: '界面外观已切换', text: label, timeout: 2000 });
  } catch (err) {
    showToast({ tone: 'error', title: '切换界面外观失败', text: err?.message || '未知错误' });
  }
}

function currentPlatformLabel() {
  return String(state.platform || (typeof navigator !== 'undefined' ? navigator.platform || '' : ''));
}

function shortcutDisplayLabel(action, fallbackShortcut = '') {
  const shortcut =
    fallbackShortcut ||
    state.settings?.shortcuts?.[action] ||
    DEFAULT_SHORTCUTS[action] ||
    '';
  return formatShortcutLabel(shortcut, currentPlatformLabel());
}

function shortcutKbd(action, fallbackShortcut = '') {
  const label = shortcutDisplayLabel(action, fallbackShortcut);
  return label ? `<kbd>${esc(label)}</kbd>` : '';
}

function updateShortcutHints() {
  const label = shortcutDisplayLabel('commandPalette');
  if (!label) return;
  const keyEl = document.querySelector('.topbar-command-key');
  if (keyEl) keyEl.textContent = label;
  if (els.commandBtn) {
    els.commandBtn.title = `命令面板（${label}）`;
    els.commandBtn.setAttribute('aria-label', `搜索命令或操作… ${label}`);
  }
}

function detectInstalledFontNames(names) {
  const found = [];
  try {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return found;
    const sample = 'mmmmmmmmmmlliWQ@';
    ctx.font = '72px monospace';
    const baseline = ctx.measureText(sample).width;
    for (const name of names) {
      try {
        ctx.font = `72px "${String(name).replace(/"/g, '\\"')}", monospace`;
        if (Math.abs(ctx.measureText(sample).width - baseline) > 0.5) found.push(name);
      } catch {
        // ignore individual font probe failures
      }
    }
  } catch {
    // font probing is optional
  }
  return found;
}

function terminalThemeConfig(themeId = effectiveTerminalThemeId()) {
  return resolveTerminalThemeConfig(themeId, state.settings?.terminalCustomTheme);
}

function terminalFontFamily() {
  return normalizeTerminalFontFamily(state.settings?.terminalFontFamily) || FONT_FAMILY;
}

function terminalSearchOptions() {
  return { decorations: { ...terminalThemeConfig().search } };
}

const ICON = {
  splitRight:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true" focusable="false" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2.5"></rect><path d="M12 4v16"></path></svg>',
  splitDown:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true" focusable="false" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2.5"></rect><path d="M3 12h18"></path></svg>',
  maximize:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true" focusable="false" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3"></path></svg>',
  restore:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true" focusable="false" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3v4a2 2 0 0 1-2 2H3M15 3v4a2 2 0 0 0 2 2h4M9 21v-4a2 2 0 0 0-2-2H3M15 21v-4a2 2 0 0 1 2-2h4"></path></svg>',
  close:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true" focusable="false" stroke-width="2.1" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"></path></svg>',
  restart:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true" focusable="false" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7"></path><path d="M3 4v5h5"></path></svg>',
  lock:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true" focusable="false" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"></rect><path d="M8 11V7a4 4 0 0 1 8 0v4"></path></svg>',
  unlock:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true" focusable="false" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"></rect><path d="M8 11V7a4 4 0 0 1 7.4-2"></path></svg>',
};

const els = {};
const state = {
  ready: false,
  serverId: null,
  clientId: null,
  presence: { clients: [], activeInputs: [] },
  presenceCount: 0,
  snippets: [],
  paneResources: new Map(),
  version: '',
  platform: '',
  defaultCwd: '',
  home: '',
  projectPath: '',
  discoveredProjects: null,
  discoveredAt: 0,
  projectSessions: [],
  projectSessionsMeta: null,
  projectSessionsLoading: false,
  projectSessionsError: '',
  projectSessionsHtml: '',
  sidebarPanesHtml: '',
  sidebarToolsHtml: '',
  statusSummaryHtml: '',
  sessionsInFlight: false,
  sessionsManualRefresh: false,
  sessionsRequestSeq: 0,
  sessionsPollTimer: null,
  sessionsRefreshTimer: null,
  configDir: '',
  maxPanes: 6,
  shell: { label: 'Shell', kind: 'unknown', executable: '' },
  shellProfiles: [],
  lastShellProfileId: 'default',
  shellAdapter: {
    id: 'shell',
    name: 'Shell',
    glyph: '❯',
    color: '#94a3b8',
    command: null,
    installed: true,
    hasManifest: false,
    tagline: '系统 Shell',
  },
  adapters: [],
  adapterMap: new Map(),
  agentStatus: null,
  agentStatusMap: new Map(),
  agentStatusLoading: false,
  agentStatusError: '',
  agentStatusSeq: 0,
  panes: new Map(),
  layout: null,
  focusedPaneId: null,
  lastFocusedPaneId: null,
  maximizedPaneId: null,
  sidebarOpen: true,
  sidebarWidth: 252,
  projectFilesOpen: false,
  broadcast: false,
  broadcastTargets: [],
  wsState: 'idle',
  outputResyncInProgress: false,
  terminal: new Map(),
  paneEls: new Map(),
  lastSeq: new Map(),
  suspendedOutputPanes: new Set(),
  pendingData: new PendingOutputStore({ maxChars: 1024 * 1024 }),
  pendingReplay: new Map(),
  workspaceLayouts: {},
  prevStatus: new Map(),
  recentCwds: [],
  recentAgents: [],
  favoriteAgents: [],
  searchHistory: [],
  fontSize: 13,
  browserZoom: 1,
  osc52Mode: 'ask',
  paneSearch: {
    caseSensitive: false,
    wholeWord: false,
    regex: false,
  },
  settings: {
    uiTheme: 'light',
    notificationsEnabled: true,
    notifyOnlyWhenUnfocused: true,
    notificationSound: true,
    commandNotifyEnabled: true,
    commandNotifyThresholdMs: 10000,
    restorePaneHistory: false,
    terminalFontSize: 13,
    terminalFontFamily: '',
    terminalLineHeight: 1.2,
    terminalTheme: 'dark',
    terminalThemeFollowUi: true,
    terminalCustomTheme: null,
    terminalCursorStyle: 'bar',
    terminalCursorBlink: true,
    terminalScreenReaderMode: false,
    terminalBell: true,
    terminalBellNotify: false,
    terminalScrollback: 8000,
    confirmMultilinePaste: true,
    copyOnSelect: false,
    magpieAutoStart: true,
    shellAutoIntegration: false,
    autoRestartPanes: false,
    shortcuts: { ...DEFAULT_SHORTCUTS },
    embitDefault: {
      model: '',
      baseUrl: '',
      providerType: 'openai',
      apiKeyEnv: 'EMBIT_API_KEY',
      sourceProject: '',
    },
  },
  projectFiles: {
    generation: 0,
    children: new Map(),
    expanded: new Set(),
    loadingDirs: new Set(),
    truncated: new Map(),
    dirErrors: new Map(),
    error: null,
    searchQuery: '',
    searchResults: [],
    searchLoading: false,
    searchTruncated: false,
    searchError: '',
    searchEngine: '',
    searchCaseSensitive: false,
    searchRegex: false,
    searchInclude: '',
    searchExclude: '',
    searchType: '',
    searchSeq: 0,
  },
  pendingSpawn: null,
  dragPaneId: null,
  contextMenuPaneId: null,
  contextMenuFileTarget: null,
  hadOpen: false,
  githubNotifications: {
    available: true,
    authenticated: true,
    notifications: [],
    unreadCount: 0,
    error: null,
    reason: '',
  },
  update: {
    supported: false,
    status: 'idle',
    currentVersion: '',
    version: null,
    percent: null,
    message: '',
    error: null,
  },
};

let socket = null;
let modalState = null;
let modalIdCounter = 0;
let appMenuReturnFocus = null;
let contextMenuReturnFocus = null;
let savePrefsTimer = null;
let traySyncTimer = null;
let reconnectToastShown = false;
let outputResyncTimer = null;
let listenersBound = false;
const osc52Queue = [];
let osc52Prompt = null;
let osc52Busy = false;
let windowModalSync = null;
let updateStatusSync = null;
let updateNotifiedVersion = null;
let githubNotificationsRequest = null;
let projectSearchTimer = null;
let workspaceSyncTimer = null;
let workspaceSyncQueue = Promise.resolve();
let clientPrefsSyncTimer = null;
let clientPrefsSyncQueue = Promise.resolve();
let clientPrefsLastPayload = '';
const restoringProjectWorkspaces = new Set();
let previousProjectPath = '';
let resourcePollTimer = null;
let resourcePolling = false;
let windowFocused = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
let modalAgentStatusSync = null;
let modalCommandMarksSync = null;
let pendingInputNoticeAt = 0;
const inputQueue = new TerminalInputQueue({ maxChunkChars: TERMINAL_INPUT_CHUNK_CHARS });

function currentWorkbench() {
  const projectPath = state.projectPath || state.defaultCwd;
  const projectKey = normalizeProjectKey(projectPath) || projectPath;
  const sameProject = (path) => (normalizeProjectKey(path) || path) === projectKey;
  return workbenchContext({
    openModal, modalHeader, esc, apiFetch, showToast,
    openContextBridgeModal: (items, options) => openContextBridgeModal(items, { ...options, agentsOnly: true }),
    projectPath, projectKey, sameProject,
    isCurrentProject: () => sameProject(state.projectPath || state.defaultCwd),
    isConnected: () => state.wsState === 'open',
    samePath: (a, b) => normalizeProjectKey(a) === normalizeProjectKey(b),
    isPathInsideProject: (child, parent) => isPathInsideProjectClient(child, parent, state.platform),
    openProject: switchToProjectWorkspace,
    focusedPaneId: state.focusedPaneId,
    getPanes: () => Array.from(state.panes.values()),
    getProjectPanes: activePanes,
    paneBelongsToProject,
    focusPane: focusPaneById,
    resumeSession: resumeExternalSessionPane,
    getOutput(id) {
      const buffer = state.terminal.get(id)?.term?.buffer?.active;
      if (!buffer) return '';
      const lines = [];
      let remaining = 16000;
      for (let i = buffer.length - 1; i >= 0 && remaining > 0; i--) {
        const text = buffer.getLine(i)?.translateToString(true) || '';
        if (!text && !lines.length) continue;
        lines.push(text.slice(-remaining));
        remaining -= text.length + 1;
      }
      return lines.reverse().join('\n');
    },
    openFile(project, file, line) {
      setProjectPath(project);
      openFilePreviewModal(file, line);
    },
  });
}

const attention = createAttentionCenter({
  onChange: updateNotificationsBadge,
  onReminder(item) {
    const title = `${item.agent} 仍需处理`;
    showToast({ title, text: item.project, tone: 'blocked', actionLabel: '查看', onAction: () => attention.open(currentWorkbench()) });
    notifySystem(title, item.project, { paneId: item.paneId });
  },
});
const workbenchActions = workbenchCommands(currentWorkbench, attention);
const checkWorktreeRisks = createRiskMonitor({
  apiFetch, showToast, context: currentWorkbench, getProject: () => state.projectPath || state.defaultCwd,
});

// ------------------------------------------------------------------ helpers

function paneProjectTarget(meta) {
  return String(meta?.projectPath || meta?.cwd || '').trim();
}

function paneBelongsToProject(meta, projectPath = state.projectPath || state.defaultCwd || '') {
  if (!meta) return false;
  const target = String(projectPath || '').trim();
  if (!target) return true;
  if (typeof meta.projectPath === 'string' && meta.projectPath.trim()) {
    return normalizeProjectKey(meta.projectPath) === normalizeProjectKey(target);
  }
  return isPathInsideProjectClient(meta.cwd, target, state.platform);
}

function activePanes() {
  const target = state.projectPath || state.defaultCwd || '';
  return Array.from(state.panes.values()).filter((meta) => paneBelongsToProject(meta, target));
}

function activePaneIds() {
  return activePanes().map((meta) => meta.id);
}

function ensurePaneView(paneId) {
  const view = createPaneView(paneId);
  if (view && !view.term) openTerminalForView(view);
  return view;
}

function hasLivePaneView(paneId) {
  const view = state.terminal.get(paneId);
  return Boolean(view && !view.disposed && view.term);
}

function atPaneLimit() {
  return activePanes().length >= state.maxPanes;
}

function statusInfo(meta) {
  if (meta.status === 'exited' || (!meta.running && meta.status !== 'blocked' && meta.status !== 'working')) {
    return {
      label: '已退出',
      cls: 'st-exited',
      hint: `进程已退出${meta.exitCode != null ? `（退出码 ${meta.exitCode}）` : ''}`,
    };
  }
  if (!meta.agent) {
    return {
      label: '终端',
      cls: 'st-idle',
      hint: `${meta.shell?.label || 'Shell'} 运行中，未检测到 agent`,
    };
  }
  const status = STATUS_TEXT[meta.status] ? meta.status : 'unknown';
  let hint = STATUS_TEXT[status];
  if (status === 'unknown') {
    hint = meta.agent.hasManifest ? '已识别该 agent，当前截图未能判定状态' : '已识别该 agent，但没有状态规则，不猜测状态';
  } else if (meta.statusSource === 'extension') {
    hint = `${STATUS_TEXT[status]} · 扩展上报${meta.statusMessage ? `：${meta.statusMessage}` : ''}`;
  } else if (meta.statusSource === 'program-status') {
    const raw = meta.programStatus?.state;
    const rawLabel = raw === 'done' ? '已完成' : raw === 'error' ? '失败' : STATUS_TEXT[status];
    hint = `${rawLabel} · 程序上报 (OSC 7501)${meta.statusMessage ? `：${meta.statusMessage}` : ''}`;
  } else if (meta.statusRule) {
    const ruleHint = RULE_HINTS[meta.statusRule];
    hint += ruleHint ? ` · ${ruleHint}` : ` · 规则 ${meta.statusRule}`;
  } else if (status === 'idle' && meta.agent.hasManifest) {
    hint += ' · 未命中规则，按空闲兜底';
  }
  return { label: STATUS_TEXT[status], cls: `st-${status}`, hint };
}

function paneVisual(meta) {
  if (meta.agent) {
    return { glyph: meta.agent.glyph, color: meta.agent.color, name: meta.agent.name };
  }
  return {
    glyph: state.shellAdapter?.glyph || '❯',
    color: state.shellAdapter?.color || '#94a3b8',
    name: state.shell?.label || 'Shell',
  };
}

function prefersReducedMotion() {
  try {
    return window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
  } catch {
    return false;
  }
}

function showToast({ title, text, tone = 'info', actionLabel, onAction, timeout = 5200 }) {
  const toast = document.createElement('div');
  toast.className = `toast toast-${tone}`;
  const urgent = tone === 'error' || tone === 'warning' || tone === 'blocked';
  toast.setAttribute('role', urgent ? 'alert' : 'status');
  toast.setAttribute('aria-live', urgent ? 'assertive' : 'polite');
  toast.setAttribute('aria-atomic', 'true');
  toast.innerHTML = `
    <span class="toast-accent"></span>
    <div class="toast-main">
      <div class="toast-title"></div>
      <div class="toast-text"></div>
    </div>
    <button class="toast-close" type="button" aria-label="关闭通知">✕</button>`;
  toast.querySelector('.toast-title').textContent = title || '';
  toast.querySelector('.toast-text').textContent = text || '';
  const autoDismiss = timeout > 0;
  let remaining = autoDismiss ? timeout : 0;
  let startedAt = 0;
  let paused = false;
  let dismissTimer = null;
  const clearDismissTimer = () => {
    if (dismissTimer) {
      clearTimeout(dismissTimer);
      dismissTimer = null;
    }
    if (startedAt) {
      remaining = Math.max(0, remaining - (Date.now() - startedAt));
      startedAt = 0;
    }
  };
  const remove = () => {
    clearDismissTimer();
    if (!toast.isConnected) return;
    toast.classList.add('is-leaving');
    setTimeout(() => toast.remove(), 190);
  };
  const scheduleDismiss = () => {
    if (!autoDismiss || paused || dismissTimer || remaining <= 0) return;
    startedAt = Date.now();
    dismissTimer = setTimeout(remove, remaining);
  };
  const pauseDismiss = () => {
    paused = true;
    clearDismissTimer();
  };
  const resumeDismiss = () => {
    paused = false;
    if (autoDismiss && remaining <= 0) remaining = 1500;
    scheduleDismiss();
  };
  toast.addEventListener('pointerenter', pauseDismiss);
  toast.addEventListener('pointerleave', resumeDismiss);
  toast.addEventListener('focusin', pauseDismiss);
  toast.addEventListener('focusout', (event) => {
    if (!toast.contains(event.relatedTarget)) resumeDismiss();
  });
  toast.querySelector('.toast-close').addEventListener('click', remove);
  if (actionLabel && onAction) {
    const action = document.createElement('button');
    action.type = 'button';
    action.className = 'toast-action';
    action.textContent = actionLabel;
    action.addEventListener('click', () => {
      remove();
      onAction();
    });
    toast.querySelector('.toast-main').after(action);
  }
  els.toasts.appendChild(toast);
  while (els.toasts.children.length > 4) els.toasts.firstElementChild.remove();
  scheduleDismiss();
  return toast;
}

// ------------------------------------------------------------------ prefs

function loadPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(LAYOUT_KEY) || 'null');
    if (raw && typeof raw === 'object') {
      state.layout = raw.layout || null;
      state.focusedPaneId = typeof raw.focusedPaneId === 'string' ? raw.focusedPaneId : null;
      state.maximizedPaneId = typeof raw.maximizedPaneId === 'string' ? raw.maximizedPaneId : null;
      state.sidebarOpen = raw.sidebarOpen !== false;
      const sidebarWidth = Number(raw.sidebarWidth);
      if (Number.isFinite(sidebarWidth) && sidebarWidth >= 220 && sidebarWidth <= 480) {
        state.sidebarWidth = Math.round(sidebarWidth);
      }
      state.projectFilesOpen = raw.projectFilesOpen === true;
      state.projectPath = typeof raw.projectPath === 'string' ? raw.projectPath : '';
      if (raw.workspaces && typeof raw.workspaces === 'object' && !Array.isArray(raw.workspaces)) {
        for (const [key, item] of Object.entries(raw.workspaces)) {
          if (item && typeof item === 'object' && !Array.isArray(item) && item.layout) {
            state.workspaceLayouts[key] = item;
          }
        }
        const restored = state.projectPath ? state.workspaceLayouts[normalizeProjectKey(state.projectPath)] : null;
        if (restored?.layout) {
          state.layout = restored.layout;
          if (typeof restored.focusedPaneId === 'string') state.focusedPaneId = restored.focusedPaneId;
          if (typeof restored.maximizedPaneId === 'string') state.maximizedPaneId = restored.maximizedPaneId;
          if (Array.isArray(restored.broadcastTargets)) {
            state.broadcastTargets = restored.broadcastTargets.filter((id) => typeof id === 'string');
          }
          if (typeof restored.broadcast === 'boolean') state.broadcast = restored.broadcast;
          if (typeof restored.shellProfileId === 'string') state.lastShellProfileId = restored.shellProfileId;
        }
      }
      const filters = raw.searchFilters && typeof raw.searchFilters === 'object' ? raw.searchFilters : null;
      if (filters) {
        state.projectFiles.searchCaseSensitive = filters.caseSensitive === true;
        state.projectFiles.searchRegex = filters.regex === true;
        state.projectFiles.searchInclude = typeof filters.include === 'string' ? filters.include.slice(0, 300) : '';
        state.projectFiles.searchExclude = typeof filters.exclude === 'string' ? filters.exclude.slice(0, 300) : '';
        state.projectFiles.searchType = typeof filters.type === 'string' ? filters.type.slice(0, 120) : '';
      }
      const paneSearch = raw.paneSearch && typeof raw.paneSearch === 'object' ? raw.paneSearch : null;
      if (paneSearch) {
        state.paneSearch = {
          caseSensitive: paneSearch.caseSensitive === true,
          wholeWord: paneSearch.wholeWord === true,
          regex: paneSearch.regex === true,
        };
      }
    }
  } catch {
    // ignore corrupted prefs
  }
  try {
    const recent = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    if (Array.isArray(recent)) state.recentCwds = recent.filter((x) => typeof x === 'string').slice(0, 8);
  } catch {
    // ignore
  }
  try {
    const recentAgents = JSON.parse(localStorage.getItem(RECENT_AGENTS_KEY) || '[]');
    if (Array.isArray(recentAgents)) {
      state.recentAgents = recentAgents.filter((x) => typeof x === 'string').slice(0, 8);
    }
  } catch {
    // ignore
  }
  try {
    const favoriteAgents = JSON.parse(localStorage.getItem(FAVORITE_AGENTS_KEY) || '[]');
    if (Array.isArray(favoriteAgents)) {
      state.favoriteAgents = favoriteAgents.filter((x) => typeof x === 'string').slice(0, 12);
    }
  } catch {
    // ignore
  }
  try {
    const history = JSON.parse(localStorage.getItem(SEARCH_HISTORY_KEY) || '[]');
    if (Array.isArray(history)) {
      state.searchHistory = uniqueStrings(
        history.filter((item) => typeof item === 'string' && item.trim().length > 0 && item.length <= 300),
      ).slice(0, SEARCH_HISTORY_LIMIT);
    }
  } catch {
    // ignore
  }
  try {
    const font = Number(localStorage.getItem(FONT_KEY));
    if (Number.isFinite(font) && font >= 10 && font <= 22) state.fontSize = font;
  } catch {
    // ignore
  }
  try {
    const shellProfile = localStorage.getItem(SHELL_PROFILE_KEY);
    if (shellProfile && /^[A-Za-z0-9._-]{1,64}$/.test(shellProfile)) state.lastShellProfileId = shellProfile;
  } catch {
    // ignore
  }
  try {
    const mode = localStorage.getItem(OSC52_KEY);
    if (mode === 'ask' || mode === 'allow' || mode === 'deny') state.osc52Mode = mode;
  } catch {
    // ignore
  }
  if (!window.agentsplitDesktop?.getWindowState) {
    try {
      const rawZoom = parseFloat(localStorage.getItem(BROWSER_ZOOM_KEY) || '');
      if (Number.isFinite(rawZoom) && rawZoom >= 0.5 && rawZoom <= 2) {
        state.browserZoom = Math.round(rawZoom * 100) / 100;
        if (state.browserZoom !== 1) document.documentElement.style.zoom = String(state.browserZoom);
      }
    } catch {
      // ignore
    }
  }
  applyProjectSearchFilterInputs();
  applySidebarWidth();
}

function savePrefsNow() {
  if (!state.ready) return;
  try {
    if (state.projectPath) {
      const key = normalizeProjectKey(state.projectPath);
      state.workspaceLayouts[key] = {
        layout: state.layout,
        focusedPaneId: state.focusedPaneId,
        maximizedPaneId: state.maximizedPaneId,
        broadcast: Boolean(state.broadcast),
        broadcastTargets: state.broadcastTargets.slice(0, 6),
        shellProfileId: state.lastShellProfileId || 'default',
        updatedAt: Date.now(),
      };
      const retained = Object.entries(state.workspaceLayouts)
        .sort((a, b) => Number(b[1]?.updatedAt) - Number(a[1]?.updatedAt))
        .slice(0, 20);
      state.workspaceLayouts = Object.fromEntries(retained);
    }
    localStorage.setItem(
      LAYOUT_KEY,
      JSON.stringify({
        layout: state.layout,
        focusedPaneId: state.focusedPaneId,
        maximizedPaneId: state.maximizedPaneId,
        sidebarOpen: state.sidebarOpen,
        sidebarWidth: state.sidebarWidth,
        projectFilesOpen: state.projectFilesOpen,
        projectPath: state.projectPath,
        workspaces: state.workspaceLayouts,
        searchFilters: {
          caseSensitive: state.projectFiles.searchCaseSensitive,
          regex: state.projectFiles.searchRegex,
          include: state.projectFiles.searchInclude,
          exclude: state.projectFiles.searchExclude,
          type: state.projectFiles.searchType,
        },
        paneSearch: {
          caseSensitive: state.paneSearch.caseSensitive === true,
          wholeWord: state.paneSearch.wholeWord === true,
          regex: state.paneSearch.regex === true,
        },
      }),
    );
    localStorage.setItem(RECENT_KEY, JSON.stringify(state.recentCwds.slice(0, 8)));
    localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify((state.searchHistory || []).slice(0, SEARCH_HISTORY_LIMIT)));
  } catch {
    // storage may be unavailable
  }
  scheduleWorkspaceSync();
  scheduleClientPrefsSync();
}

function savePrefsDebounced() {
  if (!state.ready) return;
  clearTimeout(savePrefsTimer);
  savePrefsTimer = setTimeout(savePrefsNow, 120);
  scheduleWorkspaceSync();
}

function projectWorkspacePayload(projectPath) {
  const projectPanes = Array.from(state.panes.values()).filter((meta) => paneBelongsToProject(meta, projectPath));
  const panes = collectPaneDescriptors(projectPanes);
  const ids = new Set(panes.map((item) => item.id));
  const layout = ids.size ? mapLayoutPaneIds(state.layout, new Map(panes.map((item) => [item.id, item.id]))) : null;
  return {
    path: projectPath,
    panes,
    layout,
    focusedPaneId: ids.has(state.focusedPaneId) ? state.focusedPaneId : panes[0]?.id || null,
    shellProfileId: state.lastShellProfileId || 'default',
  };
}

function persistProjectWorkspaceNow(projectPath = state.projectPath, { allowEmpty = false } = {}) {
  if (!state.ready || !projectPath) return Promise.resolve(null);
  if (restoringProjectWorkspaces.has(normalizeProjectKey(projectPath))) return Promise.resolve(null);
  const payload = projectWorkspacePayload(projectPath);
  // Switching to a project whose panes are not running must not overwrite a
  // saved snapshot with an empty layout before the user can restore it.
  // Explicitly closing the last pane does clear the snapshot (allowEmpty).
  if (!payload.panes.length && !allowEmpty) return Promise.resolve(null);
  const request = () => apiFetch('/api/project/workspace', { method: 'PUT', body: payload }).catch(() => null);
  // Keep PUTs in call order so an earlier snapshot cannot land after a newer one.
  const result = workspaceSyncQueue.then(request, request);
  workspaceSyncQueue = result.then(() => undefined, () => undefined);
  return result;
}

function scheduleWorkspaceSync() {
  if (!state.ready || !state.projectPath) return;
  const projectPath = state.projectPath;
  clearTimeout(workspaceSyncTimer);
  workspaceSyncTimer = setTimeout(() => {
    workspaceSyncTimer = null;
    persistProjectWorkspaceNow(projectPath);
  }, 700);
}

function clientPrefsPayload() {
  return {
    projectPath: state.projectPath || '',
    recentCwds: (state.recentCwds || []).slice(0, 8),
  };
}

function syncClientPrefsNow() {
  clearTimeout(clientPrefsSyncTimer);
  clientPrefsSyncTimer = null;
  if (!state.ready) return Promise.resolve(null);
  const payload = clientPrefsPayload();
  const serialized = JSON.stringify(payload);
  if (serialized === clientPrefsLastPayload) return Promise.resolve(null);
  clientPrefsLastPayload = serialized;
  const request = () =>
    apiFetch('/api/client-prefs', { method: 'PUT', body: payload }).catch(() => {
      clientPrefsLastPayload = '';
      return null;
    });
  const result = clientPrefsSyncQueue.then(request, request);
  clientPrefsSyncQueue = result.then(() => undefined, () => undefined);
  return result;
}

function scheduleClientPrefsSync() {
  if (!state.ready) return;
  clearTimeout(clientPrefsSyncTimer);
  clientPrefsSyncTimer = setTimeout(syncClientPrefsNow, 250);
}

function rememberServerWorkspace(workspace) {
  if (!workspace?.layout && !workspace?.panes?.length) return;
  const key = normalizeProjectKey(workspace.path);
  if (!key) return;
  if (!state.workspaceLayouts[key]?.layout && workspace.layout) {
    state.workspaceLayouts[key] = {
      layout: workspace.layout,
      focusedPaneId: workspace.focusedPaneId || null,
      maximizedPaneId: null,
      broadcast: false,
      broadcastTargets: [],
      shellProfileId: workspace.shellProfileId || 'default',
      updatedAt: Number(workspace.updatedAt) || Date.now(),
      panes: Array.isArray(workspace.panes) ? workspace.panes : [],
    };
  } else if (state.workspaceLayouts[key]) {
    state.workspaceLayouts[key].panes = Array.isArray(workspace.panes) ? workspace.panes : [];
  }
}

async function hydrateProjectWorkspace(target) {
  if (!state.ready || !target) return null;
  const wantedKey = normalizeProjectKey(target);
  const hadLocalLayout = Boolean(state.workspaceLayouts[wantedKey]?.layout);
  let workspace = null;
  try {
    const data = await apiFetch(`/api/project/workspace?path=${encodeURIComponent(target)}`);
    workspace = data?.workspace || null;
  } catch {
    return null;
  }
  if (!workspace) return null;
  rememberServerWorkspace(workspace);
  if (normalizeProjectKey(state.projectPath) !== wantedKey) return workspace;
  const savedPanes = Array.isArray(workspace.panes) ? workspace.panes : [];
  const livePanes = activePanes();
  if (savedPanes.length && livePanes.length === 0) {
    showToast({
      tone: 'info',
      title: '发现已保存的工程窗格',
      text: `工程「${projectNameOf(target)}」保存了 ${savedPanes.length} 个窗格，可恢复其布局与启动目录（其他工程的窗格会继续在后台运行）`,
      actionLabel: '恢复窗格',
      onAction: () => restoreProjectWorkspacePanes(workspace, target),
      timeout: 9000,
    });
  } else if (!hadLocalLayout && livePanes.length && workspace.layout) {
    // A fresh browser/localStorage has no saved layout; adopt the server's
    // layout snapshot instead of leaving panes in the default equal grid and
    // then overwriting the server snapshot on the next debounced sync.
    const liveIdMap = new Map(livePanes.map((pane) => [pane.id, pane.id]));
    const mapped = mapLayoutPaneIds(workspace.layout, liveIdMap);
    const reconciled = mapped ? reconcileLayout(mapped, livePanes.map((pane) => pane.id)) : null;
    if (reconciled) {
      state.layout = reconciled;
      const layoutIds = new Set(collectPaneIds(state.layout));
      const savedFocus =
        workspace.focusedPaneId && layoutIds.has(workspace.focusedPaneId) ? workspace.focusedPaneId : null;
      if (savedFocus) state.focusedPaneId = savedFocus;
      else if (!state.focusedPaneId || !layoutIds.has(state.focusedPaneId)) {
        state.focusedPaneId = firstLeaf(state.layout)?.paneId || livePanes[0]?.id || null;
      }
      if (state.maximizedPaneId && !layoutIds.has(state.maximizedPaneId)) state.maximizedPaneId = null;
      renderWorkspace();
    }
  }
  return workspace;
}

async function restoreProjectWorkspacePanes(workspace, targetPath) {
  const target = targetPath || state.projectPath || state.defaultCwd || '';
  const key = normalizeProjectKey(target);
  if (key !== normalizeProjectKey(state.projectPath || state.defaultCwd || '')) {
    showToast({ tone: 'info', title: '工程已切换', text: '请回到原工程后再恢复窗格。' });
    return false;
  }
  if (restoringProjectWorkspaces.has(key)) return false;
  restoringProjectWorkspaces.add(key);
  try {
    return await restoreProjectWorkspacePanesNow(workspace, target);
  } catch (err) {
    showToast({ tone: 'error', title: '恢复工程窗格失败', text: err?.message || '未知错误' });
    return false;
  } finally {
    restoringProjectWorkspaces.delete(key);
  }
}

function requireCurrentProject(target) {
  if (normalizeProjectKey(target) !== normalizeProjectKey(state.projectPath || state.defaultCwd || '')) {
    throw new Error('工程已切换，操作已停止，请回到原工程后重试。');
  }
}

async function closeWorkspacePane(paneId) {
  try {
    await apiFetch(`/api/panes/${encodeURIComponent(paneId)}`, { method: 'DELETE' });
  } catch (err) {
    if (err?.status !== 404) throw err;
  }
  if (state.panes.has(paneId)) removePaneLocally(paneId);
}

async function restoreProjectWorkspacePanesNow(workspace, targetPath) {
  if (!workspace || !Array.isArray(workspace.panes) || !workspace.panes.length) {
    showToast({ tone: 'info', title: '没有可恢复的窗格', text: '当前工程尚未保存窗格快照，先打开窗格后会自动保存。' });
    return false;
  }
  const targetPanes = Array.from(state.panes.values()).filter((pane) => paneBelongsToProject(pane, targetPath));
  const busyPane = targetPanes.find((pane) => pane.agent);
  if (busyPane && !window.confirm('恢复该工程的窗格会关闭当前工程的所有窗格，运行中的 Agent 会话可能结束。继续？')) {
    return false;
  }
  for (const pane of targetPanes) {
    requireCurrentProject(targetPath);
    await closeWorkspacePane(pane.id);
  }
  const idMap = new Map();
  const spawned = [];
  let failed = 0;
  let firstError = '';
  for (const descriptor of workspace.panes) {
    requireCurrentProject(targetPath);
    try {
      const { pane } = await apiFetch('/api/panes', {
        method: 'POST',
        body: {
          adapterId: descriptor.adapterId || 'shell',
          cwd: descriptor.cwd,
          projectPath: targetPath || state.projectPath,
          title: descriptor.title,
          shellProfileId: descriptor.shellProfileId || 'default',
          initialCommand: descriptor.initialCommand || undefined,
          resumeSession: descriptor.resumeSession || undefined,
        },
      });
      idMap.set(descriptor.id, pane.id);
      spawned.push(pane);
      if (!state.panes.has(pane.id)) upsertPane(pane);
    } catch (err) {
      failed++;
      if (!firstError) firstError = err?.message || '启动失败';
    }
  }
  requireCurrentProject(targetPath);
  if (!spawned.length) {
    showToast({ tone: 'error', title: '恢复工程窗格失败', text: firstError || '保存的窗格无法启动' });
    return false;
  }
  const liveIds = spawned.map((pane) => pane.id);
  const mapped = mapLayoutPaneIds(workspace.layout, idMap);
  state.layout = mapped ? reconcileLayout(mapped, activePaneIds()) : reconcileLayout(null, activePaneIds());
  state.focusedPaneId =
    (workspace.focusedPaneId && idMap.get(workspace.focusedPaneId)) ||
    liveIds[0] ||
    null;
  state.maximizedPaneId = null;
  renderWorkspace();
  if (state.focusedPaneId) focusTerminal(state.focusedPaneId);
  savePrefsNow();
  scheduleWorkspaceSync();
  showToast({
    tone: failed ? 'warning' : 'success',
    title: '已恢复工程窗格',
    text: failed ? `已启动 ${spawned.length} 个窗格，${failed} 个失败：${firstError}` : `${spawned.length} 个窗格已恢复并映射到保存的布局`,
  });
  return true;
}

function applyTerminalOptions({ themeChanged = false } = {}) {
  const cursorStyle = normalizeTerminalCursorStyle(state.settings?.terminalCursorStyle);
  const cursorBlink = state.settings?.terminalCursorBlink !== false && !prefersReducedMotion();
  const scrollback = clampTerminalScrollback(state.settings?.terminalScrollback);
  const fontFamily = terminalFontFamily();
  const lineHeight = clampTerminalLineHeight(state.settings?.terminalLineHeight);
  const themeId = effectiveTerminalThemeId();
  const themeConfig = terminalThemeConfig(themeId);
  for (const view of state.terminal.values()) {
    if (!view?.term) continue;
    try {
      view.term.options.fontSize = state.fontSize;
      view.term.options.fontFamily = fontFamily;
      view.term.options.lineHeight = lineHeight;
      view.term.options.cursorStyle = cursorStyle;
      view.term.options.cursorBlink = cursorBlink && view.paneId === state.focusedPaneId;
      view.term.options.screenReaderMode = state.settings?.terminalScreenReaderMode === true;
      view.term.options.scrollback = scrollback;
      view.term.options.theme = themeConfig.theme;
      if (view.paneEl) {
        view.paneEl.style.setProperty('--terminal-bg', themeConfig.background);
        view.paneEl.dataset.terminalTheme = themeConfig.id;
        view.paneEl.dataset.terminalThemeTone = themeConfig.isLight ? 'light' : 'dark';
      }
      view.fitDirty = true;
    } catch {
      // ignore
    }
  }
  if (themeChanged) {
    for (const view of state.terminal.values()) {
      if (!view?.term || !view.searchInput?.value || !view.searchEl || view.searchEl.hidden) continue;
      try {
        view.searchAddon?.clearDecorations();
      } catch {
        // ignore
      }
      runPaneSearch(view, { incremental: false });
    }
  }
  scheduleFitAll();
  setTimeout(() => fitAll(), 50);
}

function applySettings(raw) {
  if (!raw || typeof raw !== 'object') return;
  const size = Number(raw.terminalFontSize);
  const prevCustomSignatureBefore = JSON.stringify(normalizeCustomTerminalThemeClient(state.settings?.terminalCustomTheme));
  const prevThemeBefore = state.settings?.terminalTheme;
  const prevFollowUiBefore = state.settings?.terminalThemeFollowUi;
  const prevFontSize = Number(state.fontSize);
  const prevEffectiveTheme = effectiveTerminalThemeId();
  const next = {
    uiTheme: normalizeUiTheme(raw.uiTheme),
    notificationsEnabled: raw.notificationsEnabled !== false,
    notifyOnlyWhenUnfocused: raw.notifyOnlyWhenUnfocused !== false,
    notificationSound: raw.notificationSound !== false,
    commandNotifyEnabled: raw.commandNotifyEnabled !== false,
    commandNotifyThresholdMs: clampCommandNotifyThresholdMs(raw.commandNotifyThresholdMs),
    restorePaneHistory: raw.restorePaneHistory === true,
    terminalFontSize: Number.isFinite(size) ? Math.max(10, Math.min(22, Math.round(size))) : 13,
    terminalFontFamily: normalizeTerminalFontFamily(raw.terminalFontFamily),
    terminalLineHeight: clampTerminalLineHeight(raw.terminalLineHeight),
    terminalTheme: normalizeTerminalTheme(raw.terminalTheme),
    terminalThemeFollowUi:
      raw.terminalThemeFollowUi === undefined ? true : raw.terminalThemeFollowUi === true,
    terminalCustomTheme: normalizeCustomTerminalThemeClient(raw.terminalCustomTheme),
    terminalCursorStyle: normalizeTerminalCursorStyle(raw.terminalCursorStyle),
    terminalCursorBlink: raw.terminalCursorBlink !== false,
    terminalScreenReaderMode: raw.terminalScreenReaderMode === true,
    terminalBell: raw.terminalBell !== false,
    terminalBellNotify: raw.terminalBellNotify === true,
    terminalScrollback: clampTerminalScrollback(raw.terminalScrollback),
    confirmMultilinePaste: raw.confirmMultilinePaste !== false,
    copyOnSelect: raw.copyOnSelect === true,
    magpieAutoStart: raw.magpieAutoStart !== false,
    shellAutoIntegration: raw.shellAutoIntegration === true,
    autoRestartPanes: raw.autoRestartPanes === true,
    shortcuts: normalizeShortcutMap(raw.shortcuts),
    embitDefault: normalizeEmbitDefaultClient(raw.embitDefault),
  };
  const prev = state.settings || {};
  const prevCustomSignature = prevCustomSignatureBefore;
  const nextCustomSignature = JSON.stringify(next.terminalCustomTheme);
  state.settings = next;
  state.fontSize = next.terminalFontSize;
  applyUiTheme();
  updateShortcutHints();
  const nextEffectiveTheme = effectiveTerminalThemeId();
  const appearanceChanged =
    prevFontSize !== next.terminalFontSize ||
    prevEffectiveTheme !== nextEffectiveTheme ||
    normalizeTerminalFontFamily(prev.terminalFontFamily) !== next.terminalFontFamily ||
    clampTerminalLineHeight(prev.terminalLineHeight) !== next.terminalLineHeight ||
    normalizeTerminalTheme(prev.terminalTheme) !== next.terminalTheme ||
    prevCustomSignature !== nextCustomSignature ||
    prev.terminalCursorStyle !== next.terminalCursorStyle ||
    prev.terminalCursorBlink !== next.terminalCursorBlink ||
    prev.terminalScreenReaderMode !== next.terminalScreenReaderMode ||
    prev.terminalScrollback !== next.terminalScrollback;
  const themeChanged =
    prevThemeBefore !== undefined &&
    (prevEffectiveTheme !== nextEffectiveTheme ||
      prevFollowUiBefore !== next.terminalThemeFollowUi ||
      normalizeTerminalTheme(prevThemeBefore) !== next.terminalTheme ||
      prevCustomSignature !== nextCustomSignature);
  if (appearanceChanged) applyTerminalOptions({ themeChanged });
}

async function loadSettings() {
  try {
    const data = await apiFetch('/api/settings');
    if (data?.settings) applySettings(data.settings);
  } catch {
    // keep defaults
  }
}

async function saveSettings(patch) {
  const data = await apiFetch('/api/settings', { method: 'PUT', body: patch });
  if (data?.settings) applySettings(data.settings);
  return data?.settings || null;
}

function notifySystem(title, body, { force = false, paneId = null, sound = undefined } = {}) {
  const settings = state.settings || {};
  if (!force && settings.notificationsEnabled === false) return;
  if (!force && settings.notifyOnlyWhenUnfocused !== false && !document.hidden && document.hasFocus()) return;
  const soundOn = sound === undefined ? settings.notificationSound !== false : Boolean(sound);
  const desktop = window.agentsplitDesktop;
  if (desktop?.notify) {
    try {
      Promise.resolve(
        desktop.notify({ title, body, paneId: paneId || null, silent: !soundOn }),
      ).catch(() => {});
    } catch {
      // ignore
    }
    return;
  }
  try {
    if (typeof Notification === 'undefined') return;
    if (Notification.permission === 'granted') {
      const notification = new Notification(title, { body, silent: !soundOn });
      notification.onclick = () => {
        try {
          window.focus();
        } catch {
          // ignore
        }
        if (paneId) focusPaneById(paneId, { focusTerminal: true });
        try {
          notification.close();
        } catch {
          // ignore
        }
      };
    }
  } catch {
    // ignore
  }
}

function notifyCommandCompletion(view, entry) {
  const decision = commandCompletionDecision(entry, state.settings || {});
  if (!decision) return;
  const meta = state.panes.get(view?.paneId);
  const paneTitle = meta?.title || `窗格 ${view?.paneId || ''}`.trim();
  const command = String(entry.command || '').trim().replace(/\s+/g, ' ').slice(0, 100);
  const statusText = decision.failed
    ? `失败（退出码 ${decision.exitCode}）`
    : '已完成';
  const parts = [
    paneTitle,
    decision.durationMs != null ? formatCommandDuration(decision.durationMs) : '',
    statusText,
    command ? `命令：${command}` : '',
  ].filter(Boolean);
  notifySystem(decision.failed ? '命令执行失败' : '长命令已完成', parts.join(' · '), {
    paneId: view?.paneId || null,
  });
}

function rememberCwd(cwd) {
  if (!cwd) return;
  state.recentCwds = uniqueStrings([cwd, ...state.recentCwds]).slice(0, 8);
  savePrefsDebounced();
}

function projectNameOf(target) {
  const raw = String(target || '');
  const cleaned = raw.replace(/[\\/]+$/, '');
  if (!cleaned) return raw || '工程';
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

function normalizeProjectKey(value) {
  return normalizeProjectKeyClient(value, state.platform);
}

function maybeApplyBoundProfile(projectPath) {
  const target = String(projectPath || '').trim();
  if (!target || !state.ready) return;
  const key = normalizeProjectKey(target);
  if (state.lastProfileProjectKey === key) return;
  state.lastProfileProjectKey = key;
  apiFetch('/api/magpie/profile/apply', { method: 'POST', body: { path: target } })
    .then((result) => {
      if (result?.applied) {
        showToast({
          tone: 'info',
          title: '已应用工程绑定的 Magpie Profile',
          text: result.profile || '',
          timeout: 3200,
        });
      }
    })
    .catch(() => {
      if (state.lastProfileProjectKey === key) state.lastProfileProjectKey = null;
    });
}

function setProjectPath(target, { silent = false } = {}) {
  const next = String(target || '').trim();
  if (!next) return;
  const changed = normalizeProjectKey(next) !== normalizeProjectKey(state.projectPath);
  if (changed) {
    // Persist the outgoing project's layout before switching context.
    previousProjectPath = state.projectPath;
    clearTimeout(workspaceSyncTimer);
    workspaceSyncTimer = null;
    savePrefsNow();
    persistProjectWorkspaceNow(state.projectPath);
  }
  state.projectPath = next;
  updateProjectChip();
  savePrefsDebounced();
  if (!silent) rememberCwd(next);
  if (changed) {
    state.projectSessions = [];
    state.projectSessionsMeta = null;
    state.projectSessionsError = '';
    state.sessionsRequestSeq++;
    state.sessionsInFlight = false;
    state.projectSessionsLoading = false;
    renderProjectSessions();
    if (state.ready) {
      applyProjectWorkspace(next);
      resetProjectFiles();
      refreshProjectSessions({ force: true });
      maybeApplyBoundProfile(next);
      hydrateProjectWorkspace(next);
    }
  }
}

function applyProjectWorkspace(target) {
  const saved = state.workspaceLayouts[normalizeProjectKey(target)];
  const liveIds = activePaneIds();
  if (!liveIds.length) {
    state.layout = null;
    state.focusedPaneId = null;
    state.maximizedPaneId = null;
    state.broadcastTargets = [];
    state.broadcast = false;
    renderWorkspace();
    updateBroadcastUI();
    return false;
  }
  state.layout = reconcileLayout(saved?.layout || null, liveIds);
  const layoutIds = new Set(collectPaneIds(state.layout));
  state.focusedPaneId =
    saved?.focusedPaneId && layoutIds.has(saved.focusedPaneId)
      ? saved.focusedPaneId
      : firstLeaf(state.layout)?.paneId || liveIds[0] || null;
  state.maximizedPaneId =
    saved?.maximizedPaneId && layoutIds.has(saved.maximizedPaneId) ? saved.maximizedPaneId : null;
  state.broadcastTargets = Array.isArray(saved?.broadcastTargets)
    ? saved.broadcastTargets.filter((id) => layoutIds.has(id))
    : [];
  state.broadcast = Boolean(saved?.broadcast && state.broadcastTargets.length);
  if (
    typeof saved?.shellProfileId === 'string' &&
    state.shellProfiles.some((profile) => profile.id === saved.shellProfileId)
  ) {
    state.lastShellProfileId = saved.shellProfileId;
    saveShellProfilePref();
  }
  renderWorkspace();
  updateBroadcastUI();
  return Boolean(state.layout);
}

function syncTrayState() {
  if (!window.agentsplitDesktop?.updateTray) return;
  clearTimeout(traySyncTimer);
  traySyncTimer = setTimeout(() => {
    const panes = activePanes();
    const agentPanes = panes.filter((pane) => pane.agent);
    const projectPath = state.projectPath || state.defaultCwd || '';
    try {
      Promise.resolve(
        window.agentsplitDesktop.updateTray({
          projectPath,
          projectName: projectNameOf(projectPath),
          recentProjects: uniqueStrings([state.projectPath, ...state.recentCwds].filter(Boolean)).slice(0, 10),
          paneCount: panes.length,
          workingCount: agentPanes.filter((pane) => pane.status === 'working').length,
          blockedCount: agentPanes.filter((pane) => pane.status === 'blocked').length,
        }),
      ).catch(() => {});
    } catch {
      // Tray is best-effort.
    }
  }, 250);
}

function updateProjectChip() {
  if (!els.projectChipName || !els.projectChipPath) return;
  const current = state.projectPath || state.defaultCwd || '';
  els.projectChipName.textContent = projectNameOf(current);
  els.projectChipPath.textContent = current;
  els.projectChip.title = `当前工程：${current}\n点击切换工程或选择文件夹（聚焦其他目录的窗格时会自动跟随）`;
  syncTrayState();
}

// ------------------------------------------------------------------ project sessions

function scheduleSessionsRefresh(delay = 350) {
  if (!state.ready) return;
  clearTimeout(state.sessionsRefreshTimer);
  state.sessionsRefreshTimer = setTimeout(() => {
    refreshProjectSessions();
  }, delay);
}

function sessionsPollDelayMs() {
  return windowFocused ? 10000 : 30000;
}

function scheduleSessionsPolling(delay = sessionsPollDelayMs()) {
  if (state.sessionsPollTimer || document.hidden) return;
  state.sessionsPollTimer = setTimeout(async () => {
    state.sessionsPollTimer = null;
    if (document.hidden) return;
    try {
      if (state.ready && !state.sessionsInFlight) await refreshProjectSessions();
    } finally {
      scheduleSessionsPolling();
    }
  }, delay);
}

function startSessionsPolling() {
  if (state.sessionsPollTimer || document.hidden) return;
  scheduleSessionsPolling();
}

function stopSessionsPolling() {
  if (!state.sessionsPollTimer) return;
  clearTimeout(state.sessionsPollTimer);
  state.sessionsPollTimer = null;
}

async function refreshProjectSessions({ force = false } = {}) {
  const project = state.projectPath || state.defaultCwd;
  if (!state.ready || !project) return;
  if (state.sessionsInFlight && !force) return;
  const seq = ++state.sessionsRequestSeq;
  const projectKey = normalizeProjectKey(project);
  state.sessionsInFlight = true;
  if (force) state.sessionsManualRefresh = true;
  if (!state.projectSessions.length) state.projectSessionsLoading = true;
  if (force || !state.projectSessions.length) renderProjectSessions();
  try {
    const data = await apiFetch(
      `/api/projects/sessions?path=${encodeURIComponent(project)}${force ? '&refresh=1' : ''}`,
    );
    if (seq !== state.sessionsRequestSeq) return;
    if (normalizeProjectKey(state.projectPath || state.defaultCwd) !== projectKey) return;
    state.projectSessions = Array.isArray(data.sessions) ? data.sessions : [];
    state.projectSessionsMeta = {
      projectPath: data.projectPath,
      scannedAt: data.scannedAt,
      processScan: data.processScan,
      processScanStatus: data.processScanStatus || null,
      diagnostics: data.diagnostics || null,
    };
    state.projectSessionsError = '';
  } catch (err) {
    if (seq !== state.sessionsRequestSeq) return;
    state.projectSessionsError = err?.message || '扫描失败';
  } finally {
    if (seq === state.sessionsRequestSeq) {
      state.sessionsInFlight = false;
      state.projectSessionsLoading = false;
      state.sessionsManualRefresh = false;
    }
    renderProjectSessions();
  }
}

function sessionKey(session) {
  return `${session.source}:${session.source === 'pane' ? session.paneId : session.pid}:${session.agent?.id || ''}`;
}

function visibleProjectSessions() {
  const result = [];
  for (const session of state.projectSessions || []) {
    if (session.source !== 'pane') {
      result.push(session);
      continue;
    }
    const live = state.panes.get(session.paneId);
    if (!live || !live.agent) continue;
    result.push({
      ...session,
      agent: live.agent,
      status: live.status || 'unknown',
      statusRule: live.statusRule ?? session.statusRule,
      statusSource: live.statusSource ?? session.statusSource,
      cwd: live.cwd || session.cwd,
      title: live.title || session.title,
    });
  }
  return result;
}

function focusPaneById(paneId, { focusTerminal: shouldFocus = true } = {}) {
  if (!state.panes.has(paneId)) return false;
  if (state.maximizedPaneId && state.maximizedPaneId !== paneId) {
    state.maximizedPaneId = null;
    applyMaximizedClasses();
    updateAllPaneUI();
    scheduleFitAll();
  }
  setFocus(paneId, { focusTerminal: shouldFocus });
  return true;
}

function sessionScanProblem(meta = state.projectSessionsMeta) {
  const scanStatus = meta?.processScanStatus || null;
  if (!scanStatus?.enabled) return '';
  if (scanStatus.lastError && (!scanStatus.lastSuccessAt || scanStatus.lastErrorAt > scanStatus.lastSuccessAt)) {
    return `进程扫描异常：${scanStatus.lastError}`;
  }
  if (scanStatus.stale) return '进程快照较旧，等待后台扫描更新';
  return '';
}

function renderProjectSessions() {
  if (!els.projectSessions) return;
  const sessions = visibleProjectSessions();
  const count = sessions.length;
  if (els.sessionCount) els.sessionCount.textContent = String(count);

  let sessionsHtml = '';
  const scanProblem = sessionScanProblem();
  const scanOff = state.projectSessionsMeta && state.projectSessionsMeta.processScan === false;
  if (state.projectSessionsLoading && count === 0) {
    sessionsHtml = '<div class="sidebar-empty">正在扫描当前工程中正在运行的 agent…</div>';
  } else if (count === 0) {
    const message = state.projectSessionsError
      ? `扫描失败：${esc(state.projectSessionsError)}`
      : scanProblem
        ? `${esc(scanProblem)}。已回退到窗格 / 标题识别。`
        : scanOff
          ? '进程树识别已关闭，当前仅能发现本应用窗格中的 agent。'
          : '当前工程未发现运行中的 agent。在任意终端里进入该工程并运行 claude / codex 等，会自动出现在这里。';
    sessionsHtml = `<div class="sidebar-empty">${message}</div>`;
  } else {
    sessionsHtml = sessions
      .map((session) => {
        const agent = session.agent || {};
        const isPane = session.source === 'pane';
        const statusLabel = isPane ? STATUS_TEXT[session.status] || '已识别' : '外部会话';
        const statusCls = isPane ? `st-${session.status}` : 'st-external';
        const loc = isPane ? `窗格 ${session.paneId}` : `外部 · PID ${session.pid}`;
        const detail = isPane
          ? session.cwd
          : `${session.terminalHint || '外部终端'} · ${session.cwd}`;
        const title = isPane
          ? `点击聚焦窗格 ${session.paneId}（${agent.name || ''}）`
          : `查看外部 ${agent.name || 'agent'} 进程（PID ${session.pid}）`;
        const locCls = isPane ? (session.status === 'blocked' ? 'is-blocked' : '') : '';
        return `
          <button class="session-row ${isPane ? `st-${session.status}` : 'is-external'}" type="button" data-session-key="${esc(sessionKey(session))}" title="${esc(title)}">
            <span class="row-glyph" style="--agent-color:${esc(agent.color || '#94a3b8')}">${esc(agent.glyph || '•')}</span>
            <span class="row-main">
              <span class="row-top">
                <span class="row-name">${esc(agent.name || 'Agent')}</span>
                <span class="session-loc ${locCls}">${esc(loc)}</span>
              </span>
              <span class="row-sub">
                <span class="row-state ${statusCls}">${esc(statusLabel)}</span>
                <span class="row-source">· ${esc(detail)}</span>
              </span>
            </span>
            ${isPane ? '<span class="row-dot"></span>' : '<span class="dir-arrow">›</span>'}
          </button>`;
      })
      .join('');
    if (scanProblem) {
      sessionsHtml += `<button class="session-scan-warning" type="button" data-session-diagnostics><span>${esc(scanProblem)} · 已回退到窗格识别</span><span class="link-btn">查看诊断 →</span></button>`;
    }
  }
  if (state.projectSessionsHtml !== sessionsHtml) {
    state.projectSessionsHtml = sessionsHtml;
    els.projectSessions.innerHTML = sessionsHtml;
  }

  const meta = state.projectSessionsMeta;
  if (els.sessionsRefreshBtn) {
    const manualRefreshing = Boolean(state.sessionsManualRefresh);
    els.sessionsRefreshBtn.disabled = manualRefreshing;
    els.sessionsRefreshBtn.classList.toggle('is-busy', manualRefreshing);
    els.sessionsRefreshBtn.setAttribute('aria-busy', manualRefreshing ? 'true' : 'false');
    if (manualRefreshing) {
      els.sessionsRefreshBtn.title = '正在刷新当前工程 Agent 扫描…';
    } else if (meta?.scannedAt) {
      let when = '';
      try {
        when = new Date(meta.scannedAt).toLocaleTimeString('zh-CN', { hour12: false });
      } catch {
        when = '';
      }
      els.sessionsRefreshBtn.title = `立即刷新当前工程 Agent 扫描${when ? `（上次：${when}）` : ''}`;
    } else {
      els.sessionsRefreshBtn.title = '立即刷新当前工程 Agent 扫描';
    }
  }
  if (els.sessionsDiagnosticsBtn) {
    const hasIssue = Boolean(state.projectSessionsError || scanProblem);
    const scanLabel = state.projectSessionsError
      ? '扫描失败'
      : scanOff
        ? '进程扫描已关闭'
        : scanProblem
          ? scanProblem
          : meta?.processScanStatus?.healthy
            ? '扫描正常'
            : '';
    els.sessionsDiagnosticsBtn.classList.toggle('has-warning', hasIssue);
    els.sessionsDiagnosticsBtn.title = `查看 Agent 分析定位诊断${scanLabel ? `（${scanLabel}）` : ''}`;
    els.sessionsDiagnosticsBtn.setAttribute(
      'aria-label',
      `查看 Agent 分析定位诊断${scanLabel ? `，${scanLabel}` : ''}`,
    );
  }

  const badge = els.projectRunningBadge;
  if (badge) {
    if (count > 0) {
      const hasBlocked = sessions.some((s) => s.source === 'pane' && s.status === 'blocked');
      badge.hidden = false;
      badge.classList.toggle('has-blocked', hasBlocked);
      badge.textContent = `${count} 运行中`;
      badge.title = sessions
        .map((s) => `${s.agent?.name || 'Agent'} · ${s.source === 'pane' ? `窗格 ${s.paneId}` : `外部 PID ${s.pid}`}`)
        .join('\n');
    } else {
      badge.hidden = true;
      badge.textContent = '';
    }
  }
}

function identitySourceLabel(via, matched) {
  const labels = {
    executable: '可执行文件',
    wrapper: '包装器参数',
    package: '包路径',
    title: '窗口标题',
    screen: '屏幕输出',
    manual: '手动指定',
  };
  if (!via) return '';
  return [labels[via] || via, matched].filter(Boolean).join(' · ');
}

function openExternalResumeConfirmModal(session, resumeSession) {
  const agentId = session?.agent?.id;
  const isClaude = agentId === 'claude';
  const html = `
    ${modalHeader('继续外部会话到应用窗格', '原外部终端进程不会被关闭或修改')}
    <div class="modal-body">
      <div class="manual-note">
        当前外部会话仍在运行（PID ${esc(session?.pid || '')}）。两个进程同时恢复并写入同一个会话记录文件可能导致对话分支交错。建议先在外部终端退出该会话，${isClaude ? '或对 Claude Code 使用默认的分叉会话模式' : '确认原会话已退出后再继续'}。
      </div>
      ${isClaude ? `<label class="settings-check" style="margin-top:10px;display:flex;gap:8px;align-items:center">
        <input type="checkbox" id="external-resume-fork" checked />
        <span>分叉为新会话（Claude <code>--fork-session</code>，不改动原会话文件，推荐）</span>
      </label>` : ''}
    </div>
    <div class="modal-foot">
      <button class="btn btn-ghost" type="button" data-modal-close>取消</button>
      <button class="btn btn-primary" type="button" id="external-resume-confirm">继续</button>
    </div>`;
  openModal({
    html,
    small: true,
    onMount(modal, close) {
      modal.querySelector('#external-resume-confirm')?.addEventListener('click', () => {
        const fork = Boolean(isClaude && modal.querySelector('#external-resume-fork')?.checked);
        close({ restoreFocus: false, silent: true });
        resumeExternalSessionPane(session, { ...resumeSession, fork });
      });
    },
  });
}

async function resumeExternalSessionPane(session, resumeSession) {
  const agentId = session?.agent?.id;
  if (!agentId || !resumeSession?.id) return;
  if (atPaneLimit()) {
    showToast({
      tone: 'warning',
      title: '已达到窗格上限',
      text: `最多同时打开 ${state.maxPanes} 个窗格，请先关闭一个窗格。`,
    });
    return;
  }
  const focused = state.panes.get(state.focusedPaneId) || null;
  const targetId = focused?.id && findLeaf(state.layout, focused.id) ? focused.id : rightmostLeaf(state.layout)?.paneId || null;
  const launchProject = state.projectPath || session.cwd || state.defaultCwd;
  const pendingSpawn = beginPendingSpawn({
    targetId,
    dir: 'row',
    adapterId: agentId,
    projectPath: launchProject,
  });
  try {
    const { pane } = await apiFetch('/api/panes', {
      method: 'POST',
      body: {
        adapterId: agentId,
        cwd: session.cwd || launchProject,
        projectPath: launchProject,
        resumeSession,
        title: `${session.agent?.name || agentId} · 继续会话`,
      },
    });
    clearPendingSpawn(pendingSpawn);
    if (state.panes.has(pane.id)) upsertPane(pane);
    else insertPane(pane, { targetId, dir: 'row' });
    if (paneBelongsToProject(pane)) focusTerminal(pane.id);
    scheduleSessionsRefresh(300);
  } catch (err) {
    clearPendingSpawn(pendingSpawn);
    showToast({ tone: 'error', title: '继续会话失败', text: err?.message || '无法启动窗格' });
  }
}

function openExternalSessionModal(session) {
  const parentProcesses = Array.isArray(session.parentProcesses) ? session.parentProcesses : null;
  const chain =
    (parentProcesses?.length
      ? parentProcesses.map((item) => `${item.name} (PID ${item.pid})`).join(' → ')
      : (session.parentChain || []).join(' → ')) || '—';
  const startedText = formatLocalTimestamp(session.startedAt);
  const identityText = identitySourceLabel(session.identitySource, session.identityMatched);
  const diagnosticText = [
    'AgentSplit 会话诊断',
    `智能体: ${session.agent.name} (${session.agent.id})`,
    `位置: 外部 · PID ${session.pid}`,
    `工作目录: ${session.cwd || '—'}`,
    `所在终端: ${session.terminalHint || '外部终端（未识别）'}`,
    `识别依据: ${identityText || '—'}`,
    `启动时间: ${startedText || '—'}`,
    `PID: ${session.pid} · PPID: ${session.ppid || '—'}`,
    `父进程链: ${chain}`,
    `命令行: ${session.commandLine || '—'}`,
  ].join('\n');
  const agentId = session.agent?.id || '';
  const canResume = agentId === 'claude' || agentId === 'codex' || agentId === 'opencode';
  const note = canResume
    ? 'AgentSplit 通过进程树与工作目录发现了它，但外部终端的 PTY 由其他应用托管，无法直接接管或镜像已有窗格。可在本应用中打开同一工程的新窗格，或继续此 agent 最近的会话。'
    : 'AgentSplit 通过进程树与工作目录发现了它，但外部终端的 PTY 由其他应用托管，无法直接接管或镜像已有窗格。可在本应用中打开同一工程的新窗格。';
  const html = `
    ${modalHeader(`${session.agent.name} · 外部会话`, '该 agent 正在 AgentSplit 之外运行，但工作目录位于当前工程中。')}
    <div class="modal-body">
      <div class="manual-note">${esc(note)}</div>
      ${canResume ? '<div class="external-resume" id="external-resume-box" hidden></div>' : ''}
      <div class="detail-list">
        <div class="detail-key">智能体</div><div class="detail-val">${esc(session.agent.glyph)} ${esc(session.agent.name)}</div>
        <div class="detail-key">位置</div><div class="detail-val">外部 · PID ${esc(session.pid)}${session.ppid ? `（PPID ${esc(session.ppid)}）` : ''}</div>
        <div class="detail-key">工作目录</div><div class="detail-val">${esc(session.cwd)}</div>
        <div class="detail-key">所在终端</div><div class="detail-val">${esc(session.terminalHint || '外部终端（未识别具体终端类型）')}</div>
        <div class="detail-key">启动时间</div><div class="detail-val">${esc(startedText || '—')}</div>
        ${identityText ? `<div class="detail-key">识别依据</div><div class="detail-val">${esc(identityText)}</div>` : ''}
        <div class="detail-key">父进程链</div><div class="detail-val">${esc(chain)}</div>
      </div>
      <div class="form-label"><span>命令行</span></div>
      <pre class="cmd-block">${esc(session.commandLine || '—')}</pre>
    </div>
    <div class="modal-foot">
      <button class="btn btn-ghost btn-mini" type="button" id="external-copy-pid">复制 PID</button>
      ${session.commandLine ? '<button class="btn btn-ghost btn-mini" type="button" id="external-copy-command">复制命令行</button>' : ''}
      <button class="btn btn-ghost btn-mini" type="button" id="external-copy-diagnostics">复制诊断信息</button>
      <span class="foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-modal-close>关闭</button>
      <button class="btn btn-primary" type="button" id="external-launch">在工程中启动新窗格…</button>
      ${canResume ? '<button class="btn btn-primary" type="button" id="external-resume-btn" hidden disabled>继续此会话</button>' : ''}
    </div>`;
  openModal({
    html,
    onMount(modal, close) {
      const copy = async (text, successTitle) => {
        const ok = await writeClipboard(text);
        showToast({
          tone: ok === false ? 'warning' : 'success',
          title: ok === false ? '复制失败' : successTitle,
          text: ok === false ? '无法写入系统剪贴板' : text.slice(0, 120),
          timeout: 2400,
        });
      };
      modal.querySelector('#external-copy-pid')?.addEventListener('click', () => copy(String(session.pid), '已复制 PID'));
      modal
        .querySelector('#external-copy-command')
        ?.addEventListener('click', () => copy(String(session.commandLine || ''), '已复制命令行'));
      modal.querySelector('#external-copy-diagnostics')?.addEventListener('click', () => copy(diagnosticText, '已复制会话诊断信息'));
      const launchBtn = modal.querySelector('#external-launch');
      launchBtn.addEventListener('click', () => {
        close({ restoreFocus: false, silent: true });
        openLaunchModal(session.agent.id, { cwd: session.cwd || state.projectPath });
      });
      if (canResume) {
        const resumeBox = modal.querySelector('#external-resume-box');
        const resumeBtn = modal.querySelector('#external-resume-btn');
        let resumeSession = null;
        const params = new URLSearchParams({
          agent: agentId,
          cwd: session.cwd || '',
          startedAt: String(session.startedAt || 0),
        });
        if (state.projectPath) params.set('path', state.projectPath);
        apiFetch(`/api/projects/sessions/external-resume?${params.toString()}`)
          .then((data) => {
            if (!modal.isConnected || !resumeBox || !resumeBtn) return;
            resumeBox.hidden = false;
            if (data?.available && data.resumeSession?.id) {
              resumeSession = data.resumeSession;
              const updatedText = formatLocalTimestamp(data.session?.updatedAt || 0);
              resumeBox.classList.add('is-available');
              resumeBox.innerHTML = `<div class="external-resume-title">找到可继续的会话</div><div class="external-resume-text">${esc(updatedText ? `最后活动：${updatedText}。` : '')}将在新窗格中继续该会话（外部终端里的进程不会被影响）。</div>`;
              resumeBtn.hidden = false;
              resumeBtn.disabled = false;
              launchBtn.classList.remove('btn-primary');
              launchBtn.classList.add('btn-ghost');
            } else {
              resumeBox.innerHTML =
                '<div class="external-resume-text">未找到可继续的会话记录（可能尚未产生记录，或该会话已被其他窗格使用）。</div>';
            }
          })
          .catch((err) => {
            if (!modal.isConnected || !resumeBox) return;
            resumeBox.hidden = false;
            resumeBox.classList.add('is-error');
            resumeBox.innerHTML = `<div class="external-resume-text">查找可继续的会话失败：${esc(err?.message || '未知错误')}</div>`;
          });
        resumeBtn?.addEventListener('click', () => {
          if (!resumeSession) return;
          resumeBtn.disabled = true;
          close({ restoreFocus: false, silent: true });
          openExternalResumeConfirmModal(session, resumeSession);
        });
      }
    },
  });
}

function openSessionsDiagnosticsModal() {
  const html = `
    ${modalHeader('Agent 分析定位诊断', '查看进程扫描健康度、候选过滤统计与当前会话；用于定位“为什么没有发现某个 Agent”。')}
    <div class="modal-body">
      <div id="sessions-diagnostics-body"><div class="window-hint">正在刷新并读取诊断信息…</div></div>
      <div class="form-error" id="sessions-diagnostics-error" hidden></div>
    </div>
    <div class="modal-foot">
      <button class="btn btn-ghost btn-mini" type="button" id="sessions-diag-copy" disabled>复制诊断信息</button>
      <button class="btn btn-mini" type="button" id="sessions-diag-refresh">重新扫描</button>
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    onMount(modal, close) {
      const bodyEl = modal.querySelector('#sessions-diagnostics-body');
      const errorEl = modal.querySelector('#sessions-diagnostics-error');
      const copyBtn = modal.querySelector('#sessions-diag-copy');
      const refreshBtn = modal.querySelector('#sessions-diag-refresh');
      let diagnosticText = '';
      const renderDiagnostics = () => {
        const meta = state.projectSessionsMeta || {};
        const scanStatus = meta.processScanStatus || null;
        const diagnostics = meta.diagnostics || null;
        const sessions = visibleProjectSessions();
        const scanProblem = sessionScanProblem(meta);
        const project = state.projectPath || state.defaultCwd || '';
        const scannedAtText = formatLocalTimestamp(meta.scannedAt);
        const scanState = state.projectSessionsError
          ? '扫描失败'
          : meta.processScan === false
            ? '已关闭（仅窗格识别）'
            : meta.processScan !== true
              ? '尚未扫描'
              : scanStatus
                ? scanStatus.healthy
                  ? '正常'
                  : scanProblem || '等待首次快照'
                : '扫描状态未知';
        const scanTone = state.projectSessionsError
          ? 'bad'
          : meta.processScan === false || meta.processScan !== true
            ? 'warn'
            : scanProblem
              ? 'bad'
              : scanStatus?.healthy
                ? 'good'
                : 'warn';
        const scanBadgeHtml = `<span class="diag-status diag-status-${scanTone}">${esc(scanState)}</span>`;
        const lastSnapshotText = scanStatus?.lastSnapshotAt
          ? `${formatLocalTimestamp(scanStatus.lastSnapshotAt)} · ${scanStatus.snapshotProcesses ?? '—'} 个进程 · 耗时 ${scanStatus.lastDurationMs ?? '—'}ms`
          : '—';
        const scannerText = scanStatus
          ? `${scanStatus.enabled ? (scanStatus.suspended ? '已暂停（无前台连接）' : '已启用') : '未启用'} · ${scanStatus.mode || '—'} · 间隔 ${scanStatus.intervalMs || '—'}ms · cwd 缓存 ${scanStatus.cwdCacheSize ?? '—'}`
          : '—';
        const scanDetailText = diagnostics
          ? `耗时 ${diagnostics.durationMs}ms · ${diagnostics.scanRefreshed ? '本次已刷新快照' : '复用最近快照'} · 快照 ${diagnostics.snapshotProcesses} 进程`
          : '—';
        const candidateText = diagnostics
          ? `窗格 ${diagnostics.sessionPanes} · 缺 cwd 候选 ${diagnostics.missingCwdChecked} · 补全 ${diagnostics.missingCwdResolved} · 排除近期窗格 PID ${diagnostics.recentExcludedPids}`
          : '—';
        const hints = [];
        if (state.projectSessionsError) {
          hints.push(`请求失败：${state.projectSessionsError}。可在顶栏重新选择工程后重试。`);
        }
        if (meta.processScan === false) hints.push('进程树识别已关闭：只能发现本应用窗格，无法发现外部终端里的 Agent。');
        if (scanStatus?.enabled && scanProblem) hints.push(scanProblem);
        if (diagnostics && diagnostics.missingCwdChecked > diagnostics.missingCwdResolved) {
          hints.push(
            `有 ${diagnostics.missingCwdChecked - diagnostics.missingCwdResolved} 个 Agent 候选进程未能读取工作目录，无法判断是否位于当前工程（权限不足、进程已退出或系统结构/架构不支持）。`,
          );
        }
        if (diagnostics && diagnostics.recentExcludedPids > 0) {
          hints.push(`近期关闭窗格的 ${diagnostics.recentExcludedPids} 个 PID 正在临时排除，避免把退出中的进程误报为外部会话。`);
        }
        const sessionRows = sessions.length
          ? sessions
              .map((session) => {
                const isPane = session.source === 'pane';
                const location = isPane ? `窗格 ${session.paneId}` : `外部 PID ${session.pid}`;
                const status = isPane ? STATUS_TEXT[session.status] || '已识别' : '外部会话';
                const where = session.terminalHint || (isPane ? '本应用' : '外部终端');
                const identity = identitySourceLabel(session.identitySource, session.identityMatched);
                const metaLine = [status, where, session.cwd || '—', identity ? `识别：${identity}` : '']
                  .filter(Boolean)
                  .join(' · ');
                return `
                  <button class="diag-session-row" type="button" data-diag-session="${esc(sessionKey(session))}">
                    <span class="row-glyph" style="--agent-color:${esc(session.agent?.color || '#94a3b8')}">${esc(session.agent?.glyph || '•')}</span>
                    <span class="diag-session-main">
                      <strong>${esc(session.agent?.name || 'Agent')} · ${esc(location)}</strong>
                      <span>${esc(metaLine)}</span>
                    </span>
                    <span class="diag-session-go">${isPane ? '聚焦' : '详情'} →</span>
                  </button>`;
              })
              .join('')
          : '<div class="project-empty">当前工程没有发现会话。</div>';
        bodyEl.innerHTML = `
          <div class="detail-list diag-detail-list">
            <div class="detail-key">当前工程</div><div class="detail-val">${esc(project)}</div>
            <div class="detail-key">上次扫描</div><div class="detail-val">${esc(scannedAtText || '尚未扫描')}</div>
            <div class="detail-key">进程扫描</div><div class="detail-val">${scanBadgeHtml}</div>
            <div class="detail-key">扫描器</div><div class="detail-val">${esc(scannerText)}</div>
            <div class="detail-key">最近快照</div><div class="detail-val">${esc(lastSnapshotText)}</div>
            <div class="detail-key">本次扫描</div><div class="detail-val">${esc(scanDetailText)}</div>
            <div class="detail-key">候选处理</div><div class="detail-val">${esc(candidateText)}</div>
          </div>
          ${hints.length ? `<div class="diag-hints">${hints.map((hint) => `<div class="diag-hint">${esc(hint)}</div>`).join('')}</div>` : ''}
          <div class="form-label"><span>当前会话（${sessions.length}）</span><span class="hint">点击行可聚焦窗格或查看外部进程详情</span></div>
          <div class="diag-session-list">${sessionRows}</div>`;
        diagnosticText = [
          'AgentSplit 分析定位诊断',
          `工程: ${project}`,
          `扫描时间: ${scannedAtText || '—'}`,
          `进程扫描: ${scanState}`,
          `扫描器: ${scannerText}`,
          `最近快照: ${lastSnapshotText}`,
          `本次扫描: ${scanDetailText}`,
          `候选处理: ${candidateText}`,
          ...hints.map((hint) => `提示: ${hint}`),
          `会话 (${sessions.length}):`,
          ...sessions.map((session) => {
            const isPane = session.source === 'pane';
            const identity = identitySourceLabel(session.identitySource, session.identityMatched);
            const status = isPane ? STATUS_TEXT[session.status] || '已识别' : '外部会话';
            const where = session.terminalHint || (isPane ? '本应用' : '外部终端');
            return `- ${session.agent?.name || 'Agent'} · ${isPane ? `窗格 ${session.paneId}` : `外部 PID ${session.pid}`} · ${status} · ${where} · ${session.cwd || '—'}${identity ? ` · 识别 ${identity}` : ''}`;
          }),
        ].join('\n');
      };
      const setLoading = (busy) => {
        refreshBtn.disabled = busy;
        refreshBtn.textContent = busy ? '扫描中…' : '重新扫描';
        copyBtn.disabled = busy || !diagnosticText;
        bodyEl.setAttribute('aria-busy', busy ? 'true' : 'false');
      };
      const load = async (force = true) => {
        setLoading(true);
        errorEl.hidden = true;
        if (!state.projectSessionsMeta) bodyEl.innerHTML = '<div class="window-hint">正在刷新并读取诊断信息…</div>';
        try {
          await refreshProjectSessions({ force });
        } catch (err) {
          errorEl.textContent = err?.message || '刷新失败';
          errorEl.hidden = false;
        }
        if (!modal.isConnected) return;
        renderDiagnostics();
        setLoading(false);
      };
      bodyEl.addEventListener('click', (event) => {
        const row = event.target.closest('[data-diag-session]');
        if (!row) return;
        const session = visibleProjectSessions().find((item) => sessionKey(item) === row.dataset.diagSession);
        if (!session) return;
        if (session.source === 'pane') {
          close({ restoreFocus: false, silent: true });
          focusPaneById(session.paneId, { focusTerminal: true });
        } else {
          close({ restoreFocus: false, silent: true });
          openExternalSessionModal(session);
        }
      });
      refreshBtn.addEventListener('click', () => load(true));
      copyBtn.addEventListener('click', async () => {
        const ok = await writeClipboard(diagnosticText);
        showToast({
          tone: ok === false ? 'warning' : 'success',
          title: ok === false ? '复制诊断信息失败' : '已复制分析定位诊断',
          timeout: 2400,
        });
      });
      load(true);
    },
  });
}

// ------------------------------------------------------------------ terminals

function createPaneView(paneId) {
  const existing = state.terminal.get(paneId);
  if (existing) return existing;
  const paneEl = document.createElement('section');
  paneEl.className = 'pane';
  paneEl.dataset.paneId = paneId;
  const searchHistoryId = `pane-search-history-${String(paneId).replace(/[^A-Za-z0-9_-]/g, '_')}`;
  paneEl.innerHTML = `
    <header class="pane-header" data-role="header"></header>
    <div class="pane-body">
      <div class="terminal-wrap"><div class="terminal-host" data-role="host"></div></div>
      <button class="pane-scroll-bottom" data-role="scroll-bottom" type="button" title="滚动到底部" aria-label="滚动到底部" hidden>↓</button>
      <div class="pane-search" data-role="search" hidden>
        <input class="pane-search-input" data-role="search-input" type="text" list="${searchHistoryId}" placeholder="在终端中搜索" spellcheck="false" autocomplete="off" aria-label="在终端中搜索" />
        <button class="pane-search-btn pane-search-toggle" type="button" data-search-toggle="caseSensitive" title="区分大小写 (Alt+C)" aria-label="区分大小写" aria-pressed="false">Aa</button>
        <button class="pane-search-btn pane-search-toggle" type="button" data-search-toggle="wholeWord" title="全词匹配 (Alt+W)" aria-label="全词匹配" aria-pressed="false">W</button>
        <button class="pane-search-btn pane-search-toggle" type="button" data-search-toggle="regex" title="正则表达式 (Alt+R)" aria-label="正则表达式" aria-pressed="false">.*</button>
        <span class="pane-search-count" data-role="search-count"></span>
        <button class="pane-search-btn" type="button" data-search-action="prev" title="上一个 (Shift+Enter)" aria-label="上一个">↑</button>
        <button class="pane-search-btn" type="button" data-search-action="next" title="下一个 (Enter)" aria-label="下一个">↓</button>
        <button class="pane-search-btn" type="button" data-search-action="export" title="导出搜索结果" aria-label="导出搜索结果">⤓</button>
        <button class="pane-search-btn" type="button" data-search-action="close" title="关闭 (Esc)" aria-label="关闭搜索">✕</button>
        <datalist id="${searchHistoryId}" data-role="search-history"></datalist>
      </div>
      <div class="pane-exit" data-role="exit" hidden></div>
    </div>`;
  const headerEl = paneEl.querySelector('[data-role="header"]');
  const host = paneEl.querySelector('[data-role="host"]');
  const scrollBottomEl = paneEl.querySelector('[data-role="scroll-bottom"]');
  const exitEl = paneEl.querySelector('[data-role="exit"]');
  const searchEl = paneEl.querySelector('[data-role="search"]');
  const searchInput = paneEl.querySelector('[data-role="search-input"]');
  const searchCount = paneEl.querySelector('[data-role="search-count"]');
  const searchHistoryEl = paneEl.querySelector('[data-role="search-history"]');
  const view = {
    paneId,
    paneEl,
    headerEl,
    resourceEl: null,
    conflictEl: null,
    host,
    exitEl,
    searchEl,
    searchInput,
    searchCount,
    searchHistoryEl,
    searchAddon: null,
    bellDisposable: null,
    writeBacklog: [],
    writeBacklogChars: 0,
    terminalWriting: false,
    pendingReplayQueue: [],
    searchResults: null,
    searchInvalidRegex: null,
    searchResultsDisposable: null,
    searchDebounceTimer: null,
    webgl: null,
    webglRecoveryTimer: null,
    webglHealthyTimer: null,
    webglRecoveryAttempts: 0,
    webglDisabled: false,
    webglContextLostHandler: null,
    commandMarks: [],
    commandMarkSeq: 0,
    commandMarkEpoch: 0,
    pendingCommandMark: null,
    activeCommandMark: null,
    lastCommandMark: null,
    oscMarkDisposables: [],
    term: null,
    fit: null,
    ro: null,
    lastCols: 0,
    lastRows: 0,
    lastFitWidth: 0,
    lastFitHeight: 0,
    fitDirty: true,
    lastHeaderKey: '',
    lastExitKey: '',
    lastUserInputAt: 0,
    scrollBottomRaf: 0,
    disposed: false,
    recordStart: 0,
    recordFrames: [],
    recordLastText: '',
    recordChars: 0,
    recordInitTimer: null,
    recordTimer: null,
    recordDirty: false,
    recordLimited: false,
    scrollBottomEl,
    scrollDisposable: null,
    writeParsedDisposable: null,
    selectionDisposable: null,
    copyOnSelectTimer: null,
    lastAutoCopied: '',
  };
  state.terminal.set(paneId, view);
  state.paneEls.set(paneId, paneEl);
  syncPaneSearchToggles(view);
  refreshSearchHistoryDatalists();

  host.addEventListener(
    'keydown',
    () => {
      view.lastUserInputAt = Date.now();
    },
    true,
  );
  host.addEventListener(
    'beforeinput',
    () => {
      view.lastUserInputAt = Date.now();
    },
    true,
  );
  host.addEventListener(
    'compositionstart',
    () => {
      view.lastUserInputAt = Date.now();
    },
    true,
  );
  host.addEventListener(
    'compositionupdate',
    () => {
      view.lastUserInputAt = Date.now();
    },
    true,
  );
  host.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    setFocus(paneId, { focusTerminal: false });
    openContextMenu(paneId, event.clientX, event.clientY);
  });
  paneEl.addEventListener('dragover', (event) => {
    if (!eventHasFiles(event)) return;
    event.preventDefault();
    try {
      event.dataTransfer.dropEffect = 'copy';
    } catch {
      // ignore
    }
    paneEl.classList.add('is-dragover');
  });
  paneEl.addEventListener('dragstart', (event) => {
    const handle = event.target.closest?.('[data-role="drag-handle"]');
    if (!handle) return;
    state.dragPaneId = paneId;
    paneEl.classList.add('is-dragging');
    try {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('application/x-agentsplit-pane', paneId);
      event.dataTransfer.setData('text/plain', paneId);
    } catch {
      // ignore DataTransfer limitations
    }
    closeContextMenu();
  });
  paneEl.addEventListener('dragend', () => {
    paneEl.classList.remove('is-dragging');
    clearPaneDragState();
  });
  paneEl.addEventListener('dragleave', (event) => {
    if (!paneEl.contains(event.relatedTarget)) {
      paneEl.classList.remove('is-dragover');
      setPaneDropZone(paneEl, '');
    }
  });
  paneEl.addEventListener('dragover', (event) => {
    if (!state.dragPaneId || state.dragPaneId === paneId) return;
    const types = Array.from(event.dataTransfer?.types || []);
    if (!types.includes('application/x-agentsplit-pane')) return;
    event.preventDefault();
    try {
      event.dataTransfer.dropEffect = 'move';
    } catch {
      // ignore
    }
    setPaneDropZone(paneEl, paneDropZone(paneEl, event));
  });
  paneEl.addEventListener('drop', (event) => {
    const types = Array.from(event.dataTransfer?.types || []);
    if (state.dragPaneId && state.dragPaneId !== paneId && types.includes('application/x-agentsplit-pane')) {
      event.preventDefault();
      event.stopPropagation();
      const sourceId = state.dragPaneId;
      const zone = paneDropZone(paneEl, event);
      clearPaneDragState();
      movePaneRelative(sourceId, paneId, zone);
      return;
    }
    if (!eventHasFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    paneEl.classList.remove('is-dragover');
    handleFileDrop(paneId, event);
  });
  searchInput.addEventListener('input', () => {
    clearTimeout(view.searchDebounceTimer);
    view.searchDebounceTimer = null;
    if (!searchInput.value) {
      runPaneSearch(view, { incremental: true });
      return;
    }
    view.searchDebounceTimer = setTimeout(() => {
      view.searchDebounceTimer = null;
      if (!view.disposed) runPaneSearch(view, { incremental: true });
    }, 80);
  });
  searchInput.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.altKey && !event.ctrlKey && !event.metaKey) {
      const toggle = { c: 'caseSensitive', w: 'wholeWord', r: 'regex' }[String(event.key || '').toLowerCase()];
      if (toggle) {
        event.preventDefault();
        event.stopPropagation();
        togglePaneSearchOption(view, toggle);
        return;
      }
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closePaneSearch(view);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      runPaneSearch(view, { previous: event.shiftKey });
    }
  });
  searchEl.addEventListener('click', (event) => {
    const toggleBtn = event.target.closest('[data-search-toggle]');
    if (toggleBtn) {
      event.preventDefault();
      event.stopPropagation();
      togglePaneSearchOption(view, toggleBtn.dataset.searchToggle);
      searchInput.focus();
      return;
    }
    const button = event.target.closest('[data-search-action]');
    if (!button) return;
    event.preventDefault();
    event.stopPropagation();
    const action = button.dataset.searchAction;
    if (action === 'close') {
      closePaneSearch(view);
      return;
    }
    if (action === 'export') {
      exportPaneSearchResults(view);
      searchInput.focus();
      return;
    }
    runPaneSearch(view, { previous: action === 'prev' });
    searchInput.focus();
  });
  scrollBottomEl.addEventListener('click', () => {
    try {
      view.term?.scrollToBottom();
    } catch {
      // ignore
    }
    updatePaneScrollBottom(view);
    focusTerminal(paneId);
  });
  host.addEventListener('mousedown', (event) => {
    if (event.button === 1) {
      event.preventDefault();
      pasteIntoPane(paneId);
      return;
    }
    if (event.button === 0) setFocus(paneId, { focusTerminal: false });
  });
  paneEl.addEventListener('focusin', () => {
    if (state.focusedPaneId !== paneId) setFocus(paneId, { focusTerminal: false });
  });
  paneEl.addEventListener('mousedown', (event) => {
    if (event.target.closest('button')) return;
    if (event.button === 0) setFocus(paneId, { focusTerminal: false });
  });
  paneEl.addEventListener('click', (event) => {
    const actionBtn = event.target.closest('[data-pane-action]');
    if (actionBtn && paneEl.contains(actionBtn)) {
      event.preventDefault();
      event.stopPropagation();
      handlePaneAction(actionBtn.dataset.paneAction, paneId);
      return;
    }
    const exitBtn = event.target.closest('[data-exit-action="restart"]');
    if (exitBtn && paneEl.contains(exitBtn)) {
      event.preventDefault();
      handlePaneAction('restart', paneId);
    }
  });
  paneEl.addEventListener('dblclick', (event) => {
    if (event.target.closest('[data-role="title"]')) openRenameModal(paneId);
  });
  return view;
}

async function saveTextFile({ title = '导出文本文件', defaultName = 'agentsplit-export.log', content = '' } = {}) {
  const desktop = window.agentsplitDesktop;
  if (desktop?.saveTextFile) {
    const result = await desktop.saveTextFile({ title, defaultName, content });
    if (result?.canceled) return { ok: false, canceled: true };
    if (!result?.ok) throw new Error(result?.error || '保存文件失败');
    return { ok: true, path: result.path || defaultName, bytes: result.bytes };
  }
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = defaultName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  return { ok: true, path: defaultName, downloaded: true };
}

function exportTimestamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

async function exportPaneScrollback(paneId) {
  const view = state.terminal.get(paneId);
  const meta = state.panes.get(paneId);
  if (!view?.term) {
    showToast({ tone: 'warning', title: '无法导出', text: '窗格不存在或终端尚未初始化。' });
    return false;
  }
  const lines = collectPaneBufferLines(view);
  if (!lines.length) {
    showToast({ tone: 'warning', title: '没有可导出的内容', text: '当前窗格回滚缓冲区为空。' });
    return false;
  }
  const projectPath = state.projectPath || state.defaultCwd || meta?.cwd || '';
  const exportedAt = new Date();
  const content = formatPaneLog({
    lines,
    title: meta?.title || paneId,
    projectPath,
    exportedAt,
  });
  const defaultName = sanitizeExportFilename(
    `${projectNameOf(projectPath)}-${meta?.title || paneId}-${exportTimestamp(exportedAt)}`,
    '.log',
  );
  try {
    const result = await saveTextFile({ title: '导出终端回滚日志', defaultName, content });
    if (result?.canceled) return false;
    showToast({
      tone: 'success',
      title: '已导出终端回滚日志',
      text: result?.downloaded ? `${result.path}（已下载）` : result?.path || defaultName,
      timeout: 3800,
    });
    return true;
  } catch (err) {
    showToast({ tone: 'error', title: '导出失败', text: err?.message || '未知错误' });
    return false;
  }
}

async function exportPaneSearchResults(view) {
  if (!view?.term) return false;
  const query = String(view.searchInput?.value || '');
  if (!query.trim()) {
    showToast({ tone: 'warning', title: '没有搜索词', text: '先在窗格搜索框中输入要导出的关键词。' });
    return false;
  }
  const options = { ...state.paneSearch };
  const validation = validatePaneSearchQuery(query, options);
  if (!validation.ok) {
    showToast({ tone: 'warning', title: '正则表达式不合法', text: validation.error || '请检查正则语法' });
    return false;
  }
  const lines = collectPaneBufferLines(view);
  const matches = findPaneSearchMatches(lines, query, options);
  if (!matches.length) {
    showToast({ tone: 'warning', title: '没有可导出的搜索结果', text: `未找到「${query.trim()}」。` });
    return false;
  }
  const meta = state.panes.get(view.paneId);
  const projectPath = state.projectPath || state.defaultCwd || meta?.cwd || '';
  const exportedAt = new Date();
  const content = formatPaneSearchResults({
    lines,
    query,
    title: meta?.title || view.paneId,
    projectPath,
    exportedAt,
    options,
  });
  const defaultName = sanitizeExportFilename(
    `${projectNameOf(projectPath)}-${meta?.title || view.paneId}-search-${exportTimestamp(exportedAt)}`,
    '.log',
  );
  try {
    const result = await saveTextFile({ title: '导出窗格搜索结果', defaultName, content });
    if (result?.canceled) return false;
    showToast({
      tone: 'success',
      title: `已导出 ${matches.length} 条搜索结果`,
      text: result?.downloaded ? `${result.path}（已下载）` : result?.path || defaultName,
      timeout: 3800,
    });
    return true;
  } catch (err) {
    showToast({ tone: 'error', title: '导出失败', text: err?.message || '未知错误' });
    return false;
  }
}

async function exportPaneScrollbackHtml(paneId) {
  const view = state.terminal.get(paneId);
  const meta = state.panes.get(paneId);
  if (!view?.term) {
    showToast({ tone: 'warning', title: '无法导出', text: '窗格不存在或终端尚未初始化。' });
    return false;
  }
  const lines = collectPaneStyledLines(view);
  if (!lines.length) {
    showToast({ tone: 'warning', title: '没有可导出的内容', text: '当前窗格回滚缓冲区为空。' });
    return false;
  }
  const projectPath = state.projectPath || state.defaultCwd || meta?.cwd || '';
  const exportedAt = new Date();
  const content = formatPaneHtml({
    lines,
    title: meta?.title || paneId,
    projectPath,
    exportedAt,
  });
  const defaultName = sanitizeExportFilename(
    `${projectNameOf(projectPath)}-${meta?.title || paneId}-${exportTimestamp(exportedAt)}`,
    '.html',
  );
  try {
    const result = await saveTextFile({ title: '导出终端回滚日志 (HTML)', defaultName, content });
    if (result?.canceled) return false;
    showToast({
      tone: 'success',
      title: '已导出终端日志 (HTML)',
      text: result?.downloaded ? `${result.path}（已下载）` : result?.path || defaultName,
      timeout: 3800,
    });
    return true;
  } catch (err) {
    showToast({ tone: 'error', title: '导出失败', text: err?.message || '未知错误' });
    return false;
  }
}

async function exportPaneReplay(paneId) {
  const view = state.terminal.get(paneId);
  const meta = state.panes.get(paneId);
  if (!view?.term) {
    showToast({ tone: 'warning', title: '无法导出', text: '窗格不存在或终端尚未初始化。' });
    return false;
  }
  capturePaneFrame(view);
  const frames = view.recordFrames.length
    ? view.recordFrames.slice()
    : [{ t: 0, text: snapshotPaneText(view) }];
  if (!frames.some((frame) => frame.text.trim())) {
    showToast({ tone: 'warning', title: '没有可导出的内容', text: '当前窗格回放为空。' });
    return false;
  }
  const projectPath = state.projectPath || state.defaultCwd || meta?.cwd || '';
  const exportedAt = new Date();
  const content = formatReplayHtml({
    frames,
    title: meta?.title || paneId,
    projectPath,
    exportedAt,
  });
  const defaultName = sanitizeExportFilename(
    `${projectNameOf(projectPath)}-${meta?.title || paneId}-replay-${exportTimestamp(exportedAt)}`,
    '.html',
  );
  try {
    const result = await saveTextFile({ title: '导出会话回放 (HTML)', defaultName, content });
    if (result?.canceled) return false;
    showToast({
      tone: 'success',
      title: `已导出会话回放（${frames.length} 帧${view.recordLimited ? '，达到录制上限' : ''}）`,
      text: result?.downloaded ? `${result.path}（已下载）` : result?.path || defaultName,
      timeout: 4200,
    });
    return true;
  } catch (err) {
    showToast({ tone: 'error', title: '导出失败', text: err?.message || '未知错误' });
    return false;
  }
}

function updatePaneScrollBottom(view) {
  if (!view?.term || !view.scrollBottomEl) return;
  let scrolledUp = false;
  try {
    const buffer = view.term.buffer?.active;
    scrolledUp = Boolean(buffer && buffer.viewportY < buffer.baseY);
  } catch {
    scrolledUp = false;
  }
  view.scrollBottomEl.hidden = !scrolledUp;
}

function schedulePaneScrollBottomUpdate(view) {
  if (!view?.term || view.disposed || view.scrollBottomRaf) return;
  view.scrollBottomRaf = requestAnimationFrame(() => {
    view.scrollBottomRaf = 0;
    updatePaneScrollBottom(view);
  });
}

function isPaneViewVisible(view) {
  if (!view || view.disposed || !view.term || !view.host?.isConnected) return false;
  if (state.maximizedPaneId && state.maximizedPaneId !== view.paneId) return false;
  return true;
}

function detachWebglForView(view, { resetAttempts = true } = {}) {
  if (!view) return;
  clearTimeout(view.webglRecoveryTimer);
  view.webglRecoveryTimer = null;
  clearTimeout(view.webglHealthyTimer);
  view.webglHealthyTimer = null;
  const webgl = view.webgl;
  view.webgl = null;
  if (webgl) {
    try {
      webgl.dispose();
    } catch {
      // ignore dispose errors on lost/detached contexts
    }
  }
  if (resetAttempts) {
    view.webglRecoveryAttempts = 0;
    view.webglDisabled = false;
  }
}

function countActiveWebglContexts() {
  let count = 0;
  for (const view of state.terminal.values()) {
    if (!view.disposed && view.webgl) count += 1;
  }
  return count;
}

function syncWebglForVisiblePanes() {
  const visible = [];
  for (const view of state.terminal.values()) {
    if (!isPaneViewVisible(view)) {
      detachWebglForView(view, { resetAttempts: true });
    } else {
      visible.push(view);
    }
  }
  // Prioritize the focused pane so it always gets hardware acceleration first.
  visible.sort((a, b) => {
    if (a.paneId === state.focusedPaneId) return -1;
    if (b.paneId === state.focusedPaneId) return 1;
    return 0;
  });
  // Pick the panes that should hold a context before touching any of them: a
  // pane currently holding one must be evicted when a higher-priority pane
  // (e.g. the newly focused pane) is left without.
  const keep = new Set();
  for (const view of visible) {
    if (keep.size >= MAX_WEBGL_CONTEXTS) break;
    if (!view.webglDisabled) keep.add(view);
  }
  for (const view of visible) {
    if (view.webgl && !keep.has(view)) detachWebglForView(view, { resetAttempts: false });
  }
  for (const view of visible) {
    if (!keep.has(view) || view.webgl) continue;
    loadWebglForView(view);
  }
}

function scheduleWebglRecovery(view) {
  if (!isPaneViewVisible(view)) return;
  const attempt = Math.max(0, Number(view.webglRecoveryAttempts) || 0);
  if (attempt >= WEBGL_RECOVERY_DELAYS.length) {
    // Stop thrashing the GPU process after repeated context losses; xterm's DOM renderer keeps running safely.
    view.webglDisabled = true;
    return;
  }
  const delay = WEBGL_RECOVERY_DELAYS[attempt];
  view.webglRecoveryAttempts = attempt + 1;
  clearTimeout(view.webglRecoveryTimer);
  view.webglRecoveryTimer = setTimeout(() => {
    view.webglRecoveryTimer = null;
    if (!isPaneViewVisible(view) || view.webgl || view.webglDisabled) return;
    loadWebglForView(view, { retryOnFailure: true });
  }, delay);
}

function loadWebglForView(view, { retryOnFailure = false } = {}) {
  if (!isPaneViewVisible(view) || view.webglDisabled || view.webgl) return Boolean(view?.webgl);
  if (countActiveWebglContexts() >= MAX_WEBGL_CONTEXTS) return false;
  const WebglCtor = window.WebglAddon?.WebglAddon || window.WebglAddon;
  if (!WebglCtor) return false;
  try {
    const webgl = new WebglCtor();
    let contextLost = false;
    webgl.onContextLoss(() => {
      if (contextLost) return;
      contextLost = true;
      if (view.webgl !== webgl) {
        try {
          webgl.dispose();
        } catch {
          // ignore
        }
        return;
      }
      view.webgl = null;
      clearTimeout(view.webglHealthyTimer);
      view.webglHealthyTimer = null;
      // Disposing restores xterm's DOM renderer; the PTY keeps running.
      try {
        webgl.dispose();
      } catch {
        // ignore
      }
      if (!view.disposed) scheduleWebglRecovery(view);
    });
    view.webgl = webgl;
    try {
      view.term.loadAddon(webgl);
    } catch (err) {
      if (view.webgl === webgl) view.webgl = null;
      throw err;
    }
    if (view.webgl !== webgl) return false;
    clearTimeout(view.webglHealthyTimer);
    view.webglHealthyTimer = setTimeout(() => {
      view.webglHealthyTimer = null;
      if (view.webgl === webgl) view.webglRecoveryAttempts = 0;
    }, 10000);
    try {
      view.term.refresh?.(0, view.term.rows - 1);
    } catch {
      // ignore refresh failures during recovery
    }
    return true;
  } catch {
    view.webgl = null;
    if (retryOnFailure) scheduleWebglRecovery(view);
    return false;
  }
}

function disposeCommandMarker(marker) {
  if (!marker) return;
  try {
    marker.dispose?.();
  } catch {
    // ignore
  }
}

function disposeCommandMarkEntry(entry) {
  if (!entry) return;
  disposeCommandMarker(entry.promptMarker);
  disposeCommandMarker(entry.commandMarker);
  disposeCommandMarker(entry.endMarker);
  try {
    entry.decoration?.dispose?.();
  } catch {
    // ignore
  }
  entry.promptMarker = null;
  entry.commandMarker = null;
  entry.endMarker = null;
  entry.decoration = null;
}

function disposeCommandMarkRecords(view) {
  if (!view) return;
  for (const entry of view.commandMarks || []) disposeCommandMarkEntry(entry);
  disposeCommandMarkEntry(view.pendingCommandMark);
  disposeCommandMarkEntry(view.activeCommandMark);
  view.pendingCommandMark = null;
  view.activeCommandMark = null;
}

function resetCommandMarkRecords(view) {
  if (!view) return;
  view.commandMarkEpoch = (Number(view.commandMarkEpoch) || 0) + 1;
  disposeCommandMarkRecords(view);
  view.commandMarks = [];
  view.lastCommandMark = null;
  try {
    modalCommandMarksSync?.();
  } catch {
    // ignore modal refresh errors
  }
}

function restoreCommandMarksFromSnapshot(view, marks) {
  if (!view?.term || !Array.isArray(marks) || !marks.length) return;
  try {
    const buffer = view.term.buffer.active;
    const cursorLine = buffer.baseY + buffer.cursorY;
    for (const raw of marks) {
      if (!raw || typeof raw !== 'object') continue;
      const entry = createCommandMarkEntry(view);
      entry.command = String(raw.command || '').slice(0, 600);
      entry.startedAt = Number(raw.startedAt) || 0;
      entry.endedAt = Number(raw.endedAt) || 0;
      entry.durationMs = Number.isFinite(Number(raw.durationMs)) && raw.durationMs !== null
        ? Math.max(0, Number(raw.durationMs))
        : null;
      entry.exitCode = Number.isInteger(raw.exitCode) ? raw.exitCode : null;
      entry.running = raw.running === true;
      entry.done = raw.done !== false;
      entry.promptAt = Number(raw.promptAt) || entry.startedAt || 0;
      if (Number.isInteger(raw.line) && raw.line >= 0) {
        entry.commandFallbackLine = raw.line;
        try {
          if (typeof view.term.registerMarker === 'function') {
            entry.commandMarker = view.term.registerMarker(raw.line - cursorLine);
          }
        } catch {
          entry.commandMarker = null;
        }
      }
      if (Number.isInteger(raw.endLine) && raw.endLine >= 0) {
        entry.endFallbackLine = raw.endLine;
        try {
          if (typeof view.term.registerMarker === 'function') {
            entry.endMarker = view.term.registerMarker(raw.endLine - cursorLine);
          }
        } catch {
          entry.endMarker = null;
        }
      }
      updateCommandMarkDecoration(view, entry);
      view.commandMarks.push(entry);
    }
    while (view.commandMarks.length > COMMAND_MARK_LIMIT) disposeCommandMarkEntry(view.commandMarks.shift());
    view.lastCommandMark = [...view.commandMarks].reverse().find((entry) => !entry.running) || null;
    updatePaneUI(view.paneId);
    try {
      modalCommandMarksSync?.();
    } catch {
      // ignore modal refresh errors
    }
  } catch {
    // Snapshot mark restoration is best-effort.
  }
}

function createCommandMarkEntry(view) {
  view.commandMarkSeq = (Number(view.commandMarkSeq) || 0) + 1;
  return {
    id: view.commandMarkSeq,
    command: '',
    promptMarker: null,
    commandMarker: null,
    endMarker: null,
    promptFallbackLine: -1,
    commandFallbackLine: -1,
    endFallbackLine: -1,
    promptAt: 0,
    startedAt: 0,
    endedAt: 0,
    durationMs: null,
    exitCode: null,
    running: false,
    done: false,
    promptColumns: 0,
    decoration: null,
  };
}

function registerCommandMarkMarker(view, entry, markerKey, fallbackKey, offset = 0) {
  if (entry[markerKey]) disposeCommandMarker(entry[markerKey]);
  entry[markerKey] = null;
  try {
    if (typeof view.term?.registerMarker === 'function') entry[markerKey] = view.term.registerMarker(offset);
  } catch {
    entry[markerKey] = null;
  }
  const line = currentTerminalBufferLine(view);
  entry[fallbackKey] = line >= 0 ? line + offset : -1;
}

function updateCommandMarkDecoration(view, entry) {
  if (!view?.term || !entry) return;
  if (entry.decoration) {
    try {
      entry.decoration.dispose?.();
    } catch {
      // ignore
    }
    entry.decoration = null;
  }
  if (typeof view.term.registerDecoration !== 'function') return;
  const marker = entry.commandMarker || entry.promptMarker;
  if (!marker || Number(marker.line) < 0) return;
  const color = entry.running
    ? '#58a6ff'
    : entry.exitCode === 0
      ? '#3fb950'
      : Number.isFinite(entry.exitCode)
        ? '#f85149'
        : '#8b949e';
  try {
    entry.decoration = view.term.registerDecoration({
      marker,
      overviewRulerOptions: { color, position: 'right' },
    });
  } catch {
    entry.decoration = null;
  }
}

function collectCommandOutput(view, entry) {
  const startLine = commandMarkLine(entry);
  const endLine = commandMarkEndLine(entry);
  if (startLine < 0 || endLine <= startLine) return '';
  try {
    const buffer = view?.term?.buffer?.active;
    if (!buffer) return '';
    const lines = [];
    let total = 0;
    for (let y = startLine + 1; y < endLine && lines.length < 500; y += 1) {
      const text = buffer.getLine(y)?.translateToString(true) ?? '';
      if (total + text.length > 128 * 1024) break;
      lines.push(text);
      total += text.length + 1;
    }
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    return lines.join('\n');
  } catch {
    return '';
  }
}

function commandMarkRecords(view) {
  if (!view) return [];
  const records = [];
  const seen = new Set();
  for (const entry of [...(view.commandMarks || []), view.activeCommandMark]) {
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    const line = commandMarkLine(entry);
    if (line >= 0) records.push({ entry, line });
  }
  records.sort((a, b) => a.line - b.line || a.entry.id - b.entry.id);
  return records;
}

function readCommandTextAtC(view, entry) {
  try {
    const buffer = view.term?.buffer?.active;
    if (!buffer) return { text: '', offset: 0 };
    const cursorLine = buffer.baseY + buffer.cursorY;
    const promptColumns = Math.max(0, Number(entry?.promptColumns) || 0);
    for (const offset of [0, -1]) {
      const y = cursorLine + offset;
      if (y < 0) continue;
      const line = buffer.getLine(y);
      if (!line) continue;
      const fullText = line.translateToString(true).trim();
      if (!fullText) continue;
      if (promptColumns > 0) {
        const commandText = line.translateToString(true, promptColumns).trim();
        if (commandText) return { text: commandText.slice(0, 600), offset };
      }
      return { text: fullText.slice(0, 600), offset };
    }
  } catch {
    // ignore text capture failures
  }
  return { text: '', offset: 0 };
}

function handleCommandMarkOsc(view, rawData) {
  if (!view?.term || view.disposed) return;
  const parts = String(rawData || '').split(';');
  const type = String(parts[0] || '').trim().toUpperCase();
  if (!type) return;
  const now = Date.now();
  try {
    if (type === 'A') {
      if (view.pendingCommandMark && !view.pendingCommandMark.running) {
        disposeCommandMarkEntry(view.pendingCommandMark);
      }
      const entry = createCommandMarkEntry(view);
      entry.promptAt = now;
      registerCommandMarkMarker(view, entry, 'promptMarker', 'promptFallbackLine');
      view.pendingCommandMark = entry;
      return;
    }
    if (type === 'B') {
      if (!view.pendingCommandMark) {
        const entry = createCommandMarkEntry(view);
        entry.promptAt = now;
        registerCommandMarkMarker(view, entry, 'promptMarker', 'promptFallbackLine');
        view.pendingCommandMark = entry;
      }
      try {
        view.pendingCommandMark.promptColumns = view.term?.buffer?.active?.cursorX || 0;
      } catch {
        view.pendingCommandMark.promptColumns = 0;
      }
      return;
    }
    if (type === 'C') {
      const entry = view.pendingCommandMark || (view.pendingCommandMark = createCommandMarkEntry(view));
      if (!entry.promptMarker && entry.promptFallbackLine < 0) {
        entry.promptAt = entry.promptAt || now;
        registerCommandMarkMarker(view, entry, 'promptMarker', 'promptFallbackLine');
      }
      const captured = readCommandTextAtC(view, entry);
      entry.command = captured.text;
      entry.startedAt = now;
      entry.running = true;
      registerCommandMarkMarker(view, entry, 'commandMarker', 'commandFallbackLine', captured.offset);
      updateCommandMarkDecoration(view, entry);
      view.activeCommandMark = entry;
      updatePaneUI(view.paneId);
      try {
        modalCommandMarksSync?.();
      } catch {
        // ignore modal refresh errors
      }
      return;
    }
    if (type === 'D') {
      const entry = view.activeCommandMark || view.pendingCommandMark;
      if (!entry) return;
      const codeText = String(parts[1] ?? '').trim();
      const exitCode = /^-?\d+$/.test(codeText) ? Number(codeText) : null;
      entry.endedAt = now;
      entry.running = false;
      entry.done = true;
      entry.exitCode = exitCode;
      entry.durationMs = entry.startedAt > 0 ? Math.max(0, now - entry.startedAt) : null;
      registerCommandMarkMarker(view, entry, 'endMarker', 'endFallbackLine');
      updateCommandMarkDecoration(view, entry);
      if (!view.commandMarks.includes(entry)) {
        view.commandMarks.push(entry);
        while (view.commandMarks.length > COMMAND_MARK_LIMIT) {
          disposeCommandMarkEntry(view.commandMarks.shift());
        }
      }
      view.lastCommandMark = entry;
      view.pendingCommandMark = null;
      view.activeCommandMark = null;
      updatePaneUI(view.paneId);
      try {
        modalCommandMarksSync?.();
      } catch {
        // ignore modal refresh errors
      }
      try {
        notifyCommandCompletion(view, entry);
      } catch {
        // notifications are best-effort
      }
    }
  } catch {
    // Command marks are best-effort; never break terminal parsing.
  }
}

function registerCommandMarkHandlers(term, view) {
  const parser = term?.parser;
  if (!parser || typeof parser.registerOscHandler !== 'function') return;
  for (const ident of [133, 633]) {
    try {
      const disposable = parser.registerOscHandler(ident, (data) => {
        handleCommandMarkOsc(view, data);
        return true;
      });
      if (disposable) view.oscMarkDisposables.push(disposable);
    } catch {
      // OSC 133 command marks are optional.
    }
  }
}

function scrollToCommandMark(view, entry) {
  if (!view?.term || !entry) return false;
  const line = commandMarkLine(entry);
  if (line < 0) return false;
  try {
    view.term.scrollToLine(line);
  } catch {
    return false;
  }
  updatePaneScrollBottom(view);
  flashPanes([view.paneId]);
  return true;
}

function jumpToAdjacentCommandMark(view, direction) {
  if (!view?.term) return false;
  const records = commandMarkRecords(view);
  if (!records.length) {
    showToast({
      tone: 'info',
      title: '当前窗格没有命令标记',
      text: 'Shell 集成发出 OSC 133（A/B/C/D）序列后会自动记录命令。',
      timeout: 2600,
    });
    return false;
  }
  const buffer = view.term.buffer?.active;
  const atBottom = Boolean(buffer && buffer.viewportY >= buffer.baseY);
  const reference = buffer ? (atBottom ? buffer.baseY + buffer.cursorY : buffer.viewportY) : 0;
  let target = null;
  if (direction < 0) {
    for (let i = records.length - 1; i >= 0; i -= 1) {
      if (records[i].line < reference) {
        target = records[i];
        break;
      }
    }
    if (!target) {
      showToast({ tone: 'info', title: '已经是第一条命令', timeout: 1800 });
      return false;
    }
  } else {
    if (atBottom) {
      showToast({ tone: 'info', title: '已经是最后一条命令', timeout: 1800 });
      return false;
    }
    target = records.find((record) => record.line > reference) || null;
    if (!target) {
      showToast({ tone: 'info', title: '已经是最后一条命令', timeout: 1800 });
      return false;
    }
  }
  if (!scrollToCommandMark(view, target.entry)) return false;
  focusTerminal(view.paneId);
  return true;
}

function shellIntegrationDirText() {
  const base = String(state.configDir || '').replace(/[\\/]+$/, '');
  if (!base) return '';
  const sep = state.platform === 'win32' || base.includes('\\') ? '\\' : '/';
  return `${base}${sep}shell-integration`;
}

function commandMarkEntryById(view, id) {
  const wanted = Number(id);
  if (!Number.isInteger(wanted)) return null;
  return (
    [...(view?.commandMarks || []), view?.activeCommandMark].find((entry) => entry && entry.id === wanted) || null
  );
}

function openCommandMarksModal(paneId) {
  const meta = state.panes.get(paneId);
  const view = state.terminal.get(paneId);
  if (!meta || !view?.term) return;
  const integrationDir = shellIntegrationDirText();
  const scriptHint = integrationDir
    ? `<br /><span class="command-marks-hint">可选集成脚本：<code>${esc(integrationDir)}</code>（PowerShell / Bash / Zsh / Git Bash / Clink）；可在设置中心「终端」开启对应 Shell 的自动集成，也可以手动 source/dot-source 后重启 Shell。</span>`
    : '';
  const html = `
    ${modalHeader('命令记录', `窗格：${meta.title || paneId} · OSC 133 命令标记`)}
    <div class="modal-body">
      <div class="command-marks-list" id="command-marks-list"></div>
    </div>
    <div class="modal-foot">
      <span class="window-hint">点击命令跳转到对应位置 · 最多保留最近 ${COMMAND_MARK_LIMIT} 条</span>
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  let render = () => {};
  let tickTimer = null;
  const stopTimer = () => {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  };
  openModal({
    html,
    onClose: () => {
      stopTimer();
      if (modalCommandMarksSync === render) modalCommandMarksSync = null;
    },
    onMount(modal, close) {
      const listEl = modal.querySelector('#command-marks-list');
      const syncTimer = (entries) => {
        stopTimer();
        if (!entries.some((entry) => entry.running)) return;
        tickTimer = setInterval(() => {
          if (!modal.isConnected) {
            stopTimer();
            return;
          }
          render();
        }, 1000);
      };
      render = () => {
        if (!modal.isConnected || !listEl) return;
        const all = [...(view.commandMarks || [])];
        if (view.activeCommandMark && !all.includes(view.activeCommandMark)) all.push(view.activeCommandMark);
        const entries = all.slice().reverse();
        syncTimer(entries);
        if (!entries.length) {
          listEl.innerHTML = `<div class="command-marks-empty">当前窗格还没有 OSC 133 命令标记。<br />当 Shell 集成在提示符与命令前后输出 OSC 133（A/B/C/D）序列后，这里会显示每条命令的状态、退出码和耗时，并支持跳转定位。${scriptHint}</div>`;
          return;
        }
        const paneRunning = Boolean(state.panes.get(paneId)?.running);
        listEl.innerHTML = entries
          .map((entry) => {
            const canJump = commandMarkLine(entry) >= 0;
            const canCopy = Boolean(entry.command);
            const canCopyOutput = !entry.running && commandMarkEndLine(entry) > commandMarkLine(entry);
            const canRerun = canCopy && !entry.running && paneRunning;
            const duration = commandMarkCurrentDuration(entry);
            const jumpTitle = canJump
              ? entry.command || ''
              : '该命令已滑出当前回滚缓冲区，无法跳转';
            return `
          <div class="command-mark-row ${commandMarkStatusClass(entry)} ${canJump ? '' : 'is-stale'}">
            <button class="command-mark-main" type="button" data-command-mark-id="${entry.id}" ${canJump ? '' : 'disabled'} title="${esc(jumpTitle)}">
              <span class="command-mark-status">${esc(commandMarkStatusLabel(entry))}</span>
              <span class="command-mark-duration">${esc(formatCommandDuration(duration))}</span>
              <span class="command-mark-text">${esc(entry.command || '（未捕获命令文本）')}</span>
              <span class="command-mark-time">${esc(formatLocalTimestamp(entry.endedAt || entry.startedAt || entry.promptAt))}</span>
            </button>
            <span class="command-mark-actions">
              <button class="btn btn-mini command-mark-action" type="button" data-command-mark-copy="${entry.id}" ${canCopy ? '' : 'disabled'} title="复制命令文本">复制</button>
              <button class="btn btn-mini command-mark-action" type="button" data-command-mark-output="${entry.id}" ${canCopyOutput ? '' : 'disabled'} title="复制该命令在回滚缓冲区中的输出">输出</button>
              <button class="btn btn-mini command-mark-action" type="button" data-command-mark-send="${entry.id}" ${canCopyOutput ? '' : 'disabled'} title="将该命令、退出码与输出发送到 Agent 窗格">发给 Agent</button>
              <button class="btn btn-mini command-mark-action" type="button" data-command-mark-rerun="${entry.id}" ${canRerun ? '' : 'disabled'} title="在当前窗格重新执行该命令">重跑</button>
            </span>
          </div>`;
          })
          .join('');
      };
      modalCommandMarksSync = render;
      render();
      listEl.addEventListener('click', (event) => {
        const outputBtn = event.target.closest('[data-command-mark-output]');
        if (outputBtn) {
          const entry = commandMarkEntryById(view, outputBtn.dataset.commandMarkOutput);
          const output = collectCommandOutput(view, entry);
          if (!output) {
            showToast({
              tone: 'info',
              title: '没有可复制的输出',
              text: '命令输出为空或已滑出当前回滚缓冲区。',
              timeout: 2600,
            });
            return;
          }
          Promise.resolve(writeClipboard(output))
            .then((ok) => {
              if (ok) {
                showToast({
                  tone: 'success',
                  title: '已复制命令输出',
                  text: `${output.split('\n').length} 行 · ${output.replace(/\s+/g, ' ').slice(0, 100)}`,
                  timeout: 2600,
                });
              } else {
                showToast({ tone: 'error', title: '复制失败', text: '无法写入系统剪贴板' });
              }
            })
            .catch(() => {});
          return;
        }
        const copyBtn = event.target.closest('[data-command-mark-copy]');
        if (copyBtn) {
          const entry = commandMarkEntryById(view, copyBtn.dataset.commandMarkCopy);
          if (!entry?.command) return;
          Promise.resolve(writeClipboard(entry.command))
            .then((ok) => {
              if (ok) {
                showToast({
                  tone: 'success',
                  title: '已复制命令',
                  text: entry.command.slice(0, 120),
                  timeout: 2200,
                });
              } else {
                showToast({ tone: 'error', title: '复制失败', text: '无法写入系统剪贴板' });
              }
            })
            .catch(() => {});
          return;
        }
        const sendBtn = event.target.closest('[data-command-mark-send]');
        if (sendBtn) {
          const entry = commandMarkEntryById(view, sendBtn.dataset.commandMarkSend);
          if (!entry) return;
          const output = collectCommandOutput(view, entry);
          openContextBridgeModal(
            [
              {
                kind: 'command',
                command: entry.command || '(未捕获命令)',
                exitCode: entry.exitCode,
                cwd: meta.cwd || '',
                title: entry.command || '终端命令',
                content: output || '（回滚缓冲区中无可见输出，可能已滑出缓冲区）',
                meta: entry.exitCode === 0 ? '执行成功（退出码 0）' : Number.isFinite(entry.exitCode) ? `执行失败（退出码 ${entry.exitCode}）` : '退出码未知',
              },
            ],
            {
              instruction:
                entry.exitCode && entry.exitCode !== 0
                  ? '这条命令执行失败了。请分析报错原因并给出具体的修复命令或代码修改方案。'
                  : '请分析这条命令的输出结果，如有异常请指出并给出下一步建议。',
              title: '发送命令记录到 Agent',
            },
          );
          return;
        }
        const rerunBtn = event.target.closest('[data-command-mark-rerun]');
        if (rerunBtn) {
          const entry = commandMarkEntryById(view, rerunBtn.dataset.commandMarkRerun);
          if (!entry?.command) return;
          const paneMeta = state.panes.get(paneId);
          if (!paneMeta?.running) {
            showToast({ tone: 'warning', title: '窗格进程已退出', text: '请先重启窗格再执行命令。' });
            return;
          }
          if (modalCommandMarksSync === render) modalCommandMarksSync = null;
          close({ restoreFocus: false });
          focusTerminal(paneId);
          sendTerminalInput(paneId, `${entry.command}\r`);
          return;
        }
        const jumpBtn = event.target.closest('[data-command-mark-id]');
        if (!jumpBtn) return;
        const entry = commandMarkEntryById(view, jumpBtn.dataset.commandMarkId);
        if (!entry) return;
        if (modalCommandMarksSync === render) modalCommandMarksSync = null;
        close({ restoreFocus: false });
        if (scrollToCommandMark(view, entry)) focusTerminal(paneId);
      });
    },
  });
}

function openTerminalForView(view) {
  if (view.term) return;
  const themeId = effectiveTerminalThemeId();
  const themeConfig = terminalThemeConfig(themeId);
  if (view.paneEl) {
    view.paneEl.style.setProperty('--terminal-bg', themeConfig.background);
    view.paneEl.dataset.terminalTheme = themeConfig.id;
    view.paneEl.dataset.terminalThemeTone = themeConfig.isLight ? 'light' : 'dark';
  }
  const term = new window.Terminal({
    cols: 80,
    rows: 24,
    cursorBlink: state.settings?.terminalCursorBlink !== false && !prefersReducedMotion(),
    cursorStyle: normalizeTerminalCursorStyle(state.settings?.terminalCursorStyle),
    cursorInactiveStyle: 'outline',
    screenReaderMode: state.settings?.terminalScreenReaderMode === true,
    overviewRuler: { width: 8 },
    fontFamily: terminalFontFamily(),
    fontSize: state.fontSize,
    fontWeight: '400',
    fontWeightBold: '600',
    lineHeight: clampTerminalLineHeight(state.settings?.terminalLineHeight),
    letterSpacing: 0,
    scrollback: clampTerminalScrollback(state.settings?.terminalScrollback),
    smoothScrollDuration: 0,
    macOptionIsMeta: true,
    allowTransparency: false,
    allowProposedApi: true,
    windowsPty: state.platform === 'win32' ? { backend: 'conpty', buildNumber: 22000 } : undefined,
    theme: themeConfig.theme,
    linkHandler: {
      activate(event, uri, range) {
        event?.preventDefault?.();
        handleOsc8Link(view, uri, readTerminalRangeText(view.term, range));
      },
    },
  });
  const FitCtor = window.FitAddon?.FitAddon || window.FitAddon;
  const fit = new FitCtor();
  term.loadAddon(fit);
  const UnicodeCtor = window.Unicode11Addon?.Unicode11Addon || window.Unicode11Addon;
  if (UnicodeCtor) {
    try {
      term.loadAddon(new UnicodeCtor());
      term.unicode.activeVersion = '11';
    } catch {
      // Keep xterm's built-in Unicode tables when the addon cannot load.
    }
  }
  view.term = term;
  view.fit = fit;
  term.open(view.host);
  if (!view.webglContextLostHandler) {
    view.webglContextLostHandler = (event) => {
      const target = event.target;
      if (!(target instanceof HTMLCanvasElement) || target.classList.contains('xterm-link-layer')) return;
      const webgl = view.webgl;
      if (!webgl || view.disposed) return;
      event.preventDefault?.();
      view.webgl = null;
      clearTimeout(view.webglHealthyTimer);
      view.webglHealthyTimer = null;
      try {
        webgl.dispose();
      } catch {
        // ignore
      }
      if (!view.disposed) scheduleWebglRecovery(view);
    };
    view.host.addEventListener('webglcontextlost', view.webglContextLostHandler, true);
  }

  if (isPaneViewVisible(view)) loadWebglForView(view);
  const ImageCtor = window.ImageAddon?.ImageAddon || window.ImageAddon;
  if (ImageCtor) {
    try {
      term.loadAddon(
        new ImageCtor({
          enableSizeReports: true,
          pixelLimit: 2 * 1024 * 1024,
          sixelSupport: true,
          sixelScrolling: true,
          sixelPaletteLimit: 256,
          sixelSizeLimit: 4 * 1024 * 1024,
          storageLimit: 8,
          showPlaceholder: true,
          iipSupport: true,
          iipSizeLimit: 4 * 1024 * 1024,
        }),
      );
    } catch {
      // Images are optional; keep the terminal usable without them.
    }
  }
  const SearchCtor = window.SearchAddon?.SearchAddon || window.SearchAddon;
  if (SearchCtor) {
    try {
      const searchAddon = new SearchCtor({ highlightLimit: TERMINAL_SEARCH_HIGHLIGHT_LIMIT });
      term.loadAddon(searchAddon);
      view.searchAddon = searchAddon;
      view.searchResultsDisposable = searchAddon.onDidChangeResults((event) => {
        view.searchResults = event;
        updatePaneSearchCount(view);
      });
    } catch {
      view.searchAddon = null;
    }
  }
  const WebLinksCtor = window.WebLinksAddon?.WebLinksAddon || window.WebLinksAddon;
  if (WebLinksCtor) {
    try {
      term.loadAddon(
        new WebLinksCtor((event, uri) => {
          if (!/^https?:\/\//i.test(uri)) return;
          event?.preventDefault?.();
          openExternal(uri);
        }),
      );
    } catch {
      // Links are optional; keep the terminal usable without them.
    }
  }

  term.onData((data) => onTerminalData(view.paneId, data));
  term.attachCustomKeyEventHandler((event) => handleTerminalKey(view, event));
  if (typeof term.onBell === 'function') {
    view.bellDisposable = term.onBell(() => handleTerminalBell(view));
  }
  registerFileLinkProvider(term, view);
  registerCommandMarkHandlers(term, view);
  if (typeof term.onScroll === 'function') {
    view.scrollDisposable = term.onScroll(() => schedulePaneScrollBottomUpdate(view));
  }
  if (typeof term.onWriteParsed === 'function') {
    view.writeParsedDisposable = term.onWriteParsed(() => schedulePaneScrollBottomUpdate(view));
  }
  if (typeof term.onSelectionChange === 'function') {
    view.selectionDisposable = term.onSelectionChange(() => {
      if (state.settings?.copyOnSelect !== true) return;
      const immediate = view.term.getSelection?.() || '';
      if (!immediate) {
        clearTimeout(view.copyOnSelectTimer);
        view.copyOnSelectTimer = null;
        view.lastAutoCopied = '';
        return;
      }
      clearTimeout(view.copyOnSelectTimer);
      view.copyOnSelectTimer = setTimeout(() => {
        view.copyOnSelectTimer = null;
        if (view.disposed || !view.term) return;
        if (state.settings?.copyOnSelect !== true) return;
        if (view.searchEl && !view.searchEl.hidden) return;
        const selection = view.term.getSelection?.() || '';
        if (!selection || selection === view.lastAutoCopied) return;
        view.lastAutoCopied = selection;
        writeClipboard(selection);
      }, 120);
    });
  }

  view.ro = new ResizeObserver(() => scheduleFitPane(view.paneId));
  view.ro.observe(view.host);

  flushPendingForView(view);
  startPaneRecording(view);
}

function disposeView(paneId) {
  const view = state.terminal.get(paneId);
  state.paneEls.delete(paneId);
  state.terminal.delete(paneId);
  if (!view) return;
  try {
    view.ro?.disconnect();
  } catch {
    // ignore
  }
  fitQueuedPaneIds.delete(paneId);
  cancelAnimationFrame(view.scrollBottomRaf);
  view.scrollBottomRaf = 0;
  view.disposed = true;
  stopPaneRecording(view);
  view.recordInitTimer = null;
  view.recordTimer = null;
  clearTimeout(view.searchDebounceTimer);
  view.searchDebounceTimer = null;
  detachWebglForView(view, { resetAttempts: true });
  if (view.webglContextLostHandler) {
    view.host?.removeEventListener('webglcontextlost', view.webglContextLostHandler, true);
    view.webglContextLostHandler = null;
  }
  clearTimeout(view.flashTimer);
  view.flashTimer = null;
  clearTimeout(view.copyOnSelectTimer);
  view.copyOnSelectTimer = null;
  for (const disposable of view.oscMarkDisposables || []) {
    try {
      disposable?.dispose?.();
    } catch {
      // ignore
    }
  }
  view.oscMarkDisposables = [];
  disposeCommandMarkRecords(view);
  try {
    view.scrollDisposable?.dispose();
  } catch {
    // ignore
  }
  try {
    view.writeParsedDisposable?.dispose();
  } catch {
    // ignore
  }
  try {
    view.selectionDisposable?.dispose();
  } catch {
    // ignore
  }
  try {
    view.searchResultsDisposable?.dispose();
  } catch {
    // ignore
  }
  try {
    view.bellDisposable?.dispose?.();
  } catch {
    // ignore
  }
  try {
    view.linkProviderDisposable?.dispose?.();
  } catch {
    // ignore
  }
  try {
    view.term?.dispose();
  } catch {
    // ignore
  }
  view.term = null;
  view.paneEl.remove();
}

function refreshSearchHistoryDatalists() {
  const optionsHtml = (state.searchHistory || [])
    .map((query) => `<option value="${esc(query)}"></option>`)
    .join('');
  for (const view of state.terminal.values()) {
    if (view.searchHistoryEl) view.searchHistoryEl.innerHTML = optionsHtml;
  }
}

function rememberSearchQuery(query) {
  const clean = String(query || '').trim();
  if (!clean || clean.length > 300) return;
  const next = [clean, ...(state.searchHistory || []).filter((item) => item !== clean)].slice(
    0,
    SEARCH_HISTORY_LIMIT,
  );
  if (next.join('\u0001') === (state.searchHistory || []).join('\u0001')) return;
  state.searchHistory = next;
  savePrefsDebounced();
  refreshSearchHistoryDatalists();
}

function syncPaneSearchToggles(view) {
  if (!view?.searchEl) return;
  for (const button of view.searchEl.querySelectorAll('[data-search-toggle]')) {
    const active = Boolean(state.paneSearch[button.dataset.searchToggle]);
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
    button.classList.toggle('is-active', active);
  }
}

function togglePaneSearchOption(view, key) {
  if (!Object.prototype.hasOwnProperty.call(state.paneSearch, key)) return;
  state.paneSearch[key] = !state.paneSearch[key];
  savePrefsDebounced();
  for (const paneView of state.terminal.values()) syncPaneSearchToggles(paneView);
  if (view.searchInput?.value) {
    // @xterm/addon-search skips re-highlighting when only options change for
    // the same term; clearing decorations resets its cache so counts update.
    try {
      view.searchAddon?.clearDecorations();
    } catch {
      // ignore
    }
    runPaneSearch(view, { incremental: false });
  } else {
    updatePaneSearchCount(view);
  }
}

function runPaneSearch(view, { previous = false, incremental = false } = {}) {
  if (!view?.searchAddon || !view.searchInput) return;
  if (!incremental && view.searchDebounceTimer) {
    clearTimeout(view.searchDebounceTimer);
    view.searchDebounceTimer = null;
  }
  const query = view.searchInput.value;
  if (!query) {
    try {
      view.searchAddon.clearDecorations();
    } catch {
      // ignore
    }
    view.term?.clearSelection();
    view.searchResults = null;
    view.searchInvalidRegex = null;
    updatePaneSearchCount(view);
    return;
  }
  const validation = validatePaneSearchQuery(query, state.paneSearch);
  if (!validation.ok) {
    try {
      view.searchAddon.clearDecorations();
    } catch {
      // ignore
    }
    view.searchResults = null;
    view.searchInvalidRegex = validation.error || '正则表达式不合法';
    updatePaneSearchCount(view);
    return;
  }
  view.searchInvalidRegex = null;
  if (!incremental) rememberSearchQuery(query);
  const options = { ...terminalSearchOptions(), ...state.paneSearch, incremental: Boolean(incremental) };
  try {
    const found = previous
      ? view.searchAddon.findPrevious(query, options)
      : view.searchAddon.findNext(query, options);
    if (!found) {
      view.searchResults = { resultIndex: -1, resultCount: 0 };
      updatePaneSearchCount(view);
    }
  } catch (err) {
    view.searchResults = null;
    view.searchInvalidRegex = String(err?.message || '正则表达式不合法');
    updatePaneSearchCount(view);
  }
}

function updatePaneSearchCount(view) {
  if (!view?.searchCount) return;
  const query = view.searchInput?.value || '';
  if (!query) {
    view.searchCount.textContent = '';
    view.searchCount.title = '';
    view.searchCount.classList.remove('is-empty');
    return;
  }
  if (view.searchInvalidRegex) {
    view.searchCount.textContent = '正则无效';
    view.searchCount.title = String(view.searchInvalidRegex);
    view.searchCount.classList.add('is-empty');
    return;
  }
  view.searchCount.title = '';
  const results = view.searchResults;
  if (!results || results.resultCount === 0) {
    view.searchCount.textContent = '无结果';
    view.searchCount.classList.add('is-empty');
    return;
  }
  view.searchCount.classList.remove('is-empty');
  const capped = results.resultCount >= TERMINAL_SEARCH_HIGHLIGHT_LIMIT;
  const index = results.resultIndex >= 0 ? results.resultIndex + 1 : '…';
  view.searchCount.textContent = `${index}/${results.resultCount}${capped ? '+' : ''}`;
  if (capped) {
    view.searchCount.title = `已达到搜索高亮上限（${TERMINAL_SEARCH_HIGHLIGHT_LIMIT} 条），实际匹配可能更多`;
  }
}

function openPaneSearch(paneId) {
  const view = state.terminal.get(paneId);
  if (!view?.term || !view.searchEl) return false;
  if (!view.searchAddon) {
    showToast({ tone: 'warning', title: '搜索不可用', text: '搜索组件未能加载，请刷新或重启应用后重试。' });
    return false;
  }
  setFocus(paneId, { focusTerminal: false });
  view.searchEl.hidden = false;
  view.paneEl.classList.add('search-open');
  syncPaneSearchToggles(view);
  requestAnimationFrame(() => {
    view.searchInput.focus();
    view.searchInput.select();
    if (view.searchInput.value) runPaneSearch(view, { incremental: false });
  });
  return true;
}

function closePaneSearch(view) {
  if (!view?.searchEl) return;
  if (view.searchInput?.value) rememberSearchQuery(view.searchInput.value);
  clearTimeout(view.searchDebounceTimer);
  view.searchDebounceTimer = null;
  view.searchEl.hidden = true;
  view.paneEl.classList.remove('search-open');
  try {
    view.searchAddon?.clearDecorations();
    view.term?.clearSelection();
  } catch {
    // ignore
  }
  view.searchResults = null;
  view.searchInvalidRegex = null;
  updatePaneSearchCount(view);
  focusTerminal(view.paneId);
}

function renderSearchHighlightHtml(text, query, options, matcher = null) {
  const line = String(text ?? '');
  const ranges = matcher ? matcher.ranges(line) : findPaneSearchMatchRanges(line, query, options);
  if (!ranges.length) return esc(line);
  let html = '';
  let cursor = 0;
  for (const range of ranges) {
    if (range.start > cursor) html += esc(line.slice(cursor, range.start));
    html += `<mark class="all-search-mark">${esc(line.slice(range.start, range.end))}</mark>`;
    cursor = range.end;
  }
  if (cursor < line.length) html += esc(line.slice(cursor));
  return html;
}

function findTerminalBufferLine(buffer, wantedIndex, expectedText) {
  if (!buffer || typeof buffer.getLine !== 'function') return -1;
  const length = Math.max(0, Number(buffer.length) || 0);
  const textAt = (index) => {
    const line = buffer.getLine(index);
    return line ? line.translateToString(true) : '';
  };
  const target = Math.max(0, Math.trunc(Number(wantedIndex) || 0));
  if (target < length && textAt(target) === expectedText) return target;
  for (let delta = 1; delta < length; delta += 1) {
    const before = target - delta;
    if (before >= 0 && textAt(before) === expectedText) return before;
    const after = target + delta;
    if (after < length && textAt(after) === expectedText) return after;
  }
  return -1;
}

function openAllPanesSearchModal(initialQuery = '') {
  const html = `
    ${modalHeader('所有窗格搜索', `在 ${activePanes().length} 个窗格的回滚缓冲区中搜索`)}
    <div class="modal-body">
      <div class="all-search-toolbar">
        <input class="text-input" id="all-panes-search-input" type="text" list="all-panes-search-history" placeholder="输入关键词或正则，搜索所有窗格…" autocomplete="off" spellcheck="false" value="${esc(initialQuery)}" autofocus />
        <datalist id="all-panes-search-history">
          ${(state.searchHistory || []).map((query) => `<option value="${esc(query)}"></option>`).join('')}
        </datalist>
        <div class="all-search-options">
          <label><input type="checkbox" id="all-search-case" ${state.paneSearch.caseSensitive ? 'checked' : ''} /> 区分大小写</label>
          <label><input type="checkbox" id="all-search-whole" ${state.paneSearch.wholeWord ? 'checked' : ''} /> 全词</label>
          <label><input type="checkbox" id="all-search-regex" ${state.paneSearch.regex ? 'checked' : ''} /> 正则</label>
        </div>
      </div>
      <div class="all-search-summary window-hint" id="all-panes-search-summary">输入关键词开始搜索所有窗格。</div>
      <div class="all-search-results" id="all-panes-search-results"></div>
    </div>
    <div class="modal-foot">
      <span class="window-hint">点击结果跳转到对应窗格与行 · 最多显示 ${ALL_PANES_SEARCH_LIMIT} 条 · Esc 关闭</span>
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  let lastQuery = initialQuery;
  let timer = null;
  let scanSeq = 0;
  let renderedItems = [];
  const SCAN_CHUNK_LINES = 2000;
  openModal({
    html,
    onClose: () => {
      scanSeq += 1;
      clearTimeout(timer);
      timer = null;
      if (lastQuery && lastQuery.trim()) rememberSearchQuery(lastQuery);
    },
    onMount(modal, close) {
      const inputEl = modal.querySelector('#all-panes-search-input');
      const summaryEl = modal.querySelector('#all-panes-search-summary');
      const resultsEl = modal.querySelector('#all-panes-search-results');
      const caseEl = modal.querySelector('#all-search-case');
      const wholeEl = modal.querySelector('#all-search-whole');
      const regexEl = modal.querySelector('#all-search-regex');
      const options = () => ({
        caseSensitive: Boolean(caseEl.checked),
        wholeWord: Boolean(wholeEl.checked),
        regex: Boolean(regexEl.checked),
      });
      const syncOptions = () => {
        state.paneSearch = { ...state.paneSearch, ...options() };
        savePrefsDebounced();
        for (const paneView of state.terminal.values()) syncPaneSearchToggles(paneView);
      };
      const renderResults = async () => {
        if (!modal.isConnected) return;
        const seq = ++scanSeq;
        const query = String(inputEl.value || '');
        lastQuery = query;
        renderedItems = [];
        resultsEl.setAttribute('aria-busy', 'false');
        if (!query.trim()) {
          summaryEl.textContent = '输入关键词开始搜索所有窗格。';
          resultsEl.innerHTML = '';
          return;
        }
        const searchOptions = options();
        const validation = validatePaneSearchQuery(query, searchOptions);
        if (!validation.ok) {
          summaryEl.textContent = `正则表达式不合法：${validation.error || '请检查语法'}`;
          resultsEl.innerHTML = '';
          return;
        }
        const matcher = createPaneSearchMatcher(query, searchOptions);
        if (!matcher) {
          summaryEl.textContent = `正则表达式不合法：${validation.error || '请检查语法'}`;
          resultsEl.innerHTML = '';
          return;
        }
        const metas = activePanes();
        const items = [];
        let total = 0;
        let truncated = false;
        const shouldStop = () => seq !== scanSeq || !modal.isConnected;
        summaryEl.textContent = `正在搜索 ${metas.length} 个窗格…`;
        resultsEl.innerHTML = '';
        resultsEl.setAttribute('aria-busy', 'true');
        for (const meta of metas) {
          if (shouldStop()) return;
          const paneId = meta.id;
          const view = state.terminal.get(paneId);
          const buffer = view?.term?.buffer?.active;
          if (!buffer) continue;
          const paneTitle = meta.title || paneId;
          const paneLabel = meta.agent?.name || meta.shell?.label || 'Shell';
          // Snapshot the buffer synchronously so a yield cannot mix line
          // numbers from a buffer that shifted while live output arrived.
          const lines = [];
          const totalLines = buffer.length;
          for (let i = 0; i < totalLines; i += 1) {
            const line = buffer.getLine(i);
            lines.push(line ? line.translateToString(true) : '');
          }
          for (let start = 0; start < lines.length; start += SCAN_CHUNK_LINES) {
            if (shouldStop()) return;
            const end = Math.min(lines.length, start + SCAN_CHUNK_LINES);
            for (let i = start; i < end; i++) {
              const text = lines[i];
              if (!matcher.matches(text)) continue;
              total += 1;
              if (items.length >= ALL_PANES_SEARCH_LIMIT) {
                truncated = true;
                break;
              }
              items.push({
                paneId,
                paneTitle,
                paneLabel,
                lineNumber: i + 1,
                lineText: text,
              });
            }
            if (items.length >= ALL_PANES_SEARCH_LIMIT) {
              truncated = true;
              break;
            }
            if (start + SCAN_CHUNK_LINES < lines.length) {
              await new Promise((resolve) => setTimeout(resolve, 0));
              if (shouldStop()) return;
            }
          }
          if (items.length >= ALL_PANES_SEARCH_LIMIT) break;
        }
        if (shouldStop()) return;
        resultsEl.setAttribute('aria-busy', 'false');
        if (!total) {
          summaryEl.textContent = '没有找到匹配结果。';
          resultsEl.innerHTML = '';
          return;
        }
        summaryEl.textContent = truncated
          ? `已找到至少 ${total} 行匹配，仅显示前 ${items.length} 条。`
          : `共找到 ${total} 行匹配。`;
        renderedItems = items;
        resultsEl.innerHTML = items
          .map(
            (item, index) => `
          <button class="all-search-result" type="button" data-all-search-pane="${esc(item.paneId)}" data-all-search-line="${item.lineNumber}" data-all-search-index="${index}">
            <span class="all-search-result-meta">
              <span class="all-search-pane">${esc(item.paneTitle)}</span>
              <span class="all-search-agent">${esc(item.paneLabel)}</span>
              <span class="all-search-line">L${item.lineNumber}</span>
            </span>
            <span class="all-search-text">${item.lineText.trim() ? renderSearchHighlightHtml(item.lineText.trim(), query, searchOptions, matcher) : '（空行）'}</span>
          </button>`,
          )
          .join('');
      };
      const scheduleSearch = (delay = 120) => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          renderResults();
        }, delay);
      };
      inputEl.addEventListener('input', () => scheduleSearch());
      inputEl.addEventListener('keydown', (event) => {
        if (event.isComposing) return;
        if (event.key === 'ArrowDown') {
          const firstResult = resultsEl.querySelector('.all-search-result');
          if (firstResult) {
            event.preventDefault();
            firstResult.focus();
          }
          return;
        }
        if (event.key === 'Enter') {
          event.preventDefault();
          rememberSearchQuery(inputEl.value);
          clearTimeout(timer);
          timer = null;
          renderResults();
        }
      });
      resultsEl.addEventListener('keydown', (event) => {
        const current = event.target.closest('.all-search-result');
        if (!current) return;
        const buttons = Array.from(resultsEl.querySelectorAll('.all-search-result'));
        const index = buttons.indexOf(current);
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          buttons[Math.min(buttons.length - 1, index + 1)]?.focus();
        } else if (event.key === 'ArrowUp') {
          event.preventDefault();
          if (index <= 0) inputEl.focus();
          else buttons[index - 1]?.focus();
        }
      });
      for (const checkbox of [caseEl, wholeEl, regexEl]) {
        checkbox.addEventListener('change', () => {
          syncOptions();
          clearTimeout(timer);
          timer = null;
          renderResults();
        });
      }
      resultsEl.addEventListener('click', (event) => {
        const button = event.target.closest('[data-all-search-pane]');
        if (!button) return;
        const item = renderedItems[Number(button.dataset.allSearchIndex)];
        if (!item) return;
        const paneId = item.paneId;
        const view = state.terminal.get(paneId);
        if (!view?.term) return;
        let lineNumber = Math.max(0, Number(item.lineNumber || 1) - 1);
        const buffer = view.term.buffer?.active;
        if (buffer) {
          const resolved = findTerminalBufferLine(buffer, lineNumber, String(item.lineText ?? ''));
          if (resolved < 0) {
            showToast({
              tone: 'info',
              title: '终端输出已变化',
              text: '该条搜索结果所在行已不可见，请重新搜索。',
              timeout: 3000,
            });
            return;
          }
          lineNumber = resolved;
        }
        if (inputEl.value) rememberSearchQuery(inputEl.value);
        clearTimeout(timer);
        timer = null;
        close({ restoreFocus: false });
        focusPaneById(paneId, { focusTerminal: false });
        try {
          view.term.scrollToLine(lineNumber);
        } catch {
          // ignore
        }
        updatePaneScrollBottom(view);
        flashPanes([paneId]);
        focusTerminal(paneId);
      });
      renderResults();
      inputEl.focus();
    },
  });
}

function applyReplayToView(view, msg) {
  if (!view?.term || view.disposed) return;
  const restoreMarks = msg.snapshot && Array.isArray(msg.commandMarks) ? msg.commandMarks : null;
  const resets = Boolean(msg.reset || msg.truncated);
  if (resets) {
    // A reset supersedes queued live output that arrived before this replay.
    view.writeBacklog = [];
    view.writeBacklogChars = 0;
    view.pendingReplayQueue.push({ kind: 'replay', msg, restoreMarks });
    flushTerminalOutput(view);
  } else if (msg.data) {
    // Incremental replays are newer than queued live chunks; append chunks
    // without repeatedly copying the whole backlog string under high output.
    view.writeBacklog.push(msg.data);
    view.writeBacklogChars += msg.data.length;
    if (view.writeBacklogChars > MAX_CLIENT_WRITE_BACKLOG) triggerClientOutputResync();
    else flushTerminalOutput(view);
  } else if (restoreMarks) {
    view.pendingReplayQueue.push({ kind: 'replay', msg, restoreMarks });
    flushTerminalOutput(view);
  }
  if (Number.isFinite(msg.seq)) {
    const prev = state.lastSeq.get(view.paneId);
    state.lastSeq.set(view.paneId, Math.max(Number.isFinite(prev) ? prev : -1, msg.seq));
  }
}

function queueTerminalReset(view) {
  if (!view?.term || view.disposed) return;
  view.writeBacklog = [];
  view.writeBacklogChars = 0;
  view.pendingReplayQueue.push({ kind: 'reset' });
  flushTerminalOutput(view);
}

function markPaneRecordDirty(view) {
  if (view && !view.disposed) view.recordDirty = true;
}

function flushPendingForView(view) {
  const replay = state.pendingReplay.get(view.paneId);
  if (replay) {
    state.pendingReplay.delete(view.paneId);
    applyReplayToView(view, replay);
  }
  const chunks = state.pendingData.takeChunks(view.paneId);
  for (const chunk of chunks) queueTerminalOutput(view, chunk);
}

function clearPendingForPane(paneId) {
  state.pendingData.delete(paneId);
  state.pendingReplay.delete(paneId);
  inputQueue.delete(paneId);
}

function handleTerminalKey(view, event) {
  if (event.type !== 'keydown') return true;
  if (event.isComposing || event.keyCode === 229) return true;
  const key = String(event.key || '').toLowerCase();
  const ctrl = event.ctrlKey && !event.altKey && !event.metaKey;

  // Ctrl+C: copy when there is a selection, otherwise let xterm send SIGINT.
  if (ctrl && !event.shiftKey && key === 'c') {
    if (view.term.hasSelection()) {
      event.preventDefault();
      copySelection(view, { clear: true });
      return false;
    }
    return true;
  }
  if (ctrl && event.shiftKey && key === 'c') {
    event.preventDefault();
    copySelection(view, { clear: true });
    return false;
  }
  if (ctrl && !event.shiftKey && event.key === 'Insert') {
    event.preventDefault();
    copySelection(view, { clear: true });
    return false;
  }
  if ((ctrl && key === 'v') || (event.shiftKey && !ctrl && !event.altKey && event.key === 'Insert')) {
    event.preventDefault();
    pasteIntoPane(view.paneId);
    return false;
  }
  if (ctrl && event.shiftKey && key === 'a') {
    event.preventDefault();
    view.term.selectAll();
    return false;
  }
  if (
    event.shiftKey &&
    !ctrl &&
    !event.altKey &&
    !event.metaKey &&
    (event.key === 'PageUp' || event.key === 'PageDown')
  ) {
    event.preventDefault();
    try {
      view.term.scrollPages(event.key === 'PageUp' ? -1 : 1);
    } catch {
      // ignore
    }
    updatePaneScrollBottom(view);
    return false;
  }
  if (handleAppShortcut(event)) return false;
  return true;
}

function copySelection(view, { clear = false } = {}) {
  const selection = view?.term?.getSelection?.() || '';
  if (!selection) return false;
  writeClipboard(selection);
  if (clear) view.term.clearSelection();
  return true;
}

function eventHasFiles(event) {
  try {
    return Array.from(event?.dataTransfer?.types || []).includes('Files');
  } catch {
    return false;
  }
}

function registerFileLinkProvider(term, view) {
  if (typeof term.registerLinkProvider !== 'function') return;
  try {
    view.linkProviderDisposable = term.registerLinkProvider({
      provideLinks(bufferLineNumber, callback) {
        try {
          const buffer = term.buffer.active;
          const targetIndex = bufferLineNumber - 1;
          const targetLine = buffer.getLine(targetIndex);
          if (!targetLine) {
            callback(undefined);
            return;
          }
          let startIndex = targetIndex;
          for (let step = 0; step < MAX_WRAPPED_LINK_ROWS && startIndex > 0; step += 1) {
            if (!buffer.getLine(startIndex)?.isWrapped) break;
            startIndex -= 1;
          }
          let endIndex = targetIndex;
          for (let step = 0; step < MAX_WRAPPED_LINK_ROWS; step += 1) {
            const nextLine = buffer.getLine(endIndex + 1);
            if (!nextLine?.isWrapped) break;
            endIndex += 1;
          }
          const rowTexts = [];
          for (let index = startIndex; index <= endIndex; index += 1) {
            const line = buffer.getLine(index);
            rowTexts.push(line ? line.translateToString(index === endIndex) : '');
          }
          const targetRow = targetIndex - startIndex;
          const segments = findWrappedFileLinks(rowTexts).filter((segment) => segment.row === targetRow);
          if (!segments.length) {
            callback(undefined);
            return;
          }
          callback(
            segments.map((segment) => ({
              range: {
                start: { x: segment.startX, y: bufferLineNumber },
                end: { x: segment.endX, y: bufferLineNumber },
              },
              text: segment.text,
              activate() {
                openTerminalFileLink(view.paneId, segment);
              },
              decorations: { pointerCursor: true, underline: true },
            })),
          );
        } catch {
          callback(undefined);
        }
      },
    });
  } catch {
    // File links are optional.
  }
}

function readTerminalRangeText(term, range) {
  try {
    const buffer = term?.buffer?.active;
    if (!buffer || !range?.start || !range?.end) return '';
    const parts = [];
    for (let y = range.start.y; y <= range.end.y; y += 1) {
      const line = buffer.getLine(y - 1);
      if (!line) continue;
      const startCol = y === range.start.y ? Math.max(0, range.start.x - 1) : 0;
      const endCol = y === range.end.y ? range.end.x : undefined;
      parts.push(line.translateToString(true, startCol, endCol));
    }
    return parts.join('');
  } catch {
    return '';
  }
}

function handleOsc8Link(view, uri, displayText = '') {
  const raw = String(uri || '').trim();
  const parsed = parseTerminalLinkUri(raw);
  if (parsed?.kind === 'url') {
    if (!osc8LinkNeedsConfirm(displayText, parsed.url)) {
      openExternal(parsed.url);
      return;
    }
    const shown = String(displayText || '').trim();
    openConfirmModal({
      title: '打开外部链接？',
      message: `${shown ? `链接显示为「${shown.slice(0, 200)}」，` : ''}实际地址是：${parsed.url.slice(0, 2000)}`,
      confirmLabel: '在浏览器中打开',
      onConfirm: () => openExternal(parsed.url),
    });
    return;
  }
  if (parsed?.kind === 'file') {
    openTerminalFileLink(view.paneId, {
      path: parsed.path,
      line: parsed.line || 1,
      column: parsed.column || 1,
      text: raw,
    });
    return;
  }
  showToast({
    tone: 'warning',
    title: raw ? '不支持的链接协议或无效链接' : '无效链接',
    text: `仅支持 http(s) 与 file:// 链接：${raw.slice(0, 120)}`,
    timeout: 3200,
  });
}

async function openTerminalFileLink(paneId, link) {
  const meta = state.panes.get(paneId);
  const base = meta?.cwd || state.projectPath || state.defaultCwd || '';
  const resolved = resolveFileLink(link.path, base, {
    home: state.home || '',
    platform: state.platform,
  });
  if (!resolved) return;
  try {
    await apiFetch('/api/files/open', {
      method: 'POST',
      body: { path: resolved, line: link.line || 1, column: link.column || 1 },
    });
  } catch (err) {
    showToast({
      tone: 'error',
      title: '无法打开文件',
      text: `${link.text}：${err?.message || '未知错误'}`,
      timeout: 5200,
    });
  }
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function readClipboardImageData() {
  const desktop = window.agentsplitDesktop;
  if (desktop?.readClipboardImage) {
    try {
      const result = await desktop.readClipboardImage();
      if (!result) return null;
      if (result.tooLarge) throw new Error('剪贴板图片超过 8 MB');
      if (result.pngBase64) return `data:image/png;base64,${result.pngBase64}`;
      return null;
    } catch (err) {
      if (String(err?.message || '').includes('8 MB')) throw err;
      return null;
    }
  }
  try {
    if (!navigator.clipboard?.read) return null;
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const type = item.types.find((t) => t === 'image/png') || item.types.find((t) => t.startsWith('image/'));
      if (!type) continue;
      const blob = await item.getType(type);
      const buffer = await blob.arrayBuffer();
      return `data:${type};base64,${arrayBufferToBase64(buffer)}`;
    }
  } catch {
    // Web clipboard image read unavailable without permission.
  }
  return null;
}

async function saveClipboardScreenshot() {
  const dataUrl = await readClipboardImageData();
  if (!dataUrl) return null;
  const result = await apiFetch('/api/clipboard/image', { method: 'POST', body: { dataUrl } });
  return result?.path || null;
}

function insertTextIntoPane(paneId, text) {
  const view = state.terminal.get(paneId);
  if (!view?.term || !text) return false;
  view.lastUserInputAt = Date.now();
  view.term.paste(text);
  focusTerminal(paneId);
  return true;
}

function insertPathsIntoPane(paneId, filePaths) {
  const meta = state.panes.get(paneId);
  const options = { platform: state.platform, shellKind: meta?.shell?.kind || state.shell?.kind || 'posix' };
  const list = (Array.isArray(filePaths) ? filePaths : [filePaths]).map(String).filter(Boolean);
  if (!list.length) return false;
  const text = joinDroppedPaths(list, options);
  return insertTextIntoPane(paneId, text);
}

function openContextBridgeModal(items, {
  instruction = '', preferPaneId = null, title = '发送上下文给 Agent', agentsOnly = false, excludePaneId = null, canReceive = null,
} = {}) {
  const contextItems = (Array.isArray(items) ? items : [items]).filter(
    (item) => item && typeof item === 'object',
  );
  if (!contextItems.length) {
    showToast({ tone: 'info', title: '没有可发送的上下文内容' });
    return;
  }
  const livePanes = activePanes().filter((meta) =>
    meta.running && meta.id !== excludePaneId && (!agentsOnly || meta.agent) && (!canReceive || canReceive(meta)));
  if (!livePanes.length) {
    showToast({
      tone: 'warning',
      title: agentsOnly ? '当前工程没有可交接的 Agent' : '当前工程没有运行中的窗格',
      text: canReceive ? '请选择未锁定、空闲且不同于执行窗格的本地 Agent。' : agentsOnly ? '请先在当前工程启动目标 Agent。' : '请先打开一个 Agent 或终端窗格，再发送上下文。',
    });
    return;
  }
  const sameTarget = (meta, original) => Boolean(meta?.running && original && !meta.inputLocked &&
    meta.createdAt === original.createdAt && meta.restarts === original.restarts &&
    meta.agent?.id === original.agent?.id && paneBelongsToProject(meta) &&
    (!canReceive || (canReceive(meta) && meta.agentSession?.id === original.agentSession?.id &&
      meta.agentSession?.path === original.agentSession?.path && meta.agent?.source === original.agent?.source &&
      meta.agent?.process?.pid === original.agent?.process?.pid && meta.cwd === original.cwd)));
  const agentPanes = livePanes.filter((meta) => Boolean(meta.agent));
  const defaultPaneId =
    (preferPaneId && livePanes.some((m) => m.id === preferPaneId) ? preferPaneId : null) ||
    (state.focusedPaneId && agentPanes.some((m) => m.id === state.focusedPaneId)
      ? state.focusedPaneId
      : null) ||
    agentPanes[0]?.id ||
    (state.focusedPaneId && livePanes.some((m) => m.id === state.focusedPaneId) ? state.focusedPaneId : null) ||
    livePanes[0].id;
  const html = `
    ${modalHeader(title, '勾选上下文块、补充指令并预览，确认后写入目标窗格')}
    <div class="modal-body">
      <div class="form-error" id="ctx-error" hidden></div>
      <label class="form-label" for="ctx-pane-select"><span>目标窗格</span><span class="hint">${agentsOnly ? '仅发送给当前工程中选定的 Agent' : '优先选择 Agent 窗格；普通 Shell 默认压缩为单行'}</span></label>
      <select class="text-input" id="ctx-pane-select">
        ${livePanes
          .map((meta) => {
            const label = `${meta.title || meta.id}${meta.agent ? `（Agent · ${meta.agent.name || meta.agent.id}）` : '（终端 Shell）'}`;
            return `<option value="${esc(meta.id)}" ${meta.id === defaultPaneId ? 'selected' : ''}>${esc(label)}</option>`;
          })
          .join('')}
      </select>
      <label class="form-label" for="ctx-instruction"><span>补充指令（可选）</span></label>
      <textarea class="text-input pr-textarea" id="ctx-instruction" rows="2" placeholder="例如：帮我分析报错原因并给出修复代码">${esc(instruction)}</textarea>
      <div class="form-label"><span>上下文块（已选 <span id="ctx-selected-count">${contextItems.length}</span> / ${contextItems.length}）</span><span class="hint"><button class="link-btn" type="button" id="ctx-toggle-all">全选/清空</button></span></div>
      <div class="branch-list">
        ${contextItems
          .map(
            (item, index) =>
              `<label class="settings-check"><input type="checkbox" data-ctx-item="${index}" checked /><span>[${esc(contextKindLabel(item.kind))}] ${esc(contextItemTitle(item))}（${sanitizeContextText(item.content).length} 字符）</span></label>`,
          )
          .join('')}
      </div>
      <label class="settings-check"><input type="checkbox" id="ctx-single-line" /><span>压缩为单行（避免在不支持多行粘贴的 Shell 中逐行执行）</span></label>
      <pre class="paste-preview" id="ctx-preview"></pre>
      <div class="window-hint" id="ctx-summary"></div>
    </div>
    <div class="modal-foot">
      <button class="btn btn-ghost" type="button" data-modal-close>取消</button>
      <span class="foot-spacer"></span>
      <button class="btn" type="button" id="ctx-insert">仅插入到输入框</button>
      <button class="btn btn-primary" type="button" id="ctx-send">发送并回车</button>
    </div>`;
  openModal({
    html,
    onMount(modal, close) {
      const errorEl = modal.querySelector('#ctx-error');
      const paneSelect = modal.querySelector('#ctx-pane-select');
      const instructionEl = modal.querySelector('#ctx-instruction');
      const selectedCountEl = modal.querySelector('#ctx-selected-count');
      const singleLineEl = modal.querySelector('#ctx-single-line');
      const previewEl = modal.querySelector('#ctx-preview');
      const summaryEl = modal.querySelector('#ctx-summary');
      const insertBtn = modal.querySelector('#ctx-insert');
      const sendBtn = modal.querySelector('#ctx-send');
      const toggleAllBtn = modal.querySelector('#ctx-toggle-all');
      let singleLineTouched = false;
      const setError = (msg = '') => {
        errorEl.textContent = msg;
        errorEl.hidden = !msg;
      };
      const syncSingleLineDefault = () => {
        if (singleLineTouched) return;
        const meta = state.panes.get(paneSelect.value);
        singleLineEl.checked = !meta?.agent;
      };
      const buildResult = () => {
        const selected = contextItems.filter((_, index) => {
          const box = modal.querySelector(`[data-ctx-item="${index}"]`);
          return box ? box.checked : false;
        });
        return buildAgentContextPrompt({
          items: selected,
          instruction: instructionEl.value,
          singleLine: singleLineEl.checked,
        });
      };
      const refreshPreview = () => {
        const selectedCount = modal.querySelectorAll('[data-ctx-item]:checked').length;
        if (selectedCountEl) selectedCountEl.textContent = String(selectedCount);
        const result = buildResult();
        previewEl.textContent = result.text;
        summaryEl.textContent = `约 ${result.charCount} 字符 · 包含 ${result.includedCount} 块${result.omittedCount ? ` · 已因长度上限省略 ${result.omittedCount} 块` : ''}${result.truncated && !result.omittedCount ? ' · 部分超长内容已截断' : ''}`;
        insertBtn.disabled = sendBtn.disabled = selectedCount === 0;
      };
      modal.querySelector('.branch-list')?.addEventListener('change', refreshPreview);
      instructionEl.addEventListener('input', refreshPreview);
      singleLineEl.addEventListener('change', () => {
        singleLineTouched = true;
        refreshPreview();
      });
      paneSelect.addEventListener('change', () => {
        syncSingleLineDefault();
        refreshPreview();
      });
      toggleAllBtn.addEventListener('click', () => {
        const boxes = [...modal.querySelectorAll('[data-ctx-item]')];
        const anyUnchecked = boxes.some((box) => !box.checked);
        for (const box of boxes) box.checked = anyUnchecked;
        refreshPreview();
      });
      const deliver = (submit) => {
        setError('');
        const targetId = paneSelect.value;
        const meta = state.panes.get(targetId);
        const original = livePanes.find((pane) => pane.id === targetId);
        if (!sameTarget(meta, original)) {
          setError(meta?.inputLocked ? '目标窗格已锁定，请先解锁' : '目标窗格已退出或发生变化，请重新选择');
          return;
        }
        if (state.broadcast && state.broadcastTargets.includes(targetId) && state.broadcastTargets.length > 1) {
          setError('请先关闭广播输入，避免把上下文同时发送给其他窗格');
          return;
        }
        const result = buildResult();
        if (!result.includedCount || !result.text.trim()) {
          setError('请至少勾选一个上下文块');
          return;
        }
        let ok = insertTextIntoPane(targetId, result.text);
        if (!ok && !result.text.includes('\n')) {
          sendTerminalInput(targetId, result.text);
          ok = true;
        }
        if (!ok) {
          setError('目标窗格终端尚未就绪，无法插入；可勾选「压缩为单行」重试');
          return;
        }
        if (submit) {
          sendBtn.disabled = true;
          insertBtn.disabled = true;
          setTimeout(() => {
            if (sameTarget(state.panes.get(targetId), original)) sendTerminalInput(targetId, '\r');
          }, 200);
        }
        close({ restoreFocus: false, silent: true });
        focusTerminal(targetId);
        showToast({
          tone: 'success',
          title: submit ? '已发送上下文到窗格' : '已插入上下文到输入框',
          text: `${meta.title || targetId} · ${result.charCount} 字符`,
          timeout: 2800,
        });
      };
      insertBtn.addEventListener('click', () => deliver(false));
      sendBtn.addEventListener('click', () => deliver(true));
      syncSingleLineDefault();
      refreshPreview();
    },
  });
}

function sendSearchResultToAgent(item) {
  if (!item?.path) return;
  const lineSuffix = item.line ? `:${item.line}` : '';
  openContextBridgeModal(
    [
      {
        kind: item.kind === 'filename' ? 'file' : 'search',
        path: item.path,
        line: item.line || null,
        title: `${item.path}${lineSuffix}`,
        content: item.kind === 'filename' ? `文件名匹配：${item.path}` : item.text || `第 ${item.line || '?'} 行匹配`,
        meta: `项目内相对路径 ${item.path}${item.line ? `，第 ${item.line} 行` : ''}（可用读取文件工具查看完整上下文）`,
      },
    ],
    {
      instruction: '请查看这个文件位置的相关代码并分析；如果需要更多上下文请直接读取该文件。',
      title: '发送搜索结果到 Agent',
    },
  );
}

function handleFileDrop(paneId, event) {
  const files = Array.from(event.dataTransfer?.files || []);
  if (!files.length) return;
  const desktop = window.agentsplitDesktop;
  const paths = [];
  for (const file of files) {
    let filePath = '';
    try {
      filePath = desktop?.getPathForFile?.(file) || file.path || '';
    } catch {
      filePath = '';
    }
    if (filePath) paths.push(filePath);
  }
  if (!paths.length) {
    showToast({
      tone: 'warning',
      title: '无法获取文件路径',
      text: '浏览器模式无法读取拖放文件的本地路径，请使用桌面版（npm start / AgentSplit.exe）。',
    });
    return;
  }
  setFocus(paneId, { focusTerminal: true });
  insertPathsIntoPane(paneId, paths);
}

function openMultilinePasteConfirm(paneId, text) {
  const meta = state.panes.get(paneId);
  const summary = summarizePasteText(text);
  const trailingHint = summary.trailingNewline ? '，末尾包含换行，粘贴后可能立即执行' : '';
  const html = `
    ${modalHeader('确认粘贴多行内容', `目标窗格：${meta?.title || paneId} · ${summary.lineCount} 行`)}
    <div class="modal-body">
      <div class="manual-note">将向终端粘贴 ${summary.lineCount} 行内容${esc(trailingHint)}。如包含命令，请确认后再粘贴。</div>
      <pre class="paste-preview">${esc(summary.preview)}</pre>
      <label class="settings-check"><input type="checkbox" id="paste-confirm-disable" /><span>以后不再确认多行粘贴（可在设置 → 终端中重新开启）</span></label>
    </div>
    <div class="modal-foot">
      <button class="btn btn-ghost" type="button" data-modal-close>取消</button>
      <button class="btn btn-primary" type="button" id="paste-confirm-ok">粘贴 ${summary.lineCount} 行</button>
    </div>`;
  openModal({
    html,
    small: true,
    onMount(modal, close) {
      const okBtn = modal.querySelector('#paste-confirm-ok');
      okBtn.addEventListener('click', async () => {
        okBtn.disabled = true;
        if (modal.querySelector('#paste-confirm-disable')?.checked) {
          try {
            await saveSettings({ confirmMultilinePaste: false });
          } catch {
            // Paste still proceeds even if saving the preference fails.
          }
        }
        close({ restoreFocus: false, silent: true });
        insertTextIntoPane(paneId, text);
      });
    },
  });
}

async function pasteIntoPane(paneId) {
  const view = state.terminal.get(paneId);
  if (!view?.term) return;
  const text = await readClipboard();
  if (text) {
    if (state.settings?.confirmMultilinePaste !== false && isMultilinePasteText(text)) {
      openMultilinePasteConfirm(paneId, text);
    } else {
      insertTextIntoPane(paneId, text);
    }
    return;
  }
  try {
    const imagePath = await saveClipboardScreenshot();
    if (imagePath) {
      insertPathsIntoPane(paneId, [imagePath]);
      showToast({
        tone: 'success',
        title: '已保存剪贴板图片',
        text: `${imagePath} · 已插入路径`,
        timeout: 3800,
      });
      return;
    }
  } catch (err) {
    showToast({ tone: 'error', title: '剪贴板图片保存失败', text: err?.message || '未知错误' });
  }
  focusTerminal(paneId);
}

function notifyPendingInput(dropped = 0) {
  const now = Date.now();
  if (now - pendingInputNoticeAt < 3000) return;
  pendingInputNoticeAt = now;
  showToast({
    tone: dropped > 0 ? 'warning' : 'info',
    title: dropped > 0 ? '离线输入超出上限' : '连接未就绪，输入已暂存',
    text:
      dropped > 0
        ? `已丢弃最早的 ${dropped} 个字符；重连后发送剩余输入。`
        : `重连完成后会自动发送已暂存的 ${inputQueue.chars} 个字符。`,
    timeout: 3000,
  });
}

function flushPendingInput(paneId) {
  if (!socket || state.wsState !== 'open' || !inputQueue.pending(paneId)) return false;
  const result = inputQueue.drain(paneId, (chunk) =>
    socket.send({ type: 'input', paneId, data: chunk }),
  );
  if (result.failed && result.sent > 0) notifyPendingInput();
  return !result.failed;
}

function flushAllPendingInput() {
  for (const paneId of inputQueue.paneIds()) flushPendingInput(paneId);
}

const lockedInputNoticeAt = new Map();

function sendTerminalInput(paneId, data) {
  if (!paneId || typeof data !== 'string' || !data) return;
  if (!socket || state.wsState !== 'open' || inputQueue.pending(paneId) > 0) {
    const queued = inputQueue.enqueue(paneId, data);
    if (queued.dropped > 0 || !socket || state.wsState !== 'open') notifyPendingInput(queued.dropped);
    flushPendingInput(paneId);
    return;
  }
  const chunks = splitTerminalInput(data, TERMINAL_INPUT_CHUNK_CHARS);
  for (let index = 0; index < chunks.length; index += 1) {
    if (socket.send({ type: 'input', paneId, data: chunks[index] })) continue;
    const remaining = chunks.slice(index).join('');
    const queued = inputQueue.enqueue(paneId, remaining);
    notifyPendingInput(queued.dropped);
    break;
  }
}

function onTerminalData(paneId, data) {
  if (!data) return;
  const meta = state.panes.get(paneId);
  if (meta?.inputLocked) {
    const now = Date.now();
    if (now - (lockedInputNoticeAt.get(paneId) || 0) > 1500) {
      lockedInputNoticeAt.set(paneId, now);
      showToast({ tone: 'warning', title: '窗格输入已锁定', text: '点击标题栏的锁图标解锁后再输入', timeout: 1800 });
    }
    return;
  }
  const view = state.terminal.get(paneId);
  const userInitiated = Boolean(view && Date.now() - view.lastUserInputAt < 250);
  if (state.broadcast && userInitiated) {
    const targets = state.broadcastTargets.filter((id) => {
      const meta = state.panes.get(id);
      return Boolean(meta && meta.running);
    });
    state.broadcastTargets = targets;
    if (!targets.length) {
      state.broadcast = false;
      updateBroadcastUI();
    } else if (targets.includes(paneId)) {
      for (const id of targets) sendTerminalInput(id, data);
      flashPanes(targets);
      return;
    }
  }
  sendTerminalInput(paneId, data);
}

function flushTerminalOutput(view) {
  if (!view || view.disposed || !view.term || view.terminalWriting) return;
  const term = view.term;
  while (Array.isArray(view.pendingReplayQueue) && view.pendingReplayQueue.length) {
    const action = view.pendingReplayQueue.shift();
    if (!action) continue;
    if (view.disposed || view.term !== term) return;
    if (action.kind === 'reset') {
      try {
        term.reset();
      } catch {
        // ignore
      }
      resetCommandMarkRecords(view);
      markPaneRecordDirty(view);
      continue;
    }
    const msg = action.msg || {};
    if (msg.reset || msg.truncated) {
      try {
        term.reset();
      } catch {
        // ignore
      }
      resetCommandMarkRecords(view);
      markPaneRecordDirty(view);
    }
    if (msg.data) {
      view.terminalWriting = true;
      const markEpoch = Number(view.commandMarkEpoch) || 0;
      const restoreMarks = action.restoreMarks;
      try {
        term.write(msg.data, () => {
          view.terminalWriting = false;
          if (view.disposed || view.term !== term) return;
          if (markEpoch === (Number(view.commandMarkEpoch) || 0) && restoreMarks) {
            restoreCommandMarksFromSnapshot(view, restoreMarks);
          }
          markPaneRecordDirty(view);
          flushTerminalOutput(view);
        });
      } catch {
        view.terminalWriting = false;
      }
      return;
    }
    if (action.restoreMarks) restoreCommandMarksFromSnapshot(view, action.restoreMarks);
  }
  if (!view.writeBacklog.length) return;
  const data = view.writeBacklog.join('');
  view.writeBacklog = [];
  view.writeBacklogChars = 0;
  view.terminalWriting = true;
  try {
    term.write(data, () => {
      view.terminalWriting = false;
      if (view.disposed || view.term !== term) return;
      markPaneRecordDirty(view);
      flushTerminalOutput(view);
    });
  } catch {
    view.terminalWriting = false;
  }
}

function queueTerminalOutput(view, data) {
  if (!view?.term || view.disposed || typeof data !== 'string' || !data) return;
  if (state.outputResyncInProgress) return;
  view.writeBacklog.push(data);
  view.writeBacklogChars += data.length;
  if (view.writeBacklogChars > MAX_CLIENT_WRITE_BACKLOG) {
    triggerClientOutputResync();
    return;
  }
  flushTerminalOutput(view);
}

function clearOutputResync() {
  clearTimeout(outputResyncTimer);
  outputResyncTimer = null;
  state.outputResyncInProgress = false;
}

function triggerClientOutputResync() {
  if (state.outputResyncInProgress) return;
  state.outputResyncInProgress = true;
  // The attach replay supersedes all pending live chunks/actions.
  state.pendingData.clear();
  state.pendingReplay.clear();
  for (const view of state.terminal.values()) {
    if (!view) continue;
    view.writeBacklog = [];
    view.writeBacklogChars = 0;
    view.pendingReplayQueue = [];
  }
  let attempts = 0;
  const send = () => {
    if (!socket || state.wsState !== 'open') {
      clearOutputResync();
      return;
    }
    try {
      if (!socket.send({ type: 'attach', seqs: {} })) {
        clearOutputResync();
        socket.reconnectNow?.();
      }
    } catch {
      clearOutputResync();
      socket.reconnectNow?.();
    }
  };
  const waitForIdle = () => {
    let busy = false;
    for (const view of state.terminal.values()) {
      if (view && !view.disposed && view.terminalWriting) {
        busy = true;
        break;
      }
    }
    if (busy && attempts < 200) {
      attempts += 1;
      setTimeout(waitForIdle, 20);
    } else {
      send();
    }
  };
  waitForIdle();
  outputResyncTimer = setTimeout(() => {
    if (!state.outputResyncInProgress) return;
    clearOutputResync();
    socket?.reconnectNow?.();
  }, 10000);
}

function handleTerminalBell(view) {
  if (!view || view.disposed) return;
  const settings = state.settings || {};
  if (settings.terminalBell === false) return;
  flashPanes([view.paneId]);
  if (settings.terminalBellNotify !== true) return;
  if (settings.notificationsEnabled === false) return;
  if (!document.hidden && document.hasFocus()) return;
  const now = Date.now();
  if (now - (view.lastBellNotifyAt || 0) < 3000) return;
  view.lastBellNotifyAt = now;
  const meta = state.panes.get(view.paneId);
  notifySystem('终端响铃', `${meta?.title || '终端窗格'} 发出终端提示音`, {
    paneId: view.paneId,
    force: true,
    sound: settings.notificationSound !== false,
  });
}

function flashPanes(ids) {
  for (const id of ids) {
    const view = state.terminal.get(id);
    if (!view || view.disposed) continue;
    // Keep the flash continuously visible during rapid broadcast typing
    // without forcing synchronous layout on every keystroke.
    if (view.flashTimer) continue;
    view.paneEl.classList.add('term-flash');
    view.flashTimer = setTimeout(() => {
      view.flashTimer = null;
      view.paneEl.classList.remove('term-flash');
    }, 300);
  }
}

// ------------------------------------------------------------------ fitting

function fitTerminal(paneId, { force = false } = {}) {
  const view = state.terminal.get(paneId);
  if (!view?.term || !view.host.isConnected) return;
  const hostWidth = view.host.clientWidth;
  const hostHeight = view.host.clientHeight;
  if (hostWidth < 24 || hostHeight < 24) return;
  if (!force && !view.fitDirty && hostWidth === view.lastFitWidth && hostHeight === view.lastFitHeight) {
    return;
  }
  try {
    view.fit.fit();
  } catch {
    return;
  }
  view.lastFitWidth = hostWidth;
  view.lastFitHeight = hostHeight;
  view.fitDirty = false;
  updatePaneScrollBottom(view);
  const cols = view.term.cols;
  const rows = view.term.rows;
  if (cols !== view.lastCols || rows !== view.lastRows) {
    view.lastCols = cols;
    view.lastRows = rows;
    socket?.send({ type: 'resize', paneId, cols, rows });
  }
}

const fitQueuedPaneIds = new Set();
let fitFrameRaf = 0;
let fitAllPending = false;

function scheduleFitFrame() {
  if (fitFrameRaf) return;
  fitFrameRaf = requestAnimationFrame(() => {
    fitFrameRaf = 0;
    const full = fitAllPending;
    fitAllPending = false;
    const queued = full ? null : Array.from(fitQueuedPaneIds);
    fitQueuedPaneIds.clear();
    if (full) {
      fitAll();
      return;
    }
    for (const paneId of queued) {
      if (state.terminal.has(paneId)) fitTerminal(paneId);
    }
  });
}

function scheduleFitPane(paneId) {
  if (!paneId || !state.terminal.has(paneId)) return;
  fitQueuedPaneIds.add(paneId);
  scheduleFitFrame();
}

function scheduleFitAll() {
  fitAllPending = true;
  scheduleFitFrame();
}

function fitAll({ forceResize = false, force = false } = {}) {
  const mustFit = forceResize || force;
  for (const [paneId, view] of state.terminal) {
    if (!isPaneViewVisible(view)) continue;
    if (forceResize) {
      view.lastCols = 0;
      view.lastRows = 0;
    }
    fitTerminal(paneId, { force: mustFit });
  }
}

// ------------------------------------------------------------------ focus / maximize

function focusTerminal(paneId) {
  const view = state.terminal.get(paneId);
  if (!view?.term) return;
  requestAnimationFrame(() => {
    try {
      view.term.focus();
    } catch {
      // ignore
    }
  });
}

function rememberPreviousFocus(nextPaneId) {
  const previous = state.focusedPaneId;
  if (previous && previous !== nextPaneId && state.panes.has(previous)) {
    state.lastFocusedPaneId = previous;
  }
}

function updateFocusClasses() {
  const blinkEnabled = state.settings?.terminalCursorBlink !== false && !prefersReducedMotion();
  for (const [paneId, view] of state.terminal) {
    const focused = paneId === state.focusedPaneId;
    view.paneEl.classList.toggle('is-focused', focused);
    const blink = blinkEnabled && focused;
    if (view.term && view.term.options.cursorBlink !== blink) {
      try {
        view.term.options.cursorBlink = blink;
      } catch {
        // ignore option update failures
      }
    }
  }
}

function setFocus(paneId, { focusTerminal: shouldFocus = true } = {}) {
  if (!state.panes.has(paneId)) return;
  const meta = state.panes.get(paneId);
  const targetProject = paneProjectTarget(meta) || meta?.cwd || '';
  const currentProject = state.projectPath || state.defaultCwd || '';
  if (targetProject && normalizeProjectKey(targetProject) !== normalizeProjectKey(currentProject)) {
    setProjectPath(targetProject, { silent: true });
  }
  let changed = false;
  if (state.focusedPaneId !== paneId) {
    rememberPreviousFocus(paneId);
    state.focusedPaneId = paneId;
    changed = true;
  }
  if (state.maximizedPaneId && state.maximizedPaneId !== paneId) {
    state.maximizedPaneId = null;
    applyMaximizedClasses();
    updateAllPaneUI();
    scheduleFitAll();
  }
  if (changed) {
    updateFocusClasses();
    renderSidebar();
    savePrefsDebounced();
    const focusedView = state.terminal.get(paneId);
    if (focusedView && isPaneViewVisible(focusedView) && !focusedView.webgl && !focusedView.webglDisabled) {
      syncWebglForVisiblePanes();
    }
  }
  if (shouldFocus) focusTerminal(paneId);
}

function applyMaximizedClasses() {
  const maximized = Boolean(state.maximizedPaneId && state.panes.has(state.maximizedPaneId));
  els.workspace.classList.toggle('maximized', maximized);
  for (const [paneId, view] of state.terminal) {
    view.paneEl.classList.toggle('is-maximized', paneId === state.maximizedPaneId);
  }
  syncWebglForVisiblePanes();
}

function toggleMaximize(paneId) {
  if (!state.panes.has(paneId)) return;
  state.maximizedPaneId = state.maximizedPaneId === paneId ? null : paneId;
  if (state.focusedPaneId !== paneId) rememberPreviousFocus(paneId);
  state.focusedPaneId = paneId;
  applyMaximizedClasses();
  updateFocusClasses();
  updateAllPaneUI();
  renderSidebar();
  savePrefsDebounced();
  scheduleFitAll();
  setTimeout(() => fitAll(), 80);
  focusTerminal(paneId);
}

// ------------------------------------------------------------------ workspace rendering / layout

function workspaceLayoutSize() {
  const ws = els.workspace;
  if (!ws) return { width: 0, height: 0 };
  const style = window.getComputedStyle(ws);
  const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
  const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
  return {
    width: Math.max(0, ws.clientWidth - padX),
    height: Math.max(0, ws.clientHeight - padY),
  };
}

function fitLayoutToWorkspace(node) {
  if (!node || node.type === 'leaf') return node;
  const ids = collectPaneIds(node);
  if (ids.length < 2) return node;
  const { width, height } = workspaceLayoutSize();
  if (!(width > 0) || !(height > 0)) return node;
  return fitLayoutToWorkspaceSize(node, width, height);
}

function disposeInactivePaneViews() {
  const currentKey = normalizeProjectKey(state.projectPath || state.defaultCwd || '');
  const previousKey = previousProjectPath ? normalizeProjectKey(previousProjectPath) : '';
  const keepIds = new Set();
  if (previousKey && previousKey !== currentKey) {
    let retained = 0;
    for (const meta of state.panes.values()) {
      if (retained >= RETAINED_INACTIVE_VIEW_LIMIT) break;
      if (!state.terminal.has(meta.id)) continue;
      if (!paneBelongsToProject(meta, previousProjectPath)) continue;
      keepIds.add(meta.id);
      retained += 1;
    }
  }
  for (const paneId of Array.from(state.terminal.keys())) {
    if (keepIds.has(paneId)) {
      state.suspendedOutputPanes.delete(paneId);
      continue;
    }
    const meta = state.panes.get(paneId);
    if (meta && paneBelongsToProject(meta)) continue;
    disposeView(paneId);
    clearPendingForPane(paneId);
    if (meta) state.suspendedOutputPanes.add(paneId);
  }
}

function syncEmptyStateCopy() {
  if (!els.emptyState) return;
  const title = els.emptyState.querySelector('#empty-title');
  const subtitle = els.emptyState.querySelector('#empty-subtitle');
  if (!title || !subtitle) return;
  const project = state.projectPath || state.defaultCwd || '';
  if (project) {
    title.textContent = '从启动 Agent 开始';
    subtitle.textContent = `在「${projectNameOf(project)}」中启动智能体或 Shell，窗格可自由分屏、拖动与最大化。`;
  } else {
    title.textContent = '从选择工程开始';
    subtitle.textContent = '选择工程并启动 Agent，窗格可自由分屏、拖动与最大化。';
  }
}

function renderWorkspace() {
  closeContextMenu();
  disposeInactivePaneViews();
  const ws = els.workspace;
  ws.innerHTML = '';
  const ids = activePaneIds();
  const nextLayout = reconcileLayout(state.layout, ids);
  state.layout = nextLayout ? fitLayoutToWorkspace(nextLayout) : nextLayout;
  const resumedPaneIds = [];

  if (!state.layout) {
    els.emptyState.hidden = false;
    syncEmptyStateCopy();
    state.focusedPaneId = null;
    state.maximizedPaneId = null;
  } else {
    els.emptyState.hidden = true;
    const panelIds = new Set(collectPaneIds(state.layout));
    if (!state.focusedPaneId || !panelIds.has(state.focusedPaneId)) {
      state.focusedPaneId = firstLeaf(state.layout)?.paneId || null;
    }
    if (state.maximizedPaneId && !panelIds.has(state.maximizedPaneId)) {
      state.maximizedPaneId = null;
    }
    if (state.maximizedPaneId && state.maximizedPaneId !== state.focusedPaneId) {
      state.maximizedPaneId = null;
    }
    ws.appendChild(renderLayoutNode(state.layout));
    for (const id of panelIds) {
      const view = ensurePaneView(id);
      if (view) view.fitDirty = true;
      if (state.suspendedOutputPanes.has(id)) {
        state.suspendedOutputPanes.delete(id);
        resumedPaneIds.push(id);
      }
    }
  }
  if (resumedPaneIds.length && !requestPaneReplay(resumedPaneIds)) {
    for (const id of resumedPaneIds) state.lastSeq.delete(id);
  }
  applyMaximizedClasses();
  updateFocusClasses();
  updateAllPaneUI();
  renderSidebar();
  updateTopbar();
  scheduleFitAll();
  savePrefsDebounced();
}

function setPaneDropZone(paneEl, zone) {
  const active = ['left', 'right', 'top', 'bottom', 'center'].includes(zone);
  paneEl.classList.toggle('is-pane-drop-target', active);
  if (active) paneEl.dataset.dropZone = zone;
  else delete paneEl.dataset.dropZone;
}

function paneDropZone(paneEl, event) {
  const rect = paneEl.getBoundingClientRect();
  if (!rect.width || !rect.height) return 'center';
  const x = (Number(event.clientX) - rect.left) / rect.width;
  const y = (Number(event.clientY) - rect.top) / rect.height;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return 'center';
  const distances = [
    ['left', x],
    ['right', 1 - x],
    ['top', y],
    ['bottom', 1 - y],
  ].sort((a, b) => a[1] - b[1]);
  return distances[0][1] <= 0.22 ? distances[0][0] : 'center';
}

function clearPaneDragState() {
  state.dragPaneId = null;
  for (const view of state.terminal.values()) {
    view.paneEl.classList.remove('is-dragging');
    setPaneDropZone(view.paneEl, '');
  }
}

function movePaneRelative(sourceId, targetId, zone = 'center') {
  if (!sourceId || !targetId || sourceId === targetId) return false;
  if (!state.panes.has(sourceId) || !state.panes.has(targetId)) return false;
  const position = ['left', 'right', 'top', 'bottom'].includes(zone) ? zone : 'center';
  const next =
    position === 'center'
      ? swapPaneIds(state.layout, sourceId, targetId)
      : movePane(state.layout, sourceId, targetId, position);
  if (!next || next === state.layout) return false;
  state.layout = next;
  if (state.maximizedPaneId && state.maximizedPaneId !== state.focusedPaneId) state.maximizedPaneId = null;
  renderWorkspace();
  const autoBalanced = state.layout !== next;
  const sourceName = state.panes.get(sourceId)?.title || sourceId;
  const targetName = state.panes.get(targetId)?.title || targetId;
  const side = { left: '左侧', right: '右侧', top: '上方', bottom: '下方' }[position];
  showToast({
    tone: 'info',
    title: position === 'center' ? '已交换窗格位置' : '已移动窗格',
    text:
      (position === 'center' ? `${sourceName} ↔ ${targetName}` : `${sourceName} → 「${targetName}」${side}`) +
      (autoBalanced ? '（空间不足，已自动均衡布局）' : ''),
    timeout: 2400,
  });
  return true;
}

function resetSplitLayout() {
  const ids = collectPaneIds(state.layout).filter((id) => state.panes.has(id));
  if (ids.length < 2) {
    showToast({ tone: 'info', title: '至少需要两个窗格才能重置分屏布局', timeout: 2400 });
    return false;
  }
  state.layout = buildDefaultLayout(ids);
  state.maximizedPaneId = null;
  renderWorkspace();
  showToast({
    tone: 'success',
    title: '已重置为等分分屏',
    text: `${ids.length} 个窗格已按均衡网格排列`,
    timeout: 2200,
  });
  return true;
}

function renderLayoutNode(node) {
  if (!node) return document.createElement('div');
  if (node.type === 'leaf') {
    const view = createPaneView(node.paneId);
    return view ? view.paneEl : document.createElement('div');
  }
  const ratio = clampRatio(node.ratio);
  node.ratio = ratio;
  const container = document.createElement('div');
  container.className = `split split-${node.dir}`;
  const slotA = document.createElement('div');
  slotA.className = 'split-slot';
  slotA.style.flex = `${ratio} 1 0`;
  const slotB = document.createElement('div');
  slotB.className = 'split-slot';
  slotB.style.flex = `${1 - ratio} 1 0`;
  const sash = document.createElement('div');
  sash.className = 'sash';
  sash.tabIndex = 0;
  sash.setAttribute('role', 'separator');
  sash.setAttribute('aria-orientation', node.dir === 'row' ? 'vertical' : 'horizontal');
  sash.setAttribute('aria-valuemin', '12');
  sash.setAttribute('aria-valuemax', '88');
  sash.setAttribute('aria-valuenow', String(Math.round(ratio * 100)));
  sash.setAttribute('aria-label', '调整窗格大小，方向键微调，双击等分');
  sash.title = '拖动调整窗格大小 · 双击等分 · 方向键微调';
  slotA.appendChild(renderLayoutNode(node.a));
  slotB.appendChild(renderLayoutNode(node.b));
  container.append(slotA, sash, slotB);
  attachSashDrag(sash, container, slotA, slotB, node);
  return container;
}

function attachSashDrag(sash, container, slotA, slotB, node) {
  const horizontal = node.dir === 'row';
  const ratioBounds = () => {
    const rect = container.getBoundingClientRect();
    const usable = (horizontal ? rect.width : rect.height) - 6;
    if (usable <= 24) return { min: 0.12, max: 0.88, usable: 0 };
    const minPixels = horizontal ? 180 : 110;
    const min = Math.min(0.45, Math.max(0.12, minPixels / usable));
    return { min, max: 1 - min, usable };
  };
  const applyRatio = (value) => {
    const ratio = clampRatio(value);
    node.ratio = ratio;
    slotA.style.flex = `${ratio} 1 0`;
    slotB.style.flex = `${1 - ratio} 1 0`;
    sash.setAttribute('aria-valuenow', String(Math.round(ratio * 100)));
    scheduleFitAll();
  };
  sash.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    closeContextMenu();
    const rect = container.getBoundingClientRect();
    const usable = (horizontal ? rect.width : rect.height) - 6;
    if (usable <= 24) return;
    const bounds = ratioBounds();
    const ratioAt = (clientX, clientY) => {
      const position = (horizontal ? clientX - rect.left : clientY - rect.top) - 3;
      return Math.max(bounds.min, Math.min(bounds.max, position / usable));
    };
    sash.classList.add('is-dragging');
    document.body.classList.add('is-resizing');
    document.body.style.cursor = horizontal ? 'col-resize' : 'row-resize';
    try {
      sash.setPointerCapture(event.pointerId);
    } catch {
      // ignore
    }
    const onMove = (ev) => {
      applyRatio(ratioAt(ev.clientX, ev.clientY));
    };
    const finish = () => {
      try {
        sash.releasePointerCapture(event.pointerId);
      } catch {
        // ignore
      }
      sash.removeEventListener('pointermove', onMove);
      sash.removeEventListener('pointerup', finish);
      sash.removeEventListener('pointercancel', finish);
      sash.classList.remove('is-dragging');
      document.body.classList.remove('is-resizing');
      document.body.style.cursor = '';
      savePrefsDebounced();
      fitAll();
    };
    sash.addEventListener('pointermove', onMove);
    sash.addEventListener('pointerup', finish);
    sash.addEventListener('pointercancel', finish);
  });
  sash.addEventListener('dblclick', () => {
    applyRatio(0.5);
    savePrefsDebounced();
    setTimeout(() => fitAll(), 80);
  });
  sash.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    const decreaseKey = horizontal ? 'ArrowLeft' : 'ArrowUp';
    const increaseKey = horizontal ? 'ArrowRight' : 'ArrowDown';
    if (event.key !== decreaseKey && event.key !== increaseKey && event.key !== 'Home') return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Home') {
      applyRatio(0.5);
    } else {
      const bounds = ratioBounds();
      const step = event.shiftKey ? 0.1 : 0.02;
      const next = Number(node.ratio || 0.5) + (event.key === increaseKey ? step : -step);
      applyRatio(Math.max(bounds.min, Math.min(bounds.max, next)));
    }
    savePrefsDebounced();
  });
}

// ------------------------------------------------------------------ pane UI

function updateAllPaneUI() {
  for (const paneId of state.panes.keys()) {
    if (state.terminal.has(paneId)) updatePaneUI(paneId);
  }
}

function updatePaneUI(paneId) {
  const meta = state.panes.get(paneId);
  const view = state.terminal.get(paneId);
  if (!meta || !view) return;
  const visual = paneVisual(meta);
  const status = statusInfo(meta);
  const full = atPaneLimit();
  const isMax = state.maximizedPaneId === paneId;
  const sourceHint = meta.agent ? SOURCE_TEXT[meta.agent.source] || '自动' : '未识别到 agent';
  const commandMark = view.activeCommandMark || view.lastCommandMark;
  const headerKey = [
    meta.title,
    meta.cwd,
    meta.agent?.id,
    meta.agent?.name,
    meta.agent?.source,
    meta.agent?.glyph,
    meta.agent?.color,
    meta.agent?.manifestVersion,
    meta.agent?.process?.pid,
    meta.shell?.label,
    meta.inputLocked === true ? 'locked' : 'unlocked',
    meta.remote ? `${meta.remote.kind}:${meta.remote.host || meta.remote.container || ''}` : '',
    status.cls,
    status.label,
    status.hint,
    full,
    isMax,
    state.maxPanes,
    commandMark
      ? `${commandMark.id}\u0002${commandMark.running ? 'running' : commandMark.exitCode ?? 'unknown'}\u0002${commandMark.durationMs ?? ''}\u0002${commandMark.command}`
      : '',
  ].join('\u0001');
  if (view.lastHeaderKey !== headerKey) {
    view.lastHeaderKey = headerKey;
    const badge = meta.agent
      ? `<button class="agent-badge ${meta.agent.source === 'manual' ? 'is-manual' : ''}" type="button" data-pane-action="override" style="--badge-color:${esc(meta.agent.color)}" title="识别来源：${esc(sourceHint)}。点击可手动指定智能体">${esc(meta.agent.glyph)} ${esc(meta.agent.name)}</button>`
      : `<button class="agent-badge is-shell" type="button" data-pane-action="override" title="当前未识别到 agent，点击可手动指定">${esc(meta.shell?.label || 'Shell')}</button>`;
    const commandGlyph = commandMark
      ? commandMark.running
        ? '…'
        : commandMark.exitCode === 0
          ? '✓'
          : Number.isFinite(commandMark.exitCode)
            ? '✗'
            : '•'
      : '';
    const commandBadge = commandMark
      ? `<button class="pane-cmd-badge ${commandMarkStatusClass(commandMark)}" type="button" data-pane-action="command-history" title="${esc(commandMarkTooltip(commandMark))}">${commandGlyph}${commandMark.durationMs != null ? ` ${esc(formatCommandDuration(commandMark.durationMs))}` : commandMark.running ? ' 运行中' : ''}</button>`
      : '';

    view.headerEl.innerHTML = `
      <div class="pane-heading">
        <span class="pane-drag-handle" draggable="true" data-role="drag-handle" title="拖动到其他窗格交换位置" aria-label="拖动交换窗格位置">⋮⋮</span>
        <span class="pane-glyph" style="--agent-color:${esc(meta.agent ? visual.color : '#94a3b8')}">${esc(visual.glyph)}</span>
        <span class="pane-title" data-role="title" title="双击重命名 · ${esc(meta.cwd)}">${esc(meta.title)}</span>
        ${badge}
      </div>
      <div class="pane-actions">
        <span class="pane-resource" data-role="resource" hidden></span>
        <span class="pane-conflict" data-role="conflict" hidden title="另一个客户端正在输入此窗格">协作中</span>
        ${commandBadge}
        <span class="status-pill ${status.cls}" title="${esc(status.hint)}"><i class="status-dot"></i><span class="status-text">${esc(status.label)}</span></span>
        <button class="pane-btn ${meta.inputLocked ? 'is-active' : ''}" type="button" data-pane-action="toggle-input-lock" title="${meta.inputLocked ? '解锁窗格输入' : '锁定窗格输入（防止误触或多人协作时误输入）'}" aria-label="${meta.inputLocked ? '解锁窗格输入' : '锁定窗格输入'}" aria-pressed="${meta.inputLocked ? 'true' : 'false'}">${meta.inputLocked ? ICON.lock : ICON.unlock}</button>
        <button class="pane-btn" type="button" data-pane-action="split-right" title="${full ? `已达 ${state.maxPanes} 个窗格上限` : '向右分屏'}" aria-label="${full ? `已达 ${state.maxPanes} 个窗格上限` : '向右分屏'}" ${full ? 'disabled' : ''}>${ICON.splitRight}</button>
        <button class="pane-btn" type="button" data-pane-action="split-down" title="${full ? `已达 ${state.maxPanes} 个窗格上限` : '向下分屏'}" aria-label="${full ? `已达 ${state.maxPanes} 个窗格上限` : '向下分屏'}" ${full ? 'disabled' : ''}>${ICON.splitDown}</button>
        <button class="pane-btn ${isMax ? 'is-active' : ''}" type="button" data-pane-action="maximize" title="${isMax ? '还原窗格' : '最大化窗格'}" aria-label="${isMax ? '还原窗格' : '最大化窗格'}" aria-pressed="${isMax ? 'true' : 'false'}">${isMax ? ICON.restore : ICON.maximize}</button>
        <button class="pane-btn pane-close" type="button" data-pane-action="close" title="关闭窗格" aria-label="关闭窗格">${ICON.close}</button>
      </div>`;
    view.resourceEl = view.headerEl.querySelector('[data-role="resource"]');
    view.conflictEl = view.headerEl.querySelector('[data-role="conflict"]');
  }

  const cls = view.paneEl.classList;
  cls.remove('st-working', 'st-blocked', 'st-idle', 'st-unknown', 'st-exited');
  cls.add(status.cls);
  cls.toggle('is-focused', paneId === state.focusedPaneId);
  cls.toggle('is-maximized', isMax);

  if (!meta.running) {
    view.exitEl.hidden = false;
    const exitKey = `${meta.exitCode ?? 'unknown'}\u0001${meta.agent?.name || ''}`;
    if (view.lastExitKey !== exitKey) {
      view.lastExitKey = exitKey;
      view.exitEl.innerHTML = `
        <div class="pane-exit-card">
          <div class="pane-exit-title">会话已结束</div>
          <div class="pane-exit-meta">退出码 ${esc(meta.exitCode ?? '未知')}${meta.agent ? ` · ${esc(meta.agent.name)}` : ''}</div>
          <button class="btn btn-primary btn-mini" type="button" data-exit-action="restart">${ICON.restart} 重新启动</button>
        </div>`;
    }
  } else if (!view.exitEl.hidden || view.exitEl.innerHTML) {
    view.exitEl.hidden = true;
    view.exitEl.innerHTML = '';
    view.lastExitKey = '';
  }
  updatePaneStatusIndicators(paneId);
}

const AGENT_SOURCE_LABELS = {
  npm: 'npm 全局',
  bun: 'Bun',
  pnpm: 'pnpm',
  yarn: 'yarn',
  vendor: '独立安装',
  path: 'PATH',
};

function agentSourceLabel(source) {
  return AGENT_SOURCE_LABELS[source] || AGENT_SOURCE_LABELS.path;
}

function agentStatusFor(agentId) {
  return state.agentStatusMap.get(agentId) || null;
}

function formatAgentVersion(version) {
  const text = String(version || '').trim().replace(/^v/i, '');
  return text ? `v${text}` : '';
}

function agentUpdatesAvailableCount() {
  let count = 0;
  for (const agent of state.agentStatusMap.values()) {
    if (agent.update?.updateAvailable) count += 1;
  }
  return count;
}

function formatAgentUpdateDetail(agent) {
  const update = agent?.update;
  if (!update) return '未提供更新检查方式';
  if (update.error) return `检查失败：${update.error}`;
  if (update.kind === 'npm') {
    const pkg = update.package ? ` · npm:${update.package}` : '';
    if (update.latestVersion) {
      const checked = update.latestCheckedAt ? `（${formatLocalTimestamp(update.latestCheckedAt)}）` : '';
      return `最新版 ${formatAgentVersion(update.latestVersion)}${checked}${pkg}`;
    }
    return `npm 来源${pkg} · 尚未检查更新`;
  }
  if (update.kind === 'self') {
    if (!update.canCheck) return '由工具自身更新器维护（请在工具内更新）';
    if (update.latestVersion) {
      const checked = update.latestCheckedAt ? `（${formatLocalTimestamp(update.latestCheckedAt)}）` : '';
      return `最新版 ${formatAgentVersion(update.latestVersion)}${checked}`;
    }
    return '尚未检查更新（使用工具自带检查命令）';
  }
  return '未配置自动检查，请手动查看工具官方更新渠道';
}

function agentVersionUpdateTag(agent) {
  const update = agent?.update;
  if (!update) return '<span class="tool-card-tag is-missing">需手动更新</span>';
  if (update.error) {
    return `<span class="tool-card-tag is-error" title="${esc(update.error)}">检查失败</span>`;
  }
  if (update.updateAvailable === true && update.latestVersion) {
    return `<span class="tool-card-tag is-update">可更新至 ${esc(formatAgentVersion(update.latestVersion))}</span>`;
  }
  if (update.latestVersion && update.updateAvailable === false) {
    return '<span class="tool-card-tag is-ok">已是最新</span>';
  }
  if (update.kind === 'manual') return '<span class="tool-card-tag is-missing">需手动更新</span>';
  if (update.kind === 'self' && !update.canCheck) {
    return '<span class="tool-card-tag is-missing">工具内自更新</span>';
  }
  return '<span class="tool-card-tag is-missing">未检查更新</span>';
}

function applyRuntimeAdapters(adapters, { render = true } = {}) {
  if (!Array.isArray(adapters)) return;
  state.adapters = adapters;
  state.adapterMap = new Map(state.adapters.map((a) => [a.id, a]));
  if (state.shellAdapter) state.adapterMap.set('shell', state.shellAdapter);
  if (render) {
    renderSidebar();
    updateTopbar();
  }
}

function applyAgentStatus(data) {
  state.agentStatus = data && typeof data === 'object' ? data : null;
  const map = new Map();
  if (Array.isArray(data?.agents)) {
    for (const agent of data.agents) {
      if (agent?.id) map.set(agent.id, agent);
    }
  }
  state.agentStatusMap = map;
  renderSidebar();
  try {
    modalAgentStatusSync?.();
  } catch {
    // ignore panel refresh errors
  }
}

async function refreshAgentStatus({ refresh = false, checkUpdates = false, silent = true } = {}) {
  const seq = ++state.agentStatusSeq;
  state.agentStatusLoading = true;
  try {
    modalAgentStatusSync?.();
  } catch {
    // ignore panel refresh errors
  }
  try {
    const data = checkUpdates
      ? await apiFetch('/api/agents/check-updates', {
          method: 'POST',
          body: { refresh: Boolean(refresh) },
          timeoutMs: 300000,
        })
      : await apiFetch(`/api/agents/status${refresh ? '?refresh=1' : ''}`);
    if (seq !== state.agentStatusSeq) return null;
    state.agentStatusError = '';
    applyAgentStatus(data);
    if (!silent) {
      const updates = agentUpdatesAvailableCount();
      const disabled = data?.updateCheck?.enabled === false;
      showToast({
        tone: updates ? 'info' : 'success',
        title: checkUpdates
          ? disabled
            ? '更新检查已关闭'
            : updates
              ? `发现 ${updates} 个可更新的 Agent`
              : '已检查的 Agent 均为最新版'
          : '已刷新本机 Agent 版本',
        timeout: 3000,
      });
    }
    return data;
  } catch (err) {
    if (seq !== state.agentStatusSeq) return null;
    state.agentStatusError = err?.message || '读取 Agent 版本失败';
    if (!silent) {
      showToast({
        tone: 'error',
        title: checkUpdates ? '检查 Agent 更新失败' : '刷新 Agent 版本失败',
        text: state.agentStatusError,
      });
    }
    return null;
  } finally {
    if (seq === state.agentStatusSeq) {
      state.agentStatusLoading = false;
      try {
        modalAgentStatusSync?.();
      } catch {
        // ignore panel refresh errors
      }
    }
  }
}

async function initAgentVersions() {
  const initial = await refreshAgentStatus({ silent: true });
  if (!initial || initial.updateCheck?.enabled === false) return;
  await refreshAgentStatus({ checkUpdates: true, silent: true });
}

function renderSidebar() {
  if (!els.sidebarPanes) return;
  const panes = activePanes();
  const order = { blocked: 0, working: 1, idle: 2, unknown: 3, exited: 4 };
  const sorted = panes.slice().sort((a, b) => {
    const aAgent = a.agent ? 1 : 0;
    const bAgent = b.agent ? 1 : 0;
    if (aAgent !== bAgent) return bAgent - aAgent;
    const aOrder = order[a.agent ? a.status : a.running ? 'idle' : 'exited'] ?? 5;
    const bOrder = order[b.agent ? b.status : b.running ? 'idle' : 'exited'] ?? 5;
    if (aOrder !== bOrder) return aOrder - bOrder;
    return a.createdAt - b.createdAt;
  });

  els.agentCount.textContent = String(panes.length);
  const panesSection = els.sidebarPanes.closest('.side-section');
  if (panesSection) panesSection.hidden = sorted.length === 0;
  let panesHtml = '';
  if (sorted.length) {
    panesHtml = sorted
      .map((meta) => {
        const visual = paneVisual(meta);
        const status = statusInfo(meta);
        const stateLabel = meta.agent ? status.label : meta.running ? 'Shell 运行中' : '已退出';
        const stateCls = meta.agent ? `st-${meta.status}` : meta.running ? 'st-idle' : 'st-exited';
        const source = meta.agent ? `${SOURCE_TEXT[meta.agent.source] || '自动'}识别` : meta.shell?.label || 'Shell';
        const active = meta.id === state.focusedPaneId;
        const isMax = state.maximizedPaneId === meta.id;
        const sessionRef = meta.agentSession?.id || meta.agentSession?.path || '';
        const rowTitle = [meta.cwd, status.hint, sessionRef ? `会话：${sessionRef}` : '', '点击切换窗格'].filter(Boolean).join('\n');
        return `
          <div class="agent-row ${meta.agent ? `st-${meta.status}` : ''} ${active ? 'is-active' : ''} ${isMax ? 'is-maximized' : ''}" data-pane-id="${esc(meta.id)}">
            <button class="row-select" type="button" title="${esc(rowTitle)}"${active ? ' aria-current="true"' : ''}>
              <span class="row-glyph" style="--agent-color:${esc(visual.color)}">${esc(visual.glyph)}</span>
              <span class="row-main">
                <span class="row-top">
                  <span class="row-name">${esc(meta.agent ? meta.agent.name : 'Shell')}</span>
                  <span class="row-pane-title">${esc(meta.title)}</span>
                </span>
                <span class="row-sub">
                  <span class="row-state ${stateCls}">${esc(stateLabel)}</span>
                  <span class="row-source">· ${esc(source)}</span>
                </span>
              </span>
              <span class="row-dot"></span>
            </button>
            <button class="row-pane-max" type="button" data-pane-maximize="${esc(meta.id)}" title="${isMax ? '还原窗格' : '放大窗格'}" aria-label="${isMax ? '还原窗格' : '放大窗格'}">${isMax ? ICON.restore : ICON.maximize}</button>
          </div>`;
      })
      .join('');
  }
  if (state.sidebarPanesHtml !== panesHtml) {
    state.sidebarPanesHtml = panesHtml;
    els.sidebarPanes.innerHTML = panesHtml;
  }

  const installed = state.adapters.filter((a) => a.installed);
  els.toolCount.textContent = String(installed.length);
  let toolsHtml = '';
  if (!installed.length) {
    toolsHtml = '<div class="sidebar-empty">PATH 中未发现内置 agent CLI。你仍可在任意窗格里手动运行命令。</div>';
  } else {
    const full = atPaneLimit();
    toolsHtml = installed
      .map((tool) => {
        const status = agentStatusFor(tool.id);
        const versionLabel = status?.version ? formatAgentVersion(status.version) : '';
        const updateAvailable = Boolean(status?.update?.updateAvailable);
        const tooltip = [
          full ? `已达 ${state.maxPanes} 个窗格上限` : `启动 ${tool.name}`,
          status ? `命令：${tool.command || ''}` : '',
          status ? `版本：${versionLabel || '未检测到'}${status.versionRaw && status.version ? `（${status.versionRaw}）` : ''}` : '',
          status ? `路径：${status.path || ''}` : '',
          status ? `来源：${agentSourceLabel(status.source)}` : '',
          status ? `更新：${formatAgentUpdateDetail(status)}` : '',
        ]
          .filter(Boolean)
          .join('\n');
        return `
        <button class="tool-row" type="button" data-tool-id="${esc(tool.id)}" ${full ? 'disabled' : ''} title="${esc(tooltip)}">
          <span class="tool-glyph" style="--agent-color:${esc(tool.color)}">${esc(tool.glyph)}</span>
          <span class="tool-name">${esc(tool.name)}</span>
          <span class="tool-cmd ${updateAvailable ? 'has-update' : ''}">${esc(versionLabel || '—')}${updateAvailable ? ' ↑' : ''}</span>
          <span class="tool-plus">＋</span>
        </button>`;
      })
      .join('');
  }
  if (els.sidebarTools && state.sidebarToolsHtml !== toolsHtml) {
    state.sidebarToolsHtml = toolsHtml;
    els.sidebarTools.innerHTML = toolsHtml;
  }
  renderProjectSessions();
}

function updateTopbar() {
  const panes = activePanes();
  const agentPanes = panes.filter((p) => p.agent);
  const counts = {
    working: agentPanes.filter((p) => p.status === 'working').length,
    blocked: agentPanes.filter((p) => p.status === 'blocked').length,
    idle: agentPanes.filter((p) => p.status === 'idle').length,
  };
  const summaryHtml = agentPanes.length
    ? ['working', 'blocked', 'idle']
        .map(
          (key) =>
            `<span class="summary-chip" data-status="${key}" title="${STATUS_TEXT[key]}"><span class="dot"></span><span>${STATUS_TEXT[key]}</span><strong>${counts[key]}</strong></span>`,
        )
        .join('')
    : '<span class="summary-chip" data-status="empty"><span class="dot"></span><span>暂无运行中的 Agent</span></span>';
  if (state.statusSummaryHtml !== summaryHtml) {
    state.statusSummaryHtml = summaryHtml;
    els.statusSummary.innerHTML = summaryHtml;
  }

  const full = atPaneLimit();
  els.paneCounter.textContent = `${panes.length} / ${state.maxPanes}`;
  els.paneCounter.title = `窗格数量（最多 ${state.maxPanes} 个）`;
  els.paneMenuBtn?.setAttribute('aria-label', `窗格 ${panes.length} / ${state.maxPanes}`);
  els.paneCounter.classList.toggle('is-full', full);
  els.newPaneBtn.disabled = full;
  els.newPaneBtn.title = full ? `已达 ${state.maxPanes} 个窗格上限，请先关闭一个窗格` : '启动智能体或新终端';
  els.emptyNewBtn.disabled = full;
  els.emptyNewBtn.title = full ? `已达 ${state.maxPanes} 个窗格上限，请先关闭一个窗格` : '启动智能体或终端';

  updateBroadcastUI();

  updateProjectChip();
  document.title = counts.blocked > 0 ? `(${counts.blocked}) AgentSplit` : 'AgentSplit';
}

function updateBroadcastUI() {
  state.broadcastTargets = state.broadcastTargets.filter((id) => {
    const meta = state.panes.get(id);
    return Boolean(meta && meta.running && paneBelongsToProject(meta));
  });
  if (state.broadcast && state.broadcastTargets.length === 0) state.broadcast = false;
  const active = Boolean(state.broadcast && state.broadcastTargets.length > 0);
  els.broadcastBanner.hidden = !active;
  if (els.broadcastText) {
    if (active) {
      const names = state.broadcastTargets.map((id) => state.panes.get(id)?.title || id);
      els.broadcastText.textContent = `广播输入已开启：仅发送到选中的 ${state.broadcastTargets.length} 个窗格（${names.join('、')}）；从其他窗格输入仍只发给当前窗格。`;
    } else {
      els.broadcastText.textContent = '广播输入：仅发送到选中的窗格';
    }
  }
  els.broadcastScopeBtn?.setAttribute('aria-expanded', active ? 'true' : 'false');
  els.paneMenuBtn?.classList.toggle('is-broadcasting', active);
}

function updateConnPill() {
  const label =
    state.wsState === 'open' ? '已连接' : state.wsState === 'connecting' ? '连接中' : state.wsState === 'closed' ? '已断开' : '连接中';
  els.connPill.dataset.state = state.wsState;
  els.connText.textContent = label;
  const accessible = `本地服务：${label}`;
  els.connPill.setAttribute('aria-label', accessible);
  els.connPill.title = accessible;
}

function updatePresenceUI() {
  const count = state.presence?.clients?.length || 0;
  state.presenceCount = count;
  if (els.collabPill) {
    els.collabPill.hidden = count <= 1;
    if (els.collabText) {
      els.collabText.textContent = count > 1 ? `协作 ${count}` : '';
      els.collabPill.title =
        count > 1
          ? `当前有 ${count} 个客户端同时连接；多个客户端对同一窗格输入会相互影响`
          : '多客户端协作状态';
      els.collabPill.setAttribute(
        'aria-label',
        count > 1 ? `多客户端协作：${count} 个客户端已连接` : '多客户端协作状态',
      );
    }
  }
  updateAllPaneStatusIndicators();
}

function updatePaneStatusIndicators(paneId = null) {
  const now = Date.now();
  const inputs = Array.isArray(state.presence?.activeInputs) ? state.presence.activeInputs : [];
  const ids = paneId ? [paneId] : Array.from(state.terminal.keys());
  for (const id of ids) {
    const view = state.terminal.get(id);
    if (!view?.headerEl) continue;
    const resourceEl = view.resourceEl;
    if (resourceEl) {
      const resource = state.paneResources.get(id);
      const text = formatPaneResource(resource);
      resourceEl.hidden = !text;
      if (text) resourceEl.textContent = text;
      resourceEl.title = resource
        ? `窗格进程树约 ${resource.processCount} 个进程 · CPU ${Number(resource.cpuPercent || 0).toFixed(1)}% · 内存 ${formatBytesForTitle(resource.memoryBytes)}（单核百分比）`
        : '';
    }
    const conflictEl = view.conflictEl;
    if (conflictEl) {
      const other = inputs.find(
        (entry) =>
          entry.paneId === id &&
          entry.clientId &&
          entry.clientId !== state.clientId &&
          now - Number(entry.at || 0) < 6000,
      );
      conflictEl.hidden = !other;
    }
  }
}

function updateAllPaneStatusIndicators() {
  updatePaneStatusIndicators(null);
}

async function refreshPaneResources() {
  if (!state.ready) return;
  if (resourcePolling) return;
  if (document.hidden || state.wsState !== 'open') {
    updateAllPaneStatusIndicators();
    return;
  }
  const visiblePanes = activePanes();
  checkWorktreeRisks(visiblePanes);
  checkUsageBudget(currentWorkbench());
  if (!visiblePanes.length) {
    if (state.paneResources.size) {
      state.paneResources.clear();
      updateAllPaneStatusIndicators();
    }
    return;
  }
  resourcePolling = true;
  try {
    const data = await apiFetch('/api/panes/resources');
    const map = new Map();
    for (const [id, info] of Object.entries(data?.panes || {})) {
      if (state.panes.has(id) && paneBelongsToProject(state.panes.get(id))) map.set(id, info);
    }
    state.paneResources = map;
    updateAllPaneStatusIndicators();
  } catch {
    updateAllPaneStatusIndicators();
  } finally {
    resourcePolling = false;
  }
}

function resourcePollDelayMs() {
  if (!windowFocused) return 30000;
  const panes = activePanes();
  const count = panes.length;
  if (!count) return 20000;
  const hasBusyPane = panes.some((pane) => pane.status === 'working' || pane.status === 'blocked');
  if (!hasBusyPane) {
    if (count >= 9) return 20000;
    if (count >= 5) return 16000;
    return 12000;
  }
  if (count >= 9) return 16000;
  if (count >= 5) return 12000;
  if (count >= 3) return 10000;
  return 8000;
}

function scheduleResourcePolling(delay = resourcePollDelayMs()) {
  if (resourcePollTimer || document.hidden || !state.ready) return;
  resourcePollTimer = setTimeout(async () => {
    resourcePollTimer = null;
    if (document.hidden || !state.ready) return;
    try {
      await refreshPaneResources();
    } finally {
      scheduleResourcePolling();
    }
  }, delay);
}

function stopResourcePolling() {
  if (!resourcePollTimer) return;
  clearTimeout(resourcePollTimer);
  resourcePollTimer = null;
}

function startResourcePolling() {
  if (resourcePollTimer || document.hidden || !state.ready) return;
  refreshPaneResources();
  scheduleResourcePolling();
}

function handleWindowFocusChange(focused) {
  const next = Boolean(focused);
  if (windowFocused === next) return;
  windowFocused = next;
  if (!state.ready || document.hidden) return;
  if (next) {
    stopResourcePolling();
    startResourcePolling();
    stopSessionsPolling();
    refreshProjectSessions();
    startSessionsPolling();
  } else {
    stopResourcePolling();
    scheduleResourcePolling();
    stopSessionsPolling();
    scheduleSessionsPolling();
  }
}

function toggleBroadcast(force) {
  if (force === false || (state.broadcast && force !== true)) {
    state.broadcast = false;
    updateBroadcastUI();
    savePrefsDebounced();
    return;
  }
  openBroadcastModal();
}

function openBroadcastModal() {
  const running = activePanes().filter((pane) => pane.running);
  if (!running.length) {
    showToast({ tone: 'warning', title: '没有运行中的窗格', text: '先启动至少一个终端，再配置广播范围。' });
    return;
  }
  const selected = new Set(state.broadcast ? state.broadcastTargets : []);
  if (!selected.size) {
    const focused = running.find((pane) => pane.id === state.focusedPaneId);
    if (focused) selected.add(focused.id);
  }
  const rows = running
    .map((meta) => {
      const visual = paneVisual(meta);
      const name = meta.agent ? meta.agent.name : meta.shell?.label || 'Shell';
      return `
        <label class="broadcast-pane-row">
          <input type="checkbox" data-broadcast-pane="${esc(meta.id)}" ${selected.has(meta.id) ? 'checked' : ''} />
          <span class="row-glyph" style="--agent-color:${esc(visual.color)}">${esc(visual.glyph)}</span>
          <span class="broadcast-pane-main">
            <span class="broadcast-pane-name">${esc(meta.title)} <span class="broadcast-pane-agent">· ${esc(name)}</span></span>
            <span class="broadcast-pane-cwd">${esc(meta.cwd || '')}</span>
          </span>
        </label>`;
    })
    .join('');
  const html = `
    ${modalHeader('广播输入范围', '先选择接收窗格；只有从已选中的窗格输入时才会广播到这些目标。')}
    <div class="modal-body">
      <div class="broadcast-modal-toolbar">
        <span class="window-hint">已选 <strong id="broadcast-selected-count">${selected.size}</strong> / ${running.length} 个运行中的窗格</span>
        <span class="foot-spacer"></span>
        <button class="link-btn" type="button" id="broadcast-select-all">全选</button>
        <button class="link-btn" type="button" id="broadcast-select-none">清空</button>
      </div>
      <div class="broadcast-pane-list">${rows}</div>
      <div class="manual-note">开启后，键盘输入与粘贴会发送到选中的窗格；在未选中的窗格中输入仍只发送到当前窗格；终端的自动应答不会广播。</div>
      <div class="form-error" id="broadcast-error" hidden></div>
    </div>
    <div class="modal-foot">
      <button class="btn btn-ghost" type="button" data-modal-close>取消</button>
      <button class="btn btn-primary" type="button" id="broadcast-apply">${state.broadcast ? '更新广播范围' : '开启广播'}</button>
    </div>`;
  openModal({
    html,
    small: true,
    onMount(modal, close) {
      const countEl = modal.querySelector('#broadcast-selected-count');
      const applyBtn = modal.querySelector('#broadcast-apply');
      const errorEl = modal.querySelector('#broadcast-error');
      const boxes = () => Array.from(modal.querySelectorAll('[data-broadcast-pane]'));
      const sync = () => {
        const checked = boxes().filter((box) => box.checked).length;
        countEl.textContent = String(checked);
        applyBtn.disabled = checked === 0;
        errorEl.hidden = checked > 0;
        if (checked > 0) errorEl.textContent = '';
      };
      modal.querySelector('#broadcast-select-all').addEventListener('click', () => {
        for (const box of boxes()) box.checked = true;
        sync();
      });
      modal.querySelector('#broadcast-select-none').addEventListener('click', () => {
        for (const box of boxes()) box.checked = false;
        sync();
      });
      modal.querySelector('.broadcast-pane-list').addEventListener('change', sync);
      applyBtn.addEventListener('click', () => {
        const ids = boxes()
          .filter((box) => box.checked)
          .map((box) => box.dataset.broadcastPane);
        if (!ids.length) {
          errorEl.textContent = '至少选择一个接收窗格。';
          errorEl.hidden = false;
          return;
        }
        state.broadcastTargets = ids;
        state.broadcast = true;
        updateBroadcastUI();
        savePrefsDebounced();
        close({ restoreFocus: false, silent: true });
        showToast({
          tone: 'success',
          title: '已开启广播输入',
          text: `仅发送到 ${ids.length} 个选中窗格`,
          timeout: 2600,
        });
        if (state.focusedPaneId) focusTerminal(state.focusedPaneId);
      });
      sync();
    },
  });
}

function applySidebarWidth() {
  const width = Math.max(220, Math.min(480, Math.round(Number(state.sidebarWidth) || 252)));
  state.sidebarWidth = width;
  els.app?.style.setProperty('--sidebar-width', `${width}px`);
  els.sidebarResizer?.setAttribute('aria-valuenow', String(width));
  els.sidebarResizer?.setAttribute('aria-valuetext', `${width} 像素`);
}

function applySidebarA11y() {
  const open = Boolean(state.sidebarOpen);
  if (els.sidebarToggle) {
    els.sidebarToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    const label = open ? '隐藏侧栏' : '显示侧栏';
    els.sidebarToggle.setAttribute('aria-label', label);
    els.sidebarToggle.title = label;
  }
}

let narrowSidebarAutoHidden = false;
let narrowSidebarRestore = false;
let sidebarDrawerOpen = false;
let sidebarDrawerReturnFocus = null;

function isNarrowSidebarViewport() {
  return window.matchMedia('(max-width: 860px)').matches;
}

function sidebarFocusableElements() {
  if (!els.sidebar) return [];
  return getModalFocusableElements(els.sidebar).filter((element) => element.getClientRects().length > 0);
}

function setDrawerBackgroundInert(inert) {
  // Keep the activity rail (including #sidebar-toggle and section jump
  // buttons) usable while the narrow drawer is open; the drawer covers the
  // topbar and workspace, which must not receive focus or clicks.
  for (const selector of ['.topbar', '.workspace-area']) {
    const el = document.querySelector(selector);
    if (!el) continue;
    if (inert) el.setAttribute('inert', '');
    else el.removeAttribute('inert');
  }
}

function syncSidebarDrawer({ focusSidebar = false, restoreFocus = false } = {}) {
  const open = isNarrowSidebarViewport() && Boolean(state.sidebarOpen);
  const wasOpen = sidebarDrawerOpen;
  // Capture the focused element before marking background regions inert: an
  // inert ancestor can blur the active element immediately.
  if (open && !wasOpen) {
    const active = document.activeElement;
    sidebarDrawerReturnFocus =
      active instanceof HTMLElement && active !== document.body && !els.sidebar?.contains(active)
        ? active
        : null;
  }
  setDrawerBackgroundInert(open);
  if (els.sidebar) {
    if (open) {
      els.sidebar.setAttribute('role', 'dialog');
      els.sidebar.setAttribute('aria-modal', 'true');
    } else {
      els.sidebar.removeAttribute('role');
      els.sidebar.removeAttribute('aria-modal');
    }
  }
  if (open && !wasOpen) {
    if (focusSidebar) {
      const focusWhenVisible = (attempt = 0) => {
        if (!sidebarDrawerOpen) return;
        if (els.sidebar?.contains(document.activeElement)) return;
        const focusables = sidebarFocusableElements();
        (focusables[0] || els.sidebar)?.focus?.({ preventScroll: true });
        if (!els.sidebar?.contains(document.activeElement) && attempt < 8) {
          setTimeout(() => focusWhenVisible(attempt + 1), 40);
        }
      };
      requestAnimationFrame(() => focusWhenVisible());
    }
  } else if (!open && wasOpen) {
    if (restoreFocus) {
      const target =
        sidebarDrawerReturnFocus && document.contains(sidebarDrawerReturnFocus)
          ? sidebarDrawerReturnFocus
          : els.sidebarToggle;
      target?.focus?.({ preventScroll: true });
    }
    sidebarDrawerReturnFocus = null;
  }
  sidebarDrawerOpen = open;
}

function closeNarrowSidebarDrawer({ restoreFocus = true } = {}) {
  if (!isNarrowSidebarViewport() || !state.sidebarOpen) return false;
  state.sidebarOpen = false;
  narrowSidebarRestore = false;
  els.app?.classList.add('sidebar-hidden');
  applySidebarA11y();
  syncSidebarDrawer({ restoreFocus });
  scheduleFitAll();
  setTimeout(() => fitAll(), 200);
  savePrefsDebounced();
  return true;
}

const RAIL_SECTIONS = [
  { id: 'sidebar-section-agents' },
  { id: 'sidebar-section-files', opensFiles: true },
];
let railScrollLockUntil = 0;

function setActiveRailSection(sectionId) {
  const valid = RAIL_SECTIONS.some((item) => item.id === sectionId) ? sectionId : RAIL_SECTIONS[0].id;
  for (const btn of document.querySelectorAll('[data-rail-section]')) {
    const active = btn.dataset.railSection === valid;
    btn.classList.toggle('is-active', active);
    if (active) btn.setAttribute('aria-current', 'location');
    else btn.removeAttribute('aria-current');
  }
  return valid;
}

function jumpToRailSection(sectionId) {
  const meta = RAIL_SECTIONS.find((item) => item.id === sectionId);
  if (!meta) return;
  if (meta.opensFiles) setProjectFilesOpen(true);
  if (!state.sidebarOpen) {
    state.sidebarOpen = true;
    if (narrowSidebarAutoHidden) narrowSidebarRestore = true;
    els.app?.classList.remove('sidebar-hidden');
    applySidebarA11y();
    syncSidebarDrawer({ focusSidebar: isNarrowSidebarViewport() });
    savePrefsDebounced();
    scheduleFitAll();
    setTimeout(() => fitAll(), 200);
  }
  railScrollLockUntil = performance.now() + 650;
  setActiveRailSection(sectionId);
  const target = document.getElementById(sectionId);
  if (target) {
    target.scrollIntoView({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  }
}

function syncRailSectionFromScroll() {
  if (performance.now() < railScrollLockUntil) return;
  const scroller = document.querySelector('.sidebar-scroll');
  if (!scroller) return;
  const scrollTop = scroller.scrollTop;
  if (
    scroller.scrollHeight > scroller.clientHeight + 1 &&
    scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1
  ) {
    setActiveRailSection(RAIL_SECTIONS[RAIL_SECTIONS.length - 1].id);
    return;
  }
  const scrollerTop = scroller.getBoundingClientRect().top;
  let active = RAIL_SECTIONS[0].id;
  for (const section of RAIL_SECTIONS) {
    const el = document.getElementById(section.id);
    if (!el) continue;
    const top = el.getBoundingClientRect().top - scrollerTop + scrollTop;
    if (top <= scrollTop + 24) active = section.id;
  }
  setActiveRailSection(active);
}

function syncResponsiveSidebar() {
  const narrow = isNarrowSidebarViewport();
  let changed = false;
  if (narrow) {
    if (!narrowSidebarAutoHidden) {
      narrowSidebarAutoHidden = true;
      if (state.sidebarOpen) {
        narrowSidebarRestore = true;
        state.sidebarOpen = false;
        changed = true;
      }
    }
  } else if (narrowSidebarAutoHidden) {
    narrowSidebarAutoHidden = false;
    if (narrowSidebarRestore && !state.sidebarOpen) {
      state.sidebarOpen = true;
      changed = true;
    }
    narrowSidebarRestore = false;
  }
  els.app?.classList.toggle('sidebar-hidden', !state.sidebarOpen);
  applySidebarA11y();
  syncSidebarDrawer();
  if (changed && state.ready) {
    scheduleFitAll();
    setTimeout(() => fitAll(), 200);
    savePrefsDebounced();
  }
}

function toggleSidebar() {
  const wasOpen = state.sidebarOpen;
  const focusInsideSidebar = Boolean(
    wasOpen && els.sidebar && els.sidebar.contains(document.activeElement),
  );
  state.sidebarOpen = !state.sidebarOpen;
  if (narrowSidebarAutoHidden) narrowSidebarRestore = state.sidebarOpen;
  els.app.classList.toggle('sidebar-hidden', !state.sidebarOpen);
  applySidebarA11y();
  syncSidebarDrawer({ focusSidebar: state.sidebarOpen && isNarrowSidebarViewport() });
  if (!state.sidebarOpen && focusInsideSidebar) {
    try {
      els.sidebarToggle?.focus({ preventScroll: true });
    } catch {
      els.sidebarToggle?.focus?.();
    }
  }
  savePrefsDebounced();
  scheduleFitAll();
  setTimeout(() => fitAll(), 200);
}

function cyclePaneFocus(direction = 1) {
  const ids = collectPaneIds(state.layout).filter((id) => state.panes.has(id));
  if (!ids.length) return;
  const current = ids.indexOf(state.focusedPaneId);
  const step = direction < 0 ? -1 : 1;
  const index = current < 0 ? (step > 0 ? 0 : ids.length - 1) : (current + step + ids.length) % ids.length;
  const next = ids[index];
  if (state.maximizedPaneId && state.maximizedPaneId !== next) {
    state.maximizedPaneId = null;
    applyMaximizedClasses();
    updateAllPaneUI();
    scheduleFitAll();
  }
  setFocus(next, { focusTerminal: true });
}

function isEditableShortcutTarget(target) {
  if (!target || typeof target !== 'object') return false;
  const tag = String(target.tagName || '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(target.isContentEditable);
}

function handleAppShortcut(event) {
  if (!event || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return false;
  // Never let application shortcuts replace an open modal behind its guard.
  if (modalState?.modal) return false;
  const target = event.target;
  const inEditable = isEditableShortcutTarget(target) && !target.closest?.('.xterm');
  const shortcuts = state.settings.shortcuts || DEFAULT_SHORTCUTS;
  for (const [action, shortcut] of Object.entries(shortcuts)) {
    if (!matchesShortcut(event, shortcut)) continue;
    if (inEditable && action !== 'commandPalette') continue;
    event.preventDefault();
    const focusedPaneId = state.focusedPaneId && state.panes.has(state.focusedPaneId) ? state.focusedPaneId : null;
    if (action === 'commandPalette') openCommandPalette();
    else if (action === 'projectSearch') focusProjectSearch();
    else if (action === 'quickOpen') openQuickOpenModal();
    else if (action === 'newPane') openLaunchModal();
    else if (action === 'newShell') spawnSplit('row');
    else if (action === 'nextPane') cyclePaneFocus(1);
    else if (action === 'nextAttention') attention.next(currentWorkbench());
    else if (action === 'prevPane') cyclePaneFocus(-1);
    else if (action === 'paneSearch') {
      if (focusedPaneId) openPaneSearch(focusedPaneId);
    } else if (action === 'toggleBroadcast') toggleBroadcast();
    else if (action === 'closePane') {
      if (focusedPaneId) requestClosePane(focusedPaneId);
    } else if (action === 'restartPane') {
      if (focusedPaneId) restartPane(focusedPaneId);
    } else if (action === 'maximizePane') {
      if (focusedPaneId) toggleMaximize(focusedPaneId);
    } else if (action === 'toggleSidebar') toggleSidebar();
    else if (action === 'prevCommand') {
      if (focusedPaneId) jumpToAdjacentCommandMark(state.terminal.get(focusedPaneId), -1);
    } else if (action === 'nextCommand') {
      if (focusedPaneId) jumpToAdjacentCommandMark(state.terminal.get(focusedPaneId), 1);
    }
    return true;
  }
  return false;
}

function applyProjectFilesOpen() {
  const open = Boolean(state.projectFilesOpen);
  if (els.filesSectionBody) els.filesSectionBody.hidden = !open;
  if (els.filesToggle) {
    els.filesToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    const arrow = els.filesToggle.querySelector('.file-arrow');
    if (arrow) arrow.textContent = open ? '▾' : '▸';
  }
}

function setProjectFilesOpen(open) {
  const next = Boolean(open);
  if (state.projectFilesOpen === next) {
    applyProjectFilesOpen();
    return;
  }
  state.projectFilesOpen = next;
  applyProjectFilesOpen();
  savePrefsDebounced();
  if (next && state.projectPath && !state.projectFiles.children.has('')) {
    fetchProjectTreeDir('', { force: true });
  }
}

function focusProjectSearch() {
  if (!state.sidebarOpen) {
    state.sidebarOpen = true;
    els.app.classList.remove('sidebar-hidden');
    applySidebarA11y();
    savePrefsDebounced();
    scheduleFitAll();
    setTimeout(() => fitAll(), 200);
  }
  setProjectFilesOpen(true);
  if (!els.projectSearchInput) return;
  els.projectSearchInput.scrollIntoView({ block: 'nearest' });
  els.projectSearchInput.focus();
  els.projectSearchInput.select?.();
}

function projectAbsolutePath(relPath) {
  const sep = state.platform === 'win32' ? '\\' : '/';
  const base = String(state.projectPath || state.defaultCwd || '').replace(/[\\/]+$/, '');
  const rel = String(relPath || '')
    .replace(/^[\\/]+/, '')
    .split('/')
    .join(sep);
  return base ? `${base}${sep}${rel}` : rel;
}

function detectTextLineEnding(text) {
  const value = String(text ?? '');
  if (value.includes('\r\n')) return '\r\n';
  if (value.includes('\r') && !value.includes('\n')) return '\r';
  return '\n';
}

function normalizeTextForEditor(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n');
}

function applyTextLineEnding(text, eol) {
  const normalized = normalizeTextForEditor(text);
  return eol === '\n' ? normalized : normalized.replace(/\n/g, eol);
}

function openFilePreviewModal(relPath, line = 1) {
  const projectPath = state.projectPath || state.defaultCwd || '';
  const targetLine = Math.max(1, Number(line) || 1);
  let discardTimer = null;
  let guardClose = null;
  const html = `
    ${modalHeader(relPath, `工程：${projectNameOf(projectPath)}`)}
    <div class="modal-body" id="file-preview-body"><div class="project-empty">正在读取文件…</div></div>
    <div class="modal-foot">
      <button class="btn btn-ghost" type="button" id="file-preview-open">在编辑器中打开</button>
      <button class="btn" type="button" id="file-preview-edit" hidden>编辑</button>
      <button class="btn btn-ghost" type="button" id="file-preview-undo" hidden>撤销</button>
      <button class="btn btn-ghost" type="button" id="file-preview-redo" hidden>重做</button>
      <button class="btn btn-primary" type="button" id="file-preview-save" hidden>保存</button>
      <button class="btn btn-ghost" type="button" id="file-preview-cancel" hidden>取消编辑</button>
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    onBeforeClose: () => (guardClose ? guardClose() : true),
    onClose: () => {
      clearTimeout(discardTimer);
      discardTimer = null;
    },
    onMount(modal, close) {
      const bodyEl = modal.querySelector('#file-preview-body');
      const openBtn = modal.querySelector('#file-preview-open');
      const editBtn = modal.querySelector('#file-preview-edit');
      const undoBtn = modal.querySelector('#file-preview-undo');
      const redoBtn = modal.querySelector('#file-preview-redo');
      const saveBtn = modal.querySelector('#file-preview-save');
      const cancelBtn = modal.querySelector('#file-preview-cancel');
      let fileData = null;
      let fileEol = '\n';
      let saving = false;
      let discardArmed = false;
      let editApi = null;
      const canEdit = () => Boolean(fileData && !fileData.binary && !fileData.truncated && fileData.hash);
      const normalizedFileContent = () => normalizeTextForEditor(fileData?.content || '');
      const disarmCancel = () => {
        discardArmed = false;
        clearTimeout(discardTimer);
        discardTimer = null;
        if (cancelBtn) {
          cancelBtn.textContent = '取消编辑';
          cancelBtn.classList.remove('btn-danger');
        }
      };
      const updateEditHint = (textarea, hintEl) => {
        if (!textarea || !hintEl) return;
        const dirty = textarea.value !== normalizedFileContent();
        hintEl.textContent = dirty
          ? '已修改 · Ctrl+S 保存 · Ctrl+Z 撤销 · Ctrl+Y / Ctrl+Shift+Z 重做 · Esc 取消'
          : 'Ctrl+S 保存 · Ctrl+Z 撤销 · Ctrl+Y / Ctrl+Shift+Z 重做 · Esc 取消编辑';
      };
      const setMode = (editing) => {
        openBtn.hidden = editing;
        editBtn.hidden = editing || !canEdit();
        undoBtn.hidden = !editing;
        redoBtn.hidden = !editing;
        saveBtn.hidden = !editing;
        cancelBtn.hidden = !editing;
        undoBtn.disabled = true;
        redoBtn.disabled = true;
        saveBtn.disabled = false;
        saveBtn.textContent = '保存';
        disarmCancel();
      };
      const renderPreview = () => {
        editApi = null;
        setMode(false);
        if (!fileData) return;
        if (fileData.binary) {
          bodyEl.innerHTML = `<div class="project-empty">二进制文件，无法文本编辑（${esc(formatFileSize(fileData.size))}）。</div>`;
          return;
        }
        const rawLines = String(fileData.content || '').split(/\r?\n/);
        if (rawLines.length && rawLines[rawLines.length - 1] === '') rawLines.pop();
        const maxLines = 4000;
        const start = Math.max(0, Math.min(targetLine - 1 - maxLines / 2, rawLines.length - maxLines));
        const linesHtml = rawLines.slice(start, start + maxLines)
          .map((text, index) => {
            const number = start + index + 1;
            return `<span class="file-preview-line ${number === targetLine ? 'is-target' : ''}" data-line="${number}"><span class="file-preview-num">${number}</span><span class="file-preview-text">${esc(text || ' ')}</span></span>`;
          })
          .join('');
        bodyEl.innerHTML = `
          <div class="file-preview-meta">${esc(formatFileSize(fileData.size))}${rawLines.length ? ` · ${rawLines.length} 行` : ''}${fileData.truncated ? ' · 已截断' : ''}</div>
          ${fileData.truncated ? '<div class="gh-notice">文件超过 2 MB，仅预览部分内容，无法在应用内编辑。</div>' : ''}
          <pre class="file-preview" tabindex="0" aria-label="文件预览">${linesHtml || '<span class="project-empty">（空文件）</span>'}</pre>
          ${rawLines.length > maxLines ? `<div class="window-hint">显示第 ${start + 1}–${start + maxLines} 行（共 ${rawLines.length} 行）。</div>` : ''}
          ${targetLine > 1 && targetLine > rawLines.length ? `<div class="gh-notice" role="status">第 ${targetLine} 行不在可预览范围内。</div>` : ''}`;
        const targetEl = bodyEl.querySelector('.file-preview-line.is-target');
        if (targetEl) setTimeout(() => targetEl.scrollIntoView({ block: 'center' }), 0);
      };
      const requestCancel = () => {
        if (saving) return;
        const textarea = bodyEl.querySelector('#file-edit-content');
        if (!textarea) {
          renderPreview();
          return;
        }
        const dirty = textarea.value !== normalizedFileContent();
        if (!dirty) {
          disarmCancel();
          renderPreview();
          return;
        }
        if (!discardArmed) {
          discardArmed = true;
          cancelBtn.textContent = '确认放弃修改';
          cancelBtn.classList.add('btn-danger');
          const hintEl = bodyEl.querySelector('#file-edit-hint');
          if (hintEl) hintEl.textContent = '有未保存的修改：再次点击「确认放弃修改」或按 Esc 放弃';
          clearTimeout(discardTimer);
          discardTimer = setTimeout(() => {
            disarmCancel();
            const currentTextarea = bodyEl.querySelector('#file-edit-content');
            if (currentTextarea) updateEditHint(currentTextarea, bodyEl.querySelector('#file-edit-hint'));
          }, 4000);
          return;
        }
        disarmCancel();
        renderPreview();
      };
      guardClose = () => {
        if (saving) return false;
        const textarea = bodyEl.querySelector('#file-edit-content');
        if (!textarea || !fileData || textarea.value === normalizedFileContent()) return true;
        const wasArmed = discardArmed;
        requestCancel();
        return wasArmed;
      };
      const enterEdit = () => {
        if (!canEdit()) return;
        setMode(true);
        bodyEl.innerHTML = `
          <div class="file-preview-meta">${esc(formatFileSize(fileData.size))} · 编辑模式</div>
          <textarea class="file-edit-textarea" id="file-edit-content" aria-label="文件内容编辑器" spellcheck="false" autocomplete="off"></textarea>
          <div class="window-hint" id="file-edit-hint">Ctrl+S 保存 · Ctrl+Z 撤销 · Ctrl+Y / Ctrl+Shift+Z 重做 · Esc 取消编辑</div>
          <div class="file-edit-conflict" id="file-edit-conflict" hidden></div>
          <div class="form-error" id="file-edit-error" hidden></div>`;
        const textarea = bodyEl.querySelector('#file-edit-content');
        const hintEl = bodyEl.querySelector('#file-edit-hint');
        const history = new TextEditHistory(normalizedFileContent());
        const updateButtons = () => {
          undoBtn.disabled = !history.canUndo;
          redoBtn.disabled = !history.canRedo;
          undoBtn.title = history.canUndo ? '撤销 (Ctrl+Z)' : '没有可撤销的操作';
          redoBtn.title = history.canRedo ? '重做 (Ctrl+Y / Ctrl+Shift+Z)' : '没有可重做的操作';
          updateEditHint(textarea, hintEl);
        };
        const applyEntry = (entry) => {
          if (!entry) return false;
          textarea.value = normalizeTextForEditor(entry.value);
          try {
            textarea.setSelectionRange(entry.selectionStart, entry.selectionEnd);
          } catch {
            // ignore selection errors
          }
          disarmCancel();
          updateButtons();
          textarea.focus();
          return true;
        };
        const undo = () => applyEntry(history.undo());
        const redo = () => applyEntry(history.redo());
        editApi = { undo, redo, requestCancel };
        textarea.value = history.value;
        textarea.addEventListener('input', (event) => {
          const previous = history.value;
          const next = textarea.value;
          history.record({
            value: next,
            selectionStart: textarea.selectionStart,
            selectionEnd: textarea.selectionEnd,
            group: editInputGroup(event, previous, next),
            timestamp: Date.now(),
          });
          disarmCancel();
          updateButtons();
        });
        textarea.addEventListener('keydown', (event) => {
          if (event.isComposing) return;
          const mod = Boolean(event.ctrlKey || event.metaKey) && !event.altKey;
          const key = String(event.key || '').toLowerCase();
          if (mod && key === 's') {
            event.preventDefault();
            saveFile(false);
            return;
          }
          if (mod && key === 'z') {
            event.preventDefault();
            if (event.shiftKey) redo();
            else undo();
            return;
          }
          if (mod && key === 'y') {
            event.preventDefault();
            redo();
            return;
          }
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            requestCancel();
          }
        });
        updateButtons();
        textarea.focus();
      };
      const fetchFile = async () => {
        const data = await apiFetch(
          `/api/project/file?path=${encodeURIComponent(projectPath)}&file=${encodeURIComponent(relPath)}`,
        );
        fileData = data;
        fileEol = detectTextLineEnding(data?.content);
        return data;
      };
      const reloadFromDisk = async () => {
        if (saving) return;
        try {
          await fetchFile();
          if (canEdit()) {
            enterEdit();
            showToast({ tone: 'info', title: '已重新加载磁盘版本', text: relPath, timeout: 2400 });
          } else {
            renderPreview();
            showToast({ tone: 'info', title: '已重新加载', text: '当前文件不支持在应用内编辑', timeout: 2800 });
          }
        } catch (err) {
          const errorEl = bodyEl.querySelector('#file-edit-error');
          if (errorEl) {
            errorEl.textContent = err?.message || '重新加载失败';
            errorEl.hidden = false;
          }
        }
      };
      const saveFile = async (force = false) => {
        if (saving || !fileData) return;
        const textarea = bodyEl.querySelector('#file-edit-content');
        if (!textarea) return;
        const draftContent = textarea.value;
        const content = applyTextLineEnding(draftContent, fileEol);
        const errorEl = bodyEl.querySelector('#file-edit-error');
        const conflictEl = bodyEl.querySelector('#file-edit-conflict');
        if (errorEl) errorEl.hidden = true;
        if (conflictEl) {
          conflictEl.hidden = true;
          conflictEl.innerHTML = '';
        }
        if (!force && draftContent === normalizedFileContent()) {
          renderPreview();
          return;
        }
        saving = true;
        saveBtn.disabled = true;
        saveBtn.textContent = '保存中…';
        try {
          const result = await apiFetch('/api/project/file', {
            method: 'PUT',
            body: {
              path: projectPath,
              file: relPath,
              content,
              expectedHash: fileData.hash,
              force: Boolean(force),
            },
          });
          fileData = {
            ...fileData,
            content,
            size: result.size,
            hash: result.hash,
            mtimeMs: result.mtimeMs,
            truncated: false,
            binary: false,
          };
          saving = false;
          const hasNewDraft = textarea.isConnected && textarea.value !== draftContent;
          if (hasNewDraft) {
            saveBtn.disabled = false;
            saveBtn.textContent = '保存';
            updateEditHint(textarea, bodyEl.querySelector('#file-edit-hint'));
          } else {
            renderPreview();
          }
          showToast({
            tone: 'success',
            title: hasNewDraft ? '已保存，仍有新的修改待保存' : '文件已保存',
            text: `${relPath} · ${formatFileSize(result.size)}`,
            timeout: 2600,
          });
        } catch (err) {
          saving = false;
          saveBtn.disabled = false;
          saveBtn.textContent = '保存';
          if (err?.status === 409 && err?.code === 'FILE_CHANGED' && conflictEl) {
            conflictEl.hidden = false;
            conflictEl.innerHTML = `
              <div class="gh-notice is-error">文件已被外部修改，磁盘版本与打开时不同。</div>
              <div class="config-actions">
                <button class="btn btn-mini" type="button" id="file-edit-reload">重新加载磁盘版本</button>
                <button class="btn btn-danger btn-mini" type="button" id="file-edit-force">强制保存</button>
              </div>`;
            conflictEl.querySelector('#file-edit-reload')?.addEventListener('click', reloadFromDisk);
            conflictEl.querySelector('#file-edit-force')?.addEventListener('click', () => saveFile(true));
          } else if (errorEl) {
            errorEl.textContent = err?.message || '保存文件失败';
            errorEl.hidden = false;
          }
        }
      };
      openBtn.addEventListener('click', () => {
        clearTimeout(discardTimer);
        discardTimer = null;
        close({ restoreFocus: false, silent: true });
        openProjectFile(relPath, targetLine);
      });
      editBtn.addEventListener('click', enterEdit);
      undoBtn.addEventListener('click', () => editApi?.undo());
      redoBtn.addEventListener('click', () => editApi?.redo());
      saveBtn.addEventListener('click', () => saveFile(false));
      cancelBtn.addEventListener('click', () => {
        if (editApi) editApi.requestCancel();
        else renderPreview();
      });
      fetchFile()
        .then(() => {
          if (!modal.isConnected) return;
          rememberQuickOpenRecentFile(projectPath, relPath);
          renderPreview();
        })
        .catch((err) => {
          if (!modal.isConnected) return;
          bodyEl.innerHTML = `<div class="form-error">${esc(err?.message || '读取文件失败')}</div>`;
        });
    },
  });
}

function parseQuickOpenQuery(raw) {
  const value = String(raw || '').trim();
  const match = /^(.+?):(\d+)(?::\d+)?$/.exec(value);
  if (match && match[1].trim()) return { term: match[1].trim(), line: Math.max(1, Number(match[2]) || 1) };
  return { term: value, line: 0 };
}

function readQuickOpenRecentMap() {
  try {
    const raw = JSON.parse(localStorage.getItem(QUICK_OPEN_RECENT_KEY) || '{}');
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function quickOpenRecentFiles(projectPath) {
  if (!projectPath) return [];
  const list = readQuickOpenRecentMap()[projectPath];
  return Array.isArray(list) ? list.filter((item) => typeof item === 'string' && item) : [];
}

function rememberQuickOpenRecentFile(projectPath, relPath) {
  if (!projectPath) return;
  const normalized = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:\//.test(normalized) || normalized.split('/').includes('..')) return;
  try {
    const map = readQuickOpenRecentMap();
    const prev = Array.isArray(map[projectPath]) ? map[projectPath] : [];
    map[projectPath] = [normalized, ...prev.filter((item) => item !== normalized)].slice(0, QUICK_OPEN_RECENT_LIMIT);
    const keys = Object.keys(map);
    if (keys.length > 20) {
      const keep = new Set([projectPath, ...(state.recentCwds || []).slice(0, 19)]);
      for (const key of keys) if (!keep.has(key)) delete map[key];
    }
    localStorage.setItem(QUICK_OPEN_RECENT_KEY, JSON.stringify(map));
  } catch {
    // Recent files are best-effort; storage can be unavailable.
  }
}

function readPaletteRecentCommands() {
  try {
    const raw = JSON.parse(localStorage.getItem(PALETTE_RECENT_KEY) || '[]');
    return Array.isArray(raw) ? raw.filter((item) => typeof item === 'string' && item) : [];
  } catch {
    return [];
  }
}

function rememberPaletteCommand(id) {
  if (!id) return;
  try {
    const prev = readPaletteRecentCommands();
    localStorage.setItem(PALETTE_RECENT_KEY, JSON.stringify([id, ...prev.filter((item) => item !== id)].slice(0, PALETTE_RECENT_LIMIT)));
  } catch {
    // Recent commands are best-effort; storage can be unavailable.
  }
}

function openQuickOpenModal() {
  const projectPath = state.projectPath || '';
  if (!projectPath) {
    showToast({ tone: 'warning', title: '未选择工程', text: '请先选择工程后再快速打开文件。' });
    return;
  }
  let request = null;
  let timer = null;
  let results = [];
  let selected = 0;
  let openOnReady = false;
  let error = '';
  let explicitLine = 0;
  const html = `
    ${modalHeader('快速打开工程文件', `工程：${projectNameOf(projectPath)} · 支持 file:line 跳转 · ↑↓ 选择 · Enter 打开 · Esc 关闭`)}
    <div class="modal-body">
      <input class="text-input command-input" id="quick-open-input" type="text" placeholder="输入文件名或路径片段（支持 file:line 跳转）…" autocomplete="off" spellcheck="false" autofocus role="combobox" aria-autocomplete="list" aria-expanded="true" aria-controls="quick-open-list" aria-activedescendant="" aria-label="搜索工程文件" />
      <div class="command-list" id="quick-open-list" role="listbox" aria-label="文件列表"></div>
    </div>
    <div class="modal-foot">
      <span class="window-hint" id="quick-open-status" role="status"></span>
      <button class="link-btn" type="button" id="quick-open-clear" hidden>清空本工程记录</button>
      <span class="foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    small: true,
    onClose() {
      clearTimeout(timer);
      request?.abort();
    },
    onMount(modal, close) {
      const input = modal.querySelector('#quick-open-input');
      const list = modal.querySelector('#quick-open-list');
      const status = modal.querySelector('#quick-open-status');
      const clearBtn = modal.querySelector('#quick-open-clear');
      const render = () => {
        const recent = !input.value.trim();
        clearBtn.hidden = !recent || !results.length;
        status.textContent = results.length ? `${recent ? '最近打开' : '搜索结果'} · ${results.length}` : '';
        if (request) {
          list.removeAttribute('role');
          list.innerHTML = '<div class="command-empty" role="status">正在搜索工程文件…</div>';
          input.setAttribute('aria-expanded', 'false');
          input.removeAttribute('aria-activedescendant');
          return;
        }
        if (error) {
          list.removeAttribute('role');
          list.innerHTML = `<div class="form-error" role="alert">${esc(error)}</div>`;
          input.setAttribute('aria-expanded', 'false');
          input.removeAttribute('aria-activedescendant');
          return;
        }
        if (!results.length) {
          list.removeAttribute('role');
          list.innerHTML = `<div class="command-empty" role="status">${recent ? '输入文件名或路径片段开始搜索（支持 file:line 指定行号）' : '没有匹配的文件'}</div>`;
          input.setAttribute('aria-expanded', 'false');
          input.removeAttribute('aria-activedescendant');
          return;
        }
        if (selected >= results.length) selected = results.length - 1;
        if (selected < 0) selected = 0;
        list.setAttribute('role', 'listbox');
        list.innerHTML = results
          .map((item, index) => {
            const lineLabel = explicitLine || item.line || 0;
            const split = item.path.lastIndexOf('/') + 1;
            const folder = item.path.slice(0, split) || '工程根目录';
            return `
          <button class="command-item ${index === selected ? 'is-selected' : ''}" type="button" role="option" tabindex="-1" title="${esc(item.path)}" id="quick-open-option-${index}" aria-selected="${index === selected ? 'true' : 'false'}" data-quick-open-index="${index}">
            <span class="command-title">${esc(item.path.slice(split))}${lineLabel ? `:${lineLabel}` : ''}</span>
            <span class="command-hint">${esc(folder)}${item.text ? ` · ${esc(item.text)}` : ''}</span>
          </button>`;
          })
          .join('');
        input.setAttribute('aria-expanded', 'true');
        input.setAttribute('aria-activedescendant', `quick-open-option-${selected}`);
        list.querySelector('.is-selected')?.scrollIntoView({ block: 'nearest' });
      };
      const choose = (index) => {
        const item = results[index];
        if (!item?.path) return;
        clearTimeout(timer);
        timer = null;
        close({ restoreFocus: false, silent: true });
        openFilePreviewModal(item.path, explicitLine || item.line || 1);
      };
      const search = async (query, signal) => {
        try {
          const data = await apiFetch(
            `/api/project/search?path=${encodeURIComponent(projectPath)}&q=${encodeURIComponent(query)}&limit=50`,
            { signal },
          );
          if (signal.aborted || !modal.isConnected) return;
          // A file:line target must not resolve to a file merely mentioning that name.
          results = (data.results || []).filter((item) => item.path && (!explicitLine || item.kind === 'filename'));
          const exact = results.findIndex((item) => item.path === query && item.kind === 'filename');
          if (exact > 0) results.unshift(...results.splice(exact, 1));
        } catch (err) {
          if (signal.aborted || !modal.isConnected) return;
          error = err?.message || '搜索工程文件失败';
        }
        request = null;
        if (openOnReady && results.length) choose(0);
        else render();
      };
      const updateQuery = () => {
        clearTimeout(timer);
        request?.abort();
        const { term, line } = parseQuickOpenQuery(input.value);
        explicitLine = line;
        selected = 0;
        error = '';
        openOnReady = false;
        results = term ? [] : quickOpenRecentFiles(projectPath).map((path) => ({ path }));
        request = term ? new AbortController() : null;
        if (request) timer = setTimeout(search, 120, term.replace(/\\/g, '/').replace(/^\.\//, ''), request.signal);
        render();
      };
      clearBtn.addEventListener('click', () => {
        const map = readQuickOpenRecentMap();
        delete map[projectPath];
        try {
          localStorage.setItem(QUICK_OPEN_RECENT_KEY, JSON.stringify(map));
          updateQuery();
          input.focus();
        } catch {
          showToast({ tone: 'warning', title: '无法清空最近打开的文件' });
        }
      });
      input.addEventListener('input', updateQuery);
      input.addEventListener('keydown', (event) => {
        if (event.isComposing) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          if (request) openOnReady = true;
          else choose(selected);
          return;
        }
        if (!results.length || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const prev = list.children[selected];
        if (event.key === 'Home') selected = 0;
        else if (event.key === 'End') selected = results.length - 1;
        else selected = (selected + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
        const next = list.children[selected];
        prev.classList.remove('is-selected');
        prev.setAttribute('aria-selected', 'false');
        next.classList.add('is-selected');
        next.setAttribute('aria-selected', 'true');
        input.setAttribute('aria-activedescendant', next.id);
        next.scrollIntoView({ block: 'nearest' });
      });
      list.addEventListener('click', (event) => {
        const row = event.target.closest('[data-quick-open-index]');
        if (!row) return;
        choose(Number(row.dataset.quickOpenIndex));
      });
      updateQuery();
    },
  });
}

async function openProjectFile(relPath, line = 1) {
  const absolute = projectAbsolutePath(relPath);
  try {
    await apiFetch('/api/files/open', { method: 'POST', body: { path: absolute, line: line || 1, column: 1 } });
  } catch (err) {
    showToast({ tone: 'error', title: '无法打开文件', text: `${relPath}：${err?.message || '未知错误'}`, timeout: 4200 });
  }
}

function insertProjectFileIntoTerminal(relPath, line = null, { relative = false } = {}) {
  const paneId = state.focusedPaneId || firstLeaf(state.layout)?.paneId || null;
  if (!paneId || !state.panes.has(paneId)) {
    showToast({ tone: 'warning', title: '当前没有窗格', text: '先启动一个终端窗格，再点击文件插入路径。' });
    return;
  }
  const target = relative
    ? String(relPath || '')
        .replace(/^[\\/]+/, '')
        .split('/')
        .join(state.platform === 'win32' ? '\\' : '/')
    : projectAbsolutePath(relPath);
  insertPathsIntoPane(paneId, [line ? `${target}:${line}` : target]);
}

function renderTreeEntries(entries, depth, pf) {
  return entries
    .map((entry) => {
      const pad = 6 + depth * 12;
      if (entry.type === 'dir') {
        const expanded = pf.expanded.has(entry.path);
        const loading = pf.loadingDirs.has(entry.path);
        const children = pf.children.get(entry.path);
        const dirError = pf.dirErrors.get(entry.path);
        let html = `<button class="file-row is-dir" type="button" data-tree-dir="${esc(entry.path)}" aria-expanded="${expanded ? 'true' : 'false'}" style="padding-left:${pad}px" title="${esc(entry.path)}"><span class="file-arrow">${expanded ? '▾' : '▸'}</span><span class="file-name">${esc(entry.name)}</span></button>`;
        if (expanded) {
          if (dirError) {
            html += `<div class="gh-notice is-error" style="margin-left:${pad + 12}px;padding:4px 6px;font-size:10px">${esc(dirError)}</div>`;
          } else if (loading || !children) {
            html += `<div class="file-row is-dir" style="padding-left:${pad + 12}px;cursor:default"><span class="file-name">正在读取…</span></div>`;
          } else {
            html += renderTreeEntries(children, depth + 1, pf);
            if (pf.truncated.get(entry.path)) {
              html += `<div class="window-hint" style="padding-left:${pad + 12}px">目录条目过多，已截断显示</div>`;
            }
          }
        }
        return html;
      }
      return `<div class="file-row-wrap" style="padding-left:${pad + 4}px">
        <button class="file-row is-file" type="button" data-tree-file="${esc(entry.path)}" title="在编辑器中打开：${esc(entry.path)}"><span class="file-arrow">↗</span><span class="file-name">${esc(entry.name)}</span></button>
        <button class="file-row-action" type="button" data-tree-insert="${esc(entry.path)}" title="插入绝对路径到当前终端">＋</button>
      </div>`;
    })
    .join('');
}

function renderProjectFiles() {
  const treeEl = els.projectTree;
  if (!treeEl) return;
  const pf = state.projectFiles;
  const render = (html) => {
    if (treeEl.__agentsplitHtml === html) return;
    treeEl.__agentsplitHtml = html;
    treeEl.innerHTML = html;
  };
  if (!state.projectPath) {
    render('<div class="project-empty">未选择工程</div>');
    return;
  }
  if (pf.searchQuery) {
    if (pf.searchLoading && !pf.searchResults.length) {
      render('<div class="project-empty">正在搜索…</div>');
      return;
    }
    if (pf.searchError && !pf.searchResults.length) {
      render(`<div class="gh-notice is-error">${esc(pf.searchError)}</div>`);
      return;
    }
    if (!pf.searchResults.length) {
      render('<div class="project-empty">没有匹配结果</div>');
      return;
    }
    const metaParts = [`已显示 ${pf.searchResults.length} 条结果`];
    if (pf.searchEngine) metaParts.push(pf.searchEngine === 'rg' ? 'ripgrep' : 'Node');
    if (pf.searchRegex) metaParts.push('正则 · 仅内容');
    render(
      `<div class="project-search-meta">${esc(metaParts.join(' · '))}</div>` +
      pf.searchResults
        .map(
          (item, index) => `
        <div class="file-row-wrap">
          <button class="file-row search-result" type="button" data-file-open="${esc(item.path)}" data-file-line="${esc(item.line || 1)}" title="打开：${esc(`${item.path}${item.line ? `:${item.line}` : ''}`)}">
            <span class="search-result-path">${esc(item.path)}${item.line ? `:${item.line}` : ''}</span>
            <span class="search-result-text">${esc(item.kind === 'filename' ? '文件名匹配' : item.text || '')}</span>
          </button>
          <button class="file-row-action" type="button" data-file-insert="${esc(item.path)}" data-file-insert-line="${esc(item.line || '')}" title="${item.line ? '插入绝对路径（含行号）到当前终端' : '插入绝对路径到当前终端'}">＋</button>
          <button class="file-row-action" type="button" data-search-send="${index}" title="将文件与匹配上下文发送到 Agent 窗格">↗</button>
        </div>`,
        )
        .join('') +
      (pf.searchTruncated
        ? `<button class="btn btn-mini project-search-more" type="button" data-project-search-more ${pf.searchLoadingMore ? 'disabled' : ''}>${pf.searchLoadingMore ? '正在加载…' : '加载更多结果'}</button>`
        : ''),
    );
    return;
  }
  if (pf.error) {
    render(`<div class="gh-notice is-error">${esc(pf.error)}</div>`);
    return;
  }
  if (!pf.children.has('')) {
    render('<div class="project-empty">正在读取工程文件…</div>');
    return;
  }
  const entries = pf.children.get('') || [];
  render(
    entries.length
      ? renderTreeEntries(entries, 0, pf) +
        (pf.truncated.get('') ? '<div class="window-hint">目录条目过多，已截断显示</div>' : '')
      : '<div class="project-empty">工程目录为空</div>',
  );
}

async function fetchProjectTreeDir(dir = '', { force = false } = {}) {
  const pf = state.projectFiles;
  const projectPath = state.projectPath;
  if (!projectPath || !els.projectTree) return;
  if (!force && (pf.children.has(dir) || pf.loadingDirs.has(dir))) return;
  if (pf.loadingDirs.has(dir)) return;
  const generation = pf.generation;
  pf.loadingDirs.add(dir);
  if (!dir) renderProjectFiles();
  try {
    const data = await apiFetch(
      `/api/project/tree?path=${encodeURIComponent(projectPath)}&dir=${encodeURIComponent(dir)}`,
    );
    if (state.projectFiles !== pf || pf.generation !== generation) return;
    pf.children.set(dir, Array.isArray(data?.entries) ? data.entries : []);
    pf.truncated.set(dir, Boolean(data?.truncated));
    pf.dirErrors.delete(dir);
    if (dir === '') pf.error = null;
  } catch (err) {
    if (state.projectFiles !== pf || pf.generation !== generation) return;
    const message = err?.message || '读取工程文件失败';
    if (dir === '') {
      pf.error = message;
      if (!pf.children.has(dir)) pf.children.set(dir, []);
    } else {
      pf.dirErrors.set(dir, message);
      pf.children.delete(dir);
    }
  } finally {
    if (state.projectFiles === pf && pf.generation === generation) {
      pf.loadingDirs.delete(dir);
      renderProjectFiles();
    }
  }
}

function applyProjectSearchFilterInputs() {
  const pf = state.projectFiles;
  if (els.projectSearchCase) els.projectSearchCase.checked = Boolean(pf.searchCaseSensitive);
  if (els.projectSearchRegex) els.projectSearchRegex.checked = Boolean(pf.searchRegex);
  if (els.projectSearchInclude) els.projectSearchInclude.value = pf.searchInclude || '';
  if (els.projectSearchExclude) els.projectSearchExclude.value = pf.searchExclude || '';
  if (els.projectSearchType) els.projectSearchType.value = pf.searchType || '';
}

function resetProjectFiles({ reload = true } = {}) {
  const pf = state.projectFiles;
  pf.generation++;
  pf.children.clear();
  pf.expanded.clear();
  pf.loadingDirs.clear();
  pf.truncated.clear();
  pf.dirErrors.clear();
  pf.error = null;
  pf.searchQuery = '';
  pf.searchResults = [];
  pf.searchTruncated = false;
  pf.searchError = '';
  pf.searchLoading = false;
  pf.searchEngine = '';
  pf.searchSeq++;
  clearTimeout(projectSearchTimer);
  if (els.projectSearchInput) els.projectSearchInput.value = '';
  renderProjectFiles();
  if (reload && state.projectPath && state.projectFilesOpen) fetchProjectTreeDir('', { force: true });
}

const PROJECT_SEARCH_PAGE_SIZE = 100;

async function runProjectSearch(query, seq, { append = false } = {}) {
  const pf = state.projectFiles;
  const projectPath = state.projectPath;
  if (!projectPath) return;
  const offset = append ? pf.searchResults.length : 0;
  const params = new URLSearchParams({ path: projectPath, q: query, limit: String(PROJECT_SEARCH_PAGE_SIZE), offset: String(offset) });
  if (pf.searchCaseSensitive) params.set('case', '1');
  if (pf.searchRegex) params.set('regex', '1');
  if (pf.searchInclude.trim()) params.set('include', pf.searchInclude.trim());
  if (pf.searchExclude.trim()) params.set('exclude', pf.searchExclude.trim());
  if (pf.searchType.trim()) params.set('type', pf.searchType.trim());
  try {
    const data = await apiFetch(`/api/project/search?${params.toString()}`);
    if (seq !== pf.searchSeq || state.projectFiles !== pf) return;
    const incoming = Array.isArray(data?.results) ? data.results : [];
    if (append) {
      const seen = new Set(pf.searchResults.map((item) => `${item.path}\u0000${item.line ?? ''}\u0000${item.kind}`));
      for (const item of incoming) {
        const key = `${item.path}\u0000${item.line ?? ''}\u0000${item.kind}`;
        if (!seen.has(key)) {
          seen.add(key);
          pf.searchResults.push(item);
        }
      }
    } else {
      pf.searchResults = incoming;
    }
    pf.searchOffset = Number.isFinite(data?.nextOffset) ? data.nextOffset : pf.searchResults.length;
    pf.searchTruncated = Boolean(data?.hasMore ?? data?.truncated);
    pf.searchEngine = String(data?.engine || '');
    pf.searchError = '';
  } catch (err) {
    if (seq !== pf.searchSeq || state.projectFiles !== pf) return;
    if (!append) pf.searchResults = [];
    showToast({ tone: 'error', title: '搜索失败', text: err?.message || '未知错误' });
    if (!append) pf.searchError = err?.message || '搜索失败';
  } finally {
    if (seq === pf.searchSeq && state.projectFiles === pf) {
      pf.searchLoading = false;
      pf.searchLoadingMore = false;
      renderProjectFiles();
    }
  }
}

function scheduleProjectSearch() {
  const pf = state.projectFiles;
  clearTimeout(projectSearchTimer);
  const query = String(els.projectSearchInput?.value || '').trim();
  pf.searchSeq++;
  if (!query) {
    pf.searchQuery = '';
    pf.searchResults = [];
    pf.searchLoading = false;
    pf.searchError = '';
    pf.searchTruncated = false;
    pf.searchEngine = '';
    renderProjectFiles();
    return;
  }
  const seq = pf.searchSeq;
  pf.searchQuery = query;
  pf.searchLoading = true;
  pf.searchError = '';
  renderProjectFiles();
  projectSearchTimer = setTimeout(() => runProjectSearch(query, seq), 250);
}

// ------------------------------------------------------------------ snapshot / sync

function notifyTransition(prev, meta) {
  if (!prev) return;
  if (meta.agent && meta.status === 'blocked' && prev.status !== 'blocked') {
    showToast({
      tone: 'blocked',
      title: `${meta.agent.name} 正在等待输入`,
      text: `${meta.title} 需要确认或回答${meta.statusMessage ? `：${meta.statusMessage}` : ''}`,
      actionLabel: '查看',
      onAction: () => {
        if (state.maximizedPaneId && state.maximizedPaneId !== meta.id) {
          state.maximizedPaneId = null;
          applyMaximizedClasses();
          updateAllPaneUI();
          scheduleFitAll();
        }
        setFocus(meta.id, { focusTerminal: true });
      },
      timeout: 7000,
    });
    notifySystem(
      `${meta.agent.name} 正在等待输入`,
      `${meta.title} 需要确认或回答${meta.statusMessage ? `：${meta.statusMessage}` : ''}`,
      { paneId: meta.id },
    );
  }
  if (meta.agent && meta.status === 'idle' && (prev.status === 'working' || prev.status === 'blocked')) {
    const raw = meta.statusSource === 'program-status' ? meta.programStatus?.state : '';
    if (raw === 'error') {
      notifySystem(
        `${meta.agent.name} 执行失败`,
        `${meta.title}${meta.statusMessage ? `：${meta.statusMessage}` : ' 已停止'}`,
        { paneId: meta.id },
      );
    } else {
      notifySystem(
        `${meta.agent.name} 已空闲`,
        `${meta.title} 已完成本轮任务${meta.statusMessage ? `：${meta.statusMessage}` : ''}`,
        { paneId: meta.id },
      );
    }
  }
}

function applySnapshot(panes, { initial = false } = {}) {
  const list = Array.isArray(panes) ? panes : [];
  const incoming = new Set(list.map((p) => p.id));
  let structural = false;

  for (const id of Array.from(state.panes.keys())) {
    if (incoming.has(id)) continue;
    const wasActive = paneBelongsToProject(state.panes.get(id));
    disposeView(id);
    state.panes.delete(id);
    if (typeof attention !== 'undefined') attention.remove(id);
    state.lastSeq.delete(id);
    state.suspendedOutputPanes.delete(id);
    clearPendingForPane(id);
    state.prevStatus.delete(id);
    if (wasActive) {
      state.layout = removePane(state.layout, id);
      structural = true;
    }
  }

  for (const meta of list) {
    const prev = state.panes.get(meta.id);
    const isActive = paneBelongsToProject(meta);
    if (!prev) {
      state.panes.set(meta.id, meta);
      state.prevStatus.set(meta.id, meta.status);
      if (isActive) structural = true;
    } else {
      const wasActive = paneBelongsToProject(prev);
      if (prev.status !== meta.status) notifyTransition(prev, meta);
      state.panes.set(meta.id, meta);
      state.prevStatus.set(meta.id, meta.status);
      if (wasActive !== isActive) structural = true;
    }
    if (typeof attention !== 'undefined') attention.update(meta);
    if (isActive) {
      ensurePaneView(meta.id);
    } else if (!hasLivePaneView(meta.id)) {
      state.suspendedOutputPanes.add(meta.id);
      clearPendingForPane(meta.id);
    }
  }

  const nextLayout = reconcileLayout(state.layout, activePaneIds());
  if (JSON.stringify(nextLayout) !== JSON.stringify(state.layout)) structural = true;
  state.layout = nextLayout;

  if (!state.layout) {
    state.focusedPaneId = null;
    state.maximizedPaneId = null;
  } else {
    const ids = new Set(collectPaneIds(state.layout));
    if (!state.focusedPaneId || !ids.has(state.focusedPaneId)) {
      state.focusedPaneId = firstLeaf(state.layout)?.paneId || null;
    }
    if (state.maximizedPaneId && !ids.has(state.maximizedPaneId)) state.maximizedPaneId = null;
    if (state.maximizedPaneId && state.maximizedPaneId !== state.focusedPaneId) state.maximizedPaneId = null;
  }

  if (structural || initial) {
    renderWorkspace();
  } else {
    applyMaximizedClasses();
    updateFocusClasses();
    updateAllPaneUI();
    renderSidebar();
    updateTopbar();
    savePrefsDebounced();
  }
}

function insertPane(meta, { targetId = null, dir = 'row', focus = true, notifyBalance = null } = {}) {
  if (state.panes.has(meta.id)) {
    upsertPane(meta);
    return;
  }
  state.panes.set(meta.id, meta);
  state.prevStatus.set(meta.id, meta.status);
  if (typeof attention !== 'undefined') attention.update(meta);
  if (!paneBelongsToProject(meta)) {
    if (!hasLivePaneView(meta.id)) {
      state.suspendedOutputPanes.add(meta.id);
      clearPendingForPane(meta.id);
    }
    return;
  }
  const target = targetId && findLeaf(state.layout, targetId) ? targetId : rightmostLeaf(state.layout)?.paneId || null;
  const expectedLayout = state.layout && target
    ? splitPane(state.layout, target, meta.id, dir === 'col' ? 'col' : 'row')
    : leaf(meta.id);
  state.layout = expectedLayout;
  const shouldFocus = focus || !state.focusedPaneId || !state.panes.has(state.focusedPaneId);
  if (shouldFocus) {
    if (state.focusedPaneId !== meta.id) rememberPreviousFocus(meta.id);
    state.focusedPaneId = meta.id;
  }
  state.maximizedPaneId = null;
  renderWorkspace();
  const shouldNotifyBalance = notifyBalance == null ? shouldFocus : Boolean(notifyBalance);
  if (shouldNotifyBalance && state.layout !== expectedLayout) {
    showToast({
      tone: 'info',
      title: '已自动均衡分屏',
      text: '当前窗格空间不足，已切换为更合适的布局。',
      timeout: 2600,
    });
  }
  if (shouldFocus) focusTerminal(meta.id);
  else scheduleFitAll();
  scheduleSessionsRefresh(300);
}

function beginPendingSpawn(pending) {
  const token = { ...pending };
  state.pendingSpawn = token;
  return token;
}

function clearPendingSpawn(token = null) {
  if (!token || state.pendingSpawn === token) state.pendingSpawn = null;
}

function isAbsolutePathLike(value) {
  return /^(?:[a-zA-Z]:[\\/]|\\\\|\/)/.test(String(value || '').trim());
}

function upsertPane(meta) {
  const prev = state.panes.get(meta.id);
  if (!prev) {
    const pending = state.pendingSpawn;
    // Only compare when both sides are absolute: relative launcher input is
    // resolved on the server, so its client-side path is not comparable.
    const projectMatches =
      !pending?.projectPath ||
      !meta.projectPath ||
      !isAbsolutePathLike(pending.projectPath) ||
      !isAbsolutePathLike(meta.projectPath) ||
      normalizeProjectKey(pending.projectPath) === normalizeProjectKey(meta.projectPath);
    if (pending && pending.adapterId === meta.requestedAdapterId && projectMatches) {
      state.pendingSpawn = null;
      insertPane(meta, {
        targetId: pending.targetId,
        dir: pending.dir,
        focus: pending.focus !== false,
        notifyBalance: pending.notifyBalance,
      });
      return;
    }
    insertPane(meta, {});
    return;
  }
  if (prev.status !== meta.status) notifyTransition(prev, meta);
  state.panes.set(meta.id, meta);
  state.prevStatus.set(meta.id, meta.status);
  if (typeof attention !== 'undefined') attention.update(meta);
  if (!paneBelongsToProject(meta)) {
    if (!hasLivePaneView(meta.id)) {
      state.suspendedOutputPanes.add(meta.id);
      clearPendingForPane(meta.id);
    }
    return;
  }
  ensurePaneView(meta.id);
  if (!findLeaf(state.layout, meta.id)) {
    state.layout = reconcileLayout(state.layout, activePaneIds());
    renderWorkspace();
    scheduleSessionsRefresh(300);
    return;
  }
  updatePaneUI(meta.id);
  renderSidebar();
  updateTopbar();
}

function resetForNewServer() {
  previousProjectPath = '';
  paneRestartRequests.clear();
  for (const id of Array.from(state.terminal.keys())) disposeView(id);
  state.paneEls.clear();
  for (const id of state.panes.keys()) {
    if (typeof attention !== 'undefined') attention.remove(id, '服务已重启');
  }
  state.panes.clear();
  state.lastSeq.clear();
  state.suspendedOutputPanes.clear();
  state.pendingData.clear();
  state.pendingReplay.clear();
  inputQueue.clear();
  state.prevStatus.clear();
  state.focusedPaneId = null;
  state.lastFocusedPaneId = null;
  state.maximizedPaneId = null;
  clearPendingSpawn();
  state.presence = { clients: [], activeInputs: [] };
  updatePresenceUI();
  els.workspace.innerHTML = '';
}

// ------------------------------------------------------------------ server actions

function markPendingPaneRejected(paneId) {
  // The pane exited before input could be written; the meta update will follow.
  const meta = state.panes.get(paneId);
  if (meta) updatePaneUI(paneId);
}

function handlePaneAction(action, paneId) {
  if (!state.panes.has(paneId)) return;
  switch (action) {
    case 'split-right':
      spawnSplit('row', paneId);
      break;
    case 'split-down':
      spawnSplit('col', paneId);
      break;
    case 'maximize':
      toggleMaximize(paneId);
      break;
    case 'close':
      requestClosePane(paneId);
      break;
    case 'override':
      setFocus(paneId, { focusTerminal: false });
      openOverrideModal(paneId);
      break;
    case 'restart':
      restartPane(paneId);
      break;
    case 'command-history':
      setFocus(paneId, { focusTerminal: false });
      openCommandMarksModal(paneId);
      break;
    case 'toggle-input-lock':
      togglePaneInputLock(paneId);
      break;
    default:
      break;
  }
}

async function spawnSplit(dir, targetPaneId = null) {
  if (atPaneLimit()) {
    showToast({ tone: 'warning', title: '已达到窗格上限', text: `最多同时打开 ${state.maxPanes} 个窗格，请先关闭一个窗格。` });
    return;
  }
  const focused = state.panes.get(targetPaneId || state.focusedPaneId) || null;
  const targetId = focused?.id && findLeaf(state.layout, focused.id) ? focused.id : rightmostLeaf(state.layout)?.paneId || null;
  const pendingSpawn = beginPendingSpawn({
    targetId,
    dir,
    adapterId: 'shell',
    projectPath: state.projectPath || state.defaultCwd,
  });
  try {
    const { pane } = await apiFetch('/api/panes', {
      method: 'POST',
      body: {
        adapterId: 'shell',
        cwd: focused?.cwd || state.projectPath || state.defaultCwd,
        projectPath: state.projectPath || state.defaultCwd,
        shellProfileId: state.lastShellProfileId || 'default',
      },
    });
    clearPendingSpawn(pendingSpawn);
    if (state.panes.has(pane.id)) {
      upsertPane(pane);
    } else {
      insertPane(pane, { targetId, dir });
    }
    // A project switch can complete while the spawn request is in flight; do
    // not steal focus for a pane that now lives in a background project.
    if (paneBelongsToProject(pane)) focusTerminal(pane.id);
  } catch (err) {
    clearPendingSpawn(pendingSpawn);
    showToast({ tone: 'error', title: '打开窗格失败', text: err.message });
  }
}

async function spawnRemotePane(remote, { title } = {}) {
  if (atPaneLimit()) {
    showToast({ tone: 'warning', title: '已达到窗格上限', text: `最多同时打开 ${state.maxPanes} 个窗格，请先关闭一个窗格。` });
    return null;
  }
  const focused = state.panes.get(state.focusedPaneId) || null;
  const targetId = focused?.id && findLeaf(state.layout, focused.id) ? focused.id : rightmostLeaf(state.layout)?.paneId || null;
  try {
    const { pane } = await apiFetch('/api/panes', {
      method: 'POST',
      body: {
        adapterId: 'shell',
        cwd: state.projectPath || state.defaultCwd,
        projectPath: state.projectPath || state.defaultCwd,
        title: title || undefined,
        remote,
      },
    });
    if (state.panes.has(pane.id)) upsertPane(pane);
    else insertPane(pane, { targetId, dir: 'row' });
    if (paneBelongsToProject(pane)) focusTerminal(pane.id);
    return pane;
  } catch (err) {
    showToast({ tone: 'error', title: '打开远程窗格失败', text: err?.message || '未知错误' });
    return null;
  }
}

function requestClosePane(paneId) {
  const meta = state.panes.get(paneId);
  if (!meta) return;
  const risky = meta.running && (meta.agent || meta.status === 'working' || meta.status === 'blocked');
  if (!risky) {
    closePaneNow(paneId);
    return;
  }
  openConfirmModal({
    title: `关闭「${meta.title}」？`,
    message: `${meta.agent ? `${meta.agent.name} ` : ''}进程仍在运行。关闭窗格会终止它；未保存的工作可能丢失。`,
    confirmLabel: '关闭窗格',
    onConfirm: () => closePaneNow(paneId),
  });
}

async function closePaneNow(paneId) {
  const projectPath = state.projectPath;
  let removed = false;
  try {
    await apiFetch(`/api/panes/${encodeURIComponent(paneId)}`, { method: 'DELETE' });
    // The WS event usually removes it first; keep local state consistent if not.
    if (state.panes.has(paneId)) removePaneLocally(paneId);
    removed = true;
  } catch (err) {
    if (err.status === 404 && state.panes.has(paneId)) {
      removePaneLocally(paneId);
      removed = true;
    } else if (err.status === 404) {
      removed = true;
    } else {
      showToast({ tone: 'error', title: '关闭窗格失败', text: err.message });
    }
  }
  if (removed && state.ready && projectPath) {
    const projectStillHasPanes = Array.from(state.panes.values()).some((meta) =>
      paneBelongsToProject(meta, projectPath),
    );
    if (!projectStillHasPanes) {
      // The debounced sync timer belongs to the currently viewed project only.
      if (normalizeProjectKey(state.projectPath) === normalizeProjectKey(projectPath)) {
        clearTimeout(workspaceSyncTimer);
        workspaceSyncTimer = null;
      }
      await persistProjectWorkspaceNow(projectPath, { allowEmpty: true });
    }
  }
}

function removePaneLocally(paneId) {
  paneRestartRequests.delete(paneId);
  if (!state.panes.has(paneId)) return;
  const wasFocused = state.focusedPaneId === paneId;
  if (state.lastFocusedPaneId === paneId) state.lastFocusedPaneId = null;
  disposeView(paneId);
  state.panes.delete(paneId);
  if (typeof attention !== 'undefined') attention.remove(paneId);
  state.lastSeq.delete(paneId);
  state.suspendedOutputPanes.delete(paneId);
  clearPendingForPane(paneId);
  state.prevStatus.delete(paneId);
  state.layout = removePane(state.layout, paneId);
  if (state.maximizedPaneId === paneId) state.maximizedPaneId = null;
  if (wasFocused || !state.focusedPaneId || !state.panes.has(state.focusedPaneId)) {
    const remaining = new Set(collectPaneIds(state.layout));
    const previous = state.lastFocusedPaneId;
    state.focusedPaneId =
      previous && previous !== paneId && remaining.has(previous) && state.panes.has(previous)
        ? previous
        : firstLeaf(state.layout)?.paneId || null;
  }
  renderWorkspace();
  if (state.focusedPaneId) focusTerminal(state.focusedPaneId);
}

const paneRestartRequests = new Map();

async function restartPane(paneId) {
  if (!state.panes.has(paneId)) return;
  if (paneRestartRequests.has(paneId)) return;
  const request = {};
  paneRestartRequests.set(paneId, request);
  const view = state.terminal.get(paneId);
  const projectKey = normalizeProjectKey(state.projectPath || state.defaultCwd || '');
  // Reset through the write queue so pending xterm writes cannot land after reset.
  queueTerminalReset(view);
  clearPendingForPane(paneId);
  try {
    const { pane } = await apiFetch(`/api/panes/${encodeURIComponent(paneId)}/restart`, { method: 'POST' });
    if (!state.panes.has(paneId) || state.terminal.get(paneId) !== view ||
        paneRestartRequests.get(paneId) !== request) return;
    state.panes.set(pane.id, pane);
    state.prevStatus.set(pane.id, pane.status);
    if (typeof attention !== 'undefined') attention.update(pane);
    updatePaneUI(pane.id);
    renderSidebar();
    updateTopbar();
    if (projectKey === normalizeProjectKey(state.projectPath || state.defaultCwd || '') &&
        paneBelongsToProject(pane) && state.focusedPaneId === paneId) {
      setFocus(paneId, { focusTerminal: true });
    }
    scheduleFitAll();
  } catch (err) {
    if (state.panes.has(paneId) && state.terminal.get(paneId) === view) {
      showToast({ tone: 'error', title: '重新启动失败', text: err.message });
    }
  } finally {
    if (paneRestartRequests.get(paneId) === request) paneRestartRequests.delete(paneId);
  }
}

async function chooseAgentOverride(paneId, agentId) {
  const projectKey = normalizeProjectKey(state.projectPath || state.defaultCwd || '');
  try {
    const { pane } = await apiFetch(`/api/panes/${encodeURIComponent(paneId)}`, {
      method: 'PATCH',
      body: { agentOverride: agentId || null },
    });
    if (!state.panes.has(paneId) || !pane) return;
    const prev = state.panes.get(paneId);
    if (prev && prev.status !== pane.status) notifyTransition(prev, pane);
    const updated = { ...prev, ...pane };
    state.panes.set(paneId, updated);
    state.prevStatus.set(paneId, updated.status);
    if (typeof attention !== 'undefined') attention.update(updated);
    updatePaneUI(paneId);
    renderSidebar();
    updateTopbar();
    closeModal({ restoreFocus: false });
    const sameProject = projectKey === normalizeProjectKey(state.projectPath || state.defaultCwd || '');
    if (sameProject && paneBelongsToProject(updated)) setFocus(paneId, { focusTerminal: true });
  } catch (err) {
    showToast({ tone: 'error', title: '设置智能体失败', text: err.message });
  }
}

async function saveRename(paneId, title) {
  const { pane } = await apiFetch(`/api/panes/${encodeURIComponent(paneId)}`, {
    method: 'PATCH',
    body: { title },
  });
  if (state.panes.has(paneId)) {
    state.panes.set(paneId, pane);
    updatePaneUI(paneId);
    renderSidebar();
    updateTopbar();
  }
}

async function togglePaneInputLock(paneId, lockedOverride = null) {
  const meta = state.panes.get(paneId);
  if (!meta) return;
  const locked = lockedOverride === null ? !meta.inputLocked : lockedOverride === true;
  try {
    const { pane } = await apiFetch(`/api/panes/${encodeURIComponent(paneId)}/input-lock`, {
      method: 'POST',
      body: { locked },
    });
    if (!pane || !state.panes.has(paneId)) return;
    state.panes.set(paneId, { ...state.panes.get(paneId), ...pane });
    updatePaneUI(paneId);
    renderSidebar();
    showToast({
      tone: locked ? 'warning' : 'success',
      title: locked ? '已锁定窗格输入' : '已解锁窗格输入',
      text: locked ? '键盘输入与粘贴将被忽略，协作成员仍可查看输出' : '窗格恢复接收键盘输入',
      timeout: 2200,
    });
  } catch (err) {
    showToast({ tone: 'error', title: '切换输入锁失败', text: err?.message || '未知错误' });
  }
}

// ------------------------------------------------------------------ context menu

function prepareMenuAccessibility(menu) {
  if (!menu) return;
  menu.setAttribute('role', 'menu');
  for (const item of menu.querySelectorAll('.menu-item')) item.setAttribute('role', 'menuitem');
  for (const label of menu.querySelectorAll('.menu-label')) label.setAttribute('role', 'presentation');
  for (const sep of menu.querySelectorAll('.menu-sep')) sep.setAttribute('role', 'separator');
}

function getEnabledMenuItems(menu) {
  if (!menu) return [];
  return Array.from(menu.querySelectorAll('.menu-item')).filter(
    (item) => !item.disabled && !item.hidden && item.getClientRects().length > 0,
  );
}

function focusFirstMenuItem(menu) {
  const first = getEnabledMenuItems(menu)[0];
  if (!first) return;
  try {
    first.focus({ preventScroll: true });
  } catch {
    // ignore focus failures
  }
}

function handleMenuKeydown(event, menu, closeMenu) {
  if (!menu || event.isComposing) return;
  const items = getEnabledMenuItems(menu);
  if (!items.length) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closeMenu();
    return;
  }
  if (event.key === 'Tab') {
    closeMenu();
    return;
  }
  const current = items.indexOf(document.activeElement);
  let next = null;
  if (event.key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % items.length;
  else if (event.key === 'ArrowUp') next = current < 0 ? items.length - 1 : (current - 1 + items.length) % items.length;
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = items.length - 1;
  if (next == null) return;
  event.preventDefault();
  event.stopPropagation();
  try {
    items[next].focus({ preventScroll: true });
  } catch {
    items[next].focus();
  }
}

function showContextMenuAt(x, y) {
  if (els.contextMenu.hidden) contextMenuReturnFocus = document.activeElement;
  els.contextMenu.hidden = false;
  prepareMenuAccessibility(els.contextMenu);
  const rect = els.contextMenu.getBoundingClientRect();
  const left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8));
  const top = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8));
  els.contextMenu.style.left = `${left}px`;
  els.contextMenu.style.top = `${top}px`;
  focusFirstMenuItem(els.contextMenu);
}

function openContextMenu(paneId, x, y) {
  const view = state.terminal.get(paneId);
  if (!view) return;
  closeAppMenu({ restoreFocus: false });
  state.contextMenuPaneId = paneId;
  state.contextMenuFileTarget = null;
  const hasSelection = Boolean(view.term?.hasSelection());
  const buffer = view.term?.buffer?.active;
  const scrolledUp = Boolean(buffer && buffer.viewportY < buffer.baseY);
  const isMax = state.maximizedPaneId === paneId;
  const isScriptPane = Boolean(state.panes.get(paneId)?.scriptCommand);
  const isInputLocked = Boolean(state.panes.get(paneId)?.inputLocked);
  const commandMarkCount = commandMarkRecords(view).length;
  els.contextMenu.innerHTML = `
    <button class="menu-item" type="button" data-menu-action="copy" ${hasSelection ? '' : 'disabled'}>复制<span class="shortcut">Ctrl+Shift+C</span></button>
    <button class="menu-item" type="button" data-menu-action="paste">粘贴<span class="shortcut">Ctrl+V</span></button>
    <button class="menu-item" type="button" data-menu-action="select-all">全选<span class="shortcut">Ctrl+Shift+A</span></button>
    ${scrolledUp ? '<button class="menu-item" type="button" data-menu-action="scroll-bottom">滚动到底部</button>' : ''}
    <button class="menu-item" type="button" data-menu-action="clear-terminal">清空终端视图</button>
    <div class="menu-sep"></div>
    <button class="menu-item" type="button" data-menu-action="command-prev" ${commandMarkCount ? '' : 'disabled'}>上一条命令</button>
    <button class="menu-item" type="button" data-menu-action="command-next" ${commandMarkCount ? '' : 'disabled'}>下一条命令</button>
    <button class="menu-item" type="button" data-menu-action="command-history">命令记录…${commandMarkCount ? `<span class="shortcut">${commandMarkCount} 条</span>` : ''}</button>
    <div class="menu-sep"></div>
    <button class="menu-item" type="button" data-menu-action="rename">重命名窗格</button>
    <button class="menu-item" type="button" data-menu-action="toggle-input-lock">${isInputLocked ? '解锁窗格输入' : '锁定窗格输入'}</button>
    <button class="menu-item" type="button" data-menu-action="maximize">${isMax ? '还原窗格' : '最大化窗格'}</button>
    ${activePanes().length > 1 ? '<button class="menu-item" type="button" data-menu-action="equalize-layout">等分全部窗格</button>' : ''}
    <button class="menu-item" type="button" data-menu-action="override">指定智能体…</button>
    <button class="menu-item" type="button" data-menu-action="ports">查看监听端口…</button>
    ${isScriptPane ? '<button class="menu-item" type="button" data-menu-action="stop-script">停止脚本 (Ctrl+C)</button>' : ''}
    <button class="menu-item" type="button" data-menu-action="export-log">导出回滚日志…</button>
    <button class="menu-item" type="button" data-menu-action="export-log-html">导出回滚日志 (HTML)…</button>
    <button class="menu-item" type="button" data-menu-action="export-replay">导出会话回放 (HTML)…</button>
    <div class="menu-sep"></div>
    <button class="menu-item" type="button" data-menu-action="close">关闭窗格</button>`;
  showContextMenuAt(x, y);
}

function openFileTreeContextMenu(target, x, y) {
  if (!target?.path) return;
  closeAppMenu({ restoreFocus: false });
  state.contextMenuPaneId = null;
  state.contextMenuFileTarget = { ...target };
  const items = [];
  if (!target.isDir) {
    items.push('<button class="menu-item" type="button" data-file-menu-action="preview">预览文件</button>');
    items.push('<button class="menu-item" type="button" data-file-menu-action="open">打开编辑器</button>');
    items.push('<div class="menu-sep"></div>');
  }
  items.push('<button class="menu-item" type="button" data-file-menu-action="insert-abs">插入绝对路径到终端</button>');
  items.push('<button class="menu-item" type="button" data-file-menu-action="insert-rel">插入相对路径到终端</button>');
  items.push('<div class="menu-sep"></div>');
  items.push('<button class="menu-item" type="button" data-file-menu-action="copy-abs">复制绝对路径</button>');
  items.push('<button class="menu-item" type="button" data-file-menu-action="copy-rel">复制相对路径</button>');
  items.push('<div class="menu-sep"></div>');
  items.push(
    `<button class="menu-item" type="button" data-file-menu-action="reveal">${target.isDir ? '在资源管理器中打开' : '在资源管理器中显示'}</button>`,
  );
  if (!target.isDir) {
    items.push('<button class="menu-item" type="button" data-file-menu-action="open-dir">打开所在目录</button>');
  }
  els.contextMenu.innerHTML = items.join('');
  showContextMenuAt(x, y);
}

function closeContextMenu({ restoreFocus = true } = {}) {
  if (!els.contextMenu) return;
  const wasOpen = !els.contextMenu.hidden;
  const focusInside = wasOpen && els.contextMenu.contains(document.activeElement);
  const returnTo = contextMenuReturnFocus;
  contextMenuReturnFocus = null;
  if (wasOpen) els.contextMenu.hidden = true;
  state.contextMenuPaneId = null;
  state.contextMenuFileTarget = null;
  if (restoreFocus && focusInside && returnTo?.isConnected && typeof returnTo.focus === 'function') {
    try {
      returnTo.focus({ preventScroll: true });
    } catch {
      // ignore focus restoration failures
    }
  }
}

function closeAppMenu({ restoreFocus = true } = {}) {
  if (!els.appMenu) return;
  const wasOpen = !els.appMenu.hidden;
  const focusInside = wasOpen && els.appMenu.contains(document.activeElement);
  const returnTo = appMenuReturnFocus;
  appMenuReturnFocus = null;
  els.appMenu.hidden = true;
  delete els.appMenu.dataset.menu;
  els.paneMenuBtn?.setAttribute('aria-expanded', 'false');
  els.appMenuBtn?.setAttribute('aria-expanded', 'false');
  if (restoreFocus && focusInside && returnTo?.isConnected && typeof returnTo.focus === 'function') {
    try {
      returnTo.focus({ preventScroll: true });
    } catch {
      // ignore focus restoration failures
    }
  }
}

function showAppMenuAt(anchor, kind) {
  if (!els.appMenu || !anchor) return;
  closeContextMenu({ restoreFocus: false });
  appMenuReturnFocus = anchor;
  els.appMenu.hidden = false;
  els.appMenu.dataset.menu = kind;
  prepareMenuAccessibility(els.appMenu);
  const rect = els.appMenu.getBoundingClientRect();
  const anchorRect = anchor.getBoundingClientRect();
  const left = Math.max(8, Math.min(anchorRect.right - rect.width, window.innerWidth - rect.width - 8));
  let top = anchorRect.bottom + 6;
  if (top + rect.height > window.innerHeight - 8) top = Math.max(8, anchorRect.top - rect.height - 6);
  els.appMenu.style.left = `${left}px`;
  els.appMenu.style.top = `${top}px`;
  anchor.setAttribute('aria-expanded', 'true');
  focusFirstMenuItem(els.appMenu);
}

function openPaneMenu(anchor) {
  const paneId = state.focusedPaneId && state.panes.has(state.focusedPaneId) ? state.focusedPaneId : null;
  const broadcasting = Boolean(state.broadcast && state.broadcastTargets.length);
  els.appMenu.innerHTML = `
    <div class="menu-label">窗格管理</div>
    <button class="menu-item" type="button" data-app-action="new-shell">新建 Shell 分屏<span class="shortcut">${esc(shortcutDisplayLabel('newShell'))}</span></button>
    <button class="menu-item" type="button" data-app-action="next-pane" ${activePanes().length > 1 ? '' : 'disabled'}>聚焦下一个窗格<span class="shortcut">${esc(shortcutDisplayLabel('nextPane'))}</span></button>
    <button class="menu-item" type="button" data-app-action="maximize-pane" ${paneId ? '' : 'disabled'}>${state.maximizedPaneId ? '还原当前窗格' : '最大化当前窗格'}</button>
    <button class="menu-item" type="button" data-app-action="equalize-layout" ${activePanes().length > 1 ? '' : 'disabled'}>等分全部窗格</button>
    <button class="menu-item" type="button" data-app-action="templates">布局模板…</button>
    <div class="menu-sep"></div>
    <button class="menu-item" type="button" data-app-action="broadcast">${broadcasting ? '调整广播范围…' : '广播输入…'}<span class="shortcut">${broadcasting ? `${state.broadcastTargets.length} 个接收中` : '未开启'}</span></button>
    ${broadcasting ? '<button class="menu-item" type="button" data-app-action="broadcast-off">关闭广播</button>' : ''}
    ${paneId ? '<div class="menu-sep"></div><button class="menu-item" type="button" data-app-action="close-pane">关闭当前窗格</button>' : ''}`;
  showAppMenuAt(anchor, 'pane');
}

function openWorkbenchHubModal() {
  openWorkbenchHub(currentWorkbench(), workbenchActions, { attentionCount: attention.count });
}

function openMoreMenu(anchor) {
  const { unread } = notificationStateSummary();
  const project = state.projectPath || state.defaultCwd || '';
  els.appMenu.innerHTML = `
    <div class="menu-label">工作台</div>
    <button class="menu-item" type="button" data-app-action="workbench-hub">Agent 工作台…<span class="menu-badge" ${attention.count ? '' : 'hidden'}>${attention.count ? `待处理 ${attention.count > 99 ? '99+' : attention.count}` : ''}</span></button>
    <div class="menu-sep"></div>
    <div class="menu-label">项目</div>
    <button class="menu-item" type="button" data-app-action="pick-project">切换工程…</button>
    <button class="menu-item" type="button" data-app-action="project-files">工程文件与搜索</button>
    <button class="menu-item" type="button" data-app-action="project-scripts" ${project ? '' : 'disabled'}>运行工程脚本…</button>
    <button class="menu-item" type="button" data-app-action="worktrees" ${project ? '' : 'disabled'}>Git Worktree 并行工作区…</button>
    <div class="menu-sep"></div>
    <div class="menu-label">GitHub</div>
    <button class="menu-item" type="button" data-app-action="github-project">工程信息（分支 / PR / Actions）</button>
    <button class="menu-item" type="button" data-app-action="github-notifications">GitHub 通知<span class="menu-badge" ${unread > 0 ? '' : 'hidden'}>${unread > 99 ? '99+' : unread || ''}</span></button>
    <div class="menu-sep"></div>
    <div class="menu-label">本机 Agent</div>
    <button class="menu-item" type="button" data-app-action="agent-manager">Agent 管理…</button>
    <button class="menu-item" type="button" data-app-action="agent-versions">版本与更新…<span class="menu-badge" ${agentUpdatesAvailableCount() > 0 ? '' : 'hidden'}>${agentUpdatesAvailableCount() > 0 ? `${agentUpdatesAvailableCount()} 可更新` : ''}</span></button>
    <div class="menu-sep"></div>
    <div class="menu-label">窗口与网关</div>
    <button class="menu-item" type="button" data-app-action="window">窗口与缩放 / Magpie…</button>`;
  showAppMenuAt(anchor, 'more');
}

function handleAppMenuAction(action) {
  const workbench = workbenchActions.find((command) => command.id === action);
  if (workbench) return workbench.run();
  const paneId = state.focusedPaneId && state.panes.has(state.focusedPaneId) ? state.focusedPaneId : null;
  switch (action) {
    case 'new-shell':
      spawnSplit('row');
      break;
    case 'next-pane':
      cyclePaneFocus(1);
      break;
    case 'maximize-pane':
      if (paneId) toggleMaximize(paneId);
      break;
    case 'equalize-layout':
      resetSplitLayout();
      break;
    case 'templates':
      openTemplatesModal();
      break;
    case 'broadcast':
      openBroadcastModal();
      break;
    case 'broadcast-off':
      toggleBroadcast(false);
      break;
    case 'close-pane':
      if (paneId) requestClosePane(paneId);
      break;
    case 'workbench-hub':
      openWorkbenchHubModal();
      break;
    case 'pick-project':
      openProjectPickerFromTopbar();
      break;
    case 'project-files':
      focusProjectSearch();
      break;
    case 'project-scripts': {
      const project = state.projectPath || state.defaultCwd || '';
      if (!project) {
        showToast({ tone: 'warning', title: '未选择工程', text: '请先选择工程。' });
        break;
      }
      openProjectScriptsModal(project);
      break;
    }
    case 'worktrees':
      openWorktreeModal();
      break;
    case 'github-project':
      openGithubProjectModal();
      break;
    case 'github-notifications':
      openNotificationsModal();
      break;
    case 'window':
      openWindowModal();
      break;
    case 'agent-manager':
      openAgentManagerModal();
      break;
    case 'agent-versions':
      openAgentVersionsModal();
      break;
    case 'settings':
      openSettingsModal();
      break;
    case 'onboarding':
      showOnboardingModal({ force: true });
      break;
    case 'help':
      openHelpModal();
      break;
    default:
      break;
  }
}

async function copyPathWithToast(value, label) {
  const ok = await writeClipboard(value);
  showToast({
    tone: ok === false ? 'warning' : 'success',
    title: ok === false ? `复制${label}失败` : `已复制${label}`,
    text: value,
    timeout: 2400,
  });
}

async function handleFileMenuAction(action, target) {
  if (!target?.path) return;
  const relPath = target.path;
  const absolute = projectAbsolutePath(relPath);
  if (action === 'preview') {
    openFilePreviewModal(relPath, target.line || 1);
    return;
  }
  if (action === 'open') {
    openProjectFile(relPath, target.line || 1);
    return;
  }
  if (action === 'insert-abs') {
    insertProjectFileIntoTerminal(relPath, target.line || null);
    return;
  }
  if (action === 'insert-rel') {
    insertProjectFileIntoTerminal(relPath, target.line || null, { relative: true });
    return;
  }
  if (action === 'copy-abs') {
    await copyPathWithToast(absolute, '绝对路径');
    return;
  }
  if (action === 'copy-rel') {
    await copyPathWithToast(relPath, '相对路径');
    return;
  }
  if (action === 'reveal' || action === 'open-dir') {
    try {
      await apiFetch('/api/files/reveal', {
        method: 'POST',
        body: { path: absolute, mode: action === 'reveal' ? 'reveal' : 'openDir' },
      });
      showToast({
        tone: 'success',
        title: action === 'reveal' ? '已在资源管理器中显示' : '已打开所在目录',
        text: relPath,
        timeout: 2400,
      });
    } catch (err) {
      showToast({ tone: 'error', title: '无法打开文件管理器', text: err?.message || '未知错误' });
    }
  }
}

function handleContextMenuAction(action) {
  const paneId = state.contextMenuPaneId;
  closeContextMenu();
  if (!paneId || !state.panes.has(paneId)) return;
  const view = state.terminal.get(paneId);
  switch (action) {
    case 'copy':
      copySelection(view, { clear: true });
      focusTerminal(paneId);
      break;
    case 'paste':
      pasteIntoPane(paneId);
      break;
    case 'select-all':
      view?.term?.selectAll();
      focusTerminal(paneId);
      break;
    case 'scroll-bottom':
      view?.term?.scrollToBottom();
      focusTerminal(paneId);
      break;
    case 'clear-terminal':
      try {
        view?.term?.clear();
        view?.searchAddon?.clearDecorations?.();
      } catch {
        // ignore terminal clear failures
      }
      if (view) view.recordDirty = true;
      focusTerminal(paneId);
      break;
    case 'command-prev':
      if (view) jumpToAdjacentCommandMark(view, -1);
      break;
    case 'command-next':
      if (view) jumpToAdjacentCommandMark(view, 1);
      break;
    case 'command-history':
      openCommandMarksModal(paneId);
      break;
    case 'rename':
      openRenameModal(paneId);
      break;
    case 'toggle-input-lock':
      togglePaneInputLock(paneId);
      break;
    case 'maximize':
      toggleMaximize(paneId);
      break;
    case 'equalize-layout':
      resetSplitLayout();
      break;
    case 'override':
      openOverrideModal(paneId);
      break;
    case 'ports':
      openPortsModal(paneId);
      break;
    case 'stop-script':
      stopScriptPane(paneId);
      break;
    case 'export-log':
      exportPaneScrollback(paneId);
      break;
    case 'export-log-html':
      exportPaneScrollbackHtml(paneId);
      break;
    case 'export-replay':
      exportPaneReplay(paneId);
      break;
    case 'close':
      requestClosePane(paneId);
      break;
    default:
      break;
  }
}

// ------------------------------------------------------------------ modal framework

function getModalFocusableElements(modal) {
  if (!modal) return [];
  const selector =
    'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';
  return Array.from(modal.querySelectorAll(selector)).filter((element) => {
    if (element.hidden || element.closest('[hidden]')) return false;
    const style = window.getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden';
  });
}

function openModal({ html, small = false, onMount, onClose, onBeforeClose }) {
  const activeBefore = document.activeElement;
  const carriedFocus = modalState?.previousFocus || null;
  const previousFocus =
    activeBefore && activeBefore !== document.body && !activeBefore.closest?.('.modal') ? activeBefore : carriedFocus;
  if (modalState?.modal && !closeModal({ restoreFocus: false, deferOsc52: true })) return;
  modalCommandMarksSync = null;
  els.modalRoot.innerHTML = `<div class="modal-backdrop" data-modal-backdrop><div class="modal ${small ? 'modal-sm' : ''}" role="dialog" aria-modal="true" tabindex="-1">${html}</div></div>`;
  const backdrop = els.modalRoot.firstElementChild;
  const modal = backdrop.querySelector('.modal');
  const titleEl = modal.querySelector('.modal-title');
  const titleText = titleEl?.textContent?.trim();
  if (titleEl && titleText) {
    if (!titleEl.id) titleEl.id = `modal-title-${++modalIdCounter}`;
    modal.setAttribute('aria-labelledby', titleEl.id);
  } else if (titleText) {
    modal.setAttribute('aria-label', titleText);
  }
  const subtitleEl = modal.querySelector('.modal-sub');
  if (subtitleEl?.textContent?.trim()) {
    if (!subtitleEl.id) subtitleEl.id = `modal-desc-${++modalIdCounter}`;
    modal.setAttribute('aria-describedby', subtitleEl.id);
  }
  modalState = { modal, onClose, onBeforeClose, previousFocus };
  // Bind close to this modal instance so a late async callback from a closed
  // modal cannot close a different modal that opened afterwards.
  const closeSelf = (options) => (modalState?.modal === modal ? closeModal(options) : false);
  onMount?.(modal, closeSelf);
  modal.querySelector('.modal-body')?.scrollTo(0, 0);
  const target =
    modal.querySelector('[autofocus]') ||
    modal.querySelector('.tool-card.is-selected') ||
    modal.querySelector('.choose-item.is-selected') ||
    modal.querySelector('input, button.btn-primary, button') ||
    modal;
  if (target) {
    setTimeout(() => {
      try {
        target.focus({ preventScroll: true });
        target.select?.({ preventScroll: true });
      } catch {
        // ignore
      }
    }, 0);
  }
}

function closeModal({ restoreFocus = true, silent = false, force = false, deferOsc52 = false } = {}) {
  if (!modalState) return false;
  const current = modalState;
  if (!force && !silent && typeof current.onBeforeClose === 'function') {
    try {
      if (current.onBeforeClose() === false) return false;
    } catch {
      // A failing guard must not trap the modal.
    }
  }
  modalState = null;
  els.modalRoot.innerHTML = '';
  if (!silent) current.onClose?.();
  if (restoreFocus) {
    const restoreTarget = current.previousFocus;
    const canRestore =
      restoreTarget &&
      restoreTarget.isConnected &&
      restoreTarget !== document.body &&
      typeof restoreTarget.focus === 'function' &&
      restoreTarget.getClientRects().length > 0;
    if (canRestore) {
      try {
        restoreTarget.focus({ preventScroll: true });
      } catch {
        // ignore focus restoration failures
      }
    } else if (state.focusedPaneId) {
      focusTerminal(state.focusedPaneId);
    }
  }
  if (!deferOsc52) processOsc52Queue();
  return true;
}

function normalizeOsc52Mode(value) {
  return value === 'allow' || value === 'deny' ? value : 'ask';
}

function setOsc52Mode(mode) {
  const next = normalizeOsc52Mode(mode);
  state.osc52Mode = next;
  try {
    localStorage.setItem(OSC52_KEY, next);
  } catch {
    // storage may be unavailable
  }
  const select = document.getElementById('osc52-mode');
  if (select && select.value !== next) select.value = next;
  processOsc52Queue();
}

function queueOsc52Write(message) {
  if (!message || typeof message.text !== 'string') return;
  if (message.selection && message.selection !== 'c') return;
  if (osc52Queue.length >= OSC52_QUEUE_LIMIT) {
    showToast({ tone: 'warning', title: 'OSC 52 请求过多', text: '已忽略后续剪贴板请求。' });
    return;
  }
  osc52Queue.push({
    kind: 'write',
    paneId: typeof message.paneId === 'string' ? message.paneId : null,
    text: message.text,
  });
  processOsc52Queue();
}

function queueOsc52Read(message) {
  if (!message || typeof message.paneId !== 'string') return;
  if (message.selection && message.selection !== 'c') return;
  if (osc52Queue.length >= OSC52_QUEUE_LIMIT) {
    showToast({ tone: 'warning', title: 'OSC 52 请求过多', text: '已忽略后续剪贴板请求。' });
    return;
  }
  osc52Queue.push({ kind: 'read', paneId: message.paneId, selection: message.selection || 'c' });
  processOsc52Queue();
}

function sendClipboardReply(paneId, text, selection = 'c') {
  if (!paneId || !socket) return;
  socket.send({ type: 'clipboard-reply', paneId, selection, text: String(text ?? '') });
}

async function applyOsc52Read(request) {
  if (!request?.paneId) return;
  const text = await readClipboard();
  sendClipboardReply(request.paneId, text, request.selection || 'c');
  showToast({
    tone: 'info',
    title: '已响应终端读取剪贴板',
    text: `已向窗格 ${request.paneId} 发送 ${Array.from(text || '').length} 个字符`,
    timeout: 3200,
  });
}

function applyOsc52Request(request) {
  if (!request) return Promise.resolve();
  return request.kind === 'read' ? applyOsc52Read(request) : applyOsc52Write(request);
}

function denyOsc52Read(request) {
  if (request?.kind === 'read' && request.paneId) {
    sendClipboardReply(request.paneId, '', request.selection || 'c');
  }
}

async function applyOsc52Write(request) {
  if (!request) return;
  const ok = await writeClipboard(request.text);
  if (!ok) {
    showToast({ tone: 'error', title: '剪贴板写入失败', text: '终端程序的 OSC 52 请求未能写入系统剪贴板。' });
    return;
  }
  const chars = Array.from(request.text).length;
  const compact = request.text.replace(/\s+/g, ' ').trim();
  const preview = compact
    ? `${Array.from(compact).slice(0, 60).join('')}${Array.from(compact).length > 60 ? '…' : ''}`
    : '（空内容，已清空剪贴板）';
  showToast({ tone: 'success', title: '终端已写入剪贴板', text: `${chars} 个字符 · ${preview}`, timeout: 3800 });
}

function processOsc52Queue() {
  if (osc52Prompt || osc52Busy || modalState) return;
  while (osc52Queue.length) {
    const request = osc52Queue.shift();
    if (state.osc52Mode === 'deny') {
      denyOsc52Read(request);
      continue;
    }
    if (state.osc52Mode === 'allow') {
      osc52Busy = true;
      Promise.resolve()
        .then(() => applyOsc52Request(request))
        .catch(() => {})
        .finally(() => {
          osc52Busy = false;
          processOsc52Queue();
        });
      return;
    }
    osc52Prompt = request;
    showOsc52Prompt(request);
    return;
  }
}

function showOsc52Prompt(request) {
  const isRead = request.kind === 'read';
  const paneLabel = request.paneId ? `窗格 ${request.paneId}` : '终端';
  let bodyHtml = '';
  if (isRead) {
    bodyHtml = `
      <div class="manual-note">某个终端程序请求读取系统剪贴板内容（OSC 52 查询）。允许后，剪贴板文本会以 base64 发送给该终端程序；读取内容不会在界面显示。</div>`;
  } else {
    const chars = Array.from(request.text).length;
    const previewText = request.text
      ? Array.from(request.text).length > 1200
        ? `${Array.from(request.text).slice(0, 1200).join('')}…`
        : request.text
      : '（空内容：清空剪贴板）';
    bodyHtml = `
      <div class="manual-note">某个终端程序请求把以下内容写入系统剪贴板（${chars} 个字符）。写入后会覆盖当前剪贴板内容。</div>
      <div class="form-label"><span>内容预览</span></div>
      <pre class="cmd-block osc52-preview">${esc(previewText)}</pre>`;
  }
  const html = `
    ${modalHeader(isRead ? '终端请求读取剪贴板' : '终端请求写入剪贴板', `OSC 52 · ${paneLabel}`)}
    <div class="modal-body">
      ${bodyHtml}
    </div>
    <div class="modal-foot">
      <button class="btn btn-ghost" type="button" data-osc52="deny">拒绝</button>
      <button class="btn btn-ghost" type="button" data-osc52="always-allow">始终允许</button>
      <button class="btn btn-primary" type="button" data-osc52="allow">允许本次</button>
    </div>`;
  openModal({
    html,
    small: true,
    onMount(modal) {
      modal.querySelectorAll('[data-osc52]').forEach((button) => {
        button.addEventListener('click', async () => {
          const action = button.dataset.osc52;
          const pendingRequest = osc52Prompt;
          osc52Prompt = null;
          osc52Busy = true;
          closeModal({ restoreFocus: false, silent: true });
          try {
            if (action === 'always-allow') setOsc52Mode('allow');
            if (action === 'deny') denyOsc52Read(pendingRequest);
            else if (pendingRequest) await applyOsc52Request(pendingRequest);
          } finally {
            osc52Busy = false;
            processOsc52Queue();
          }
        });
      });
    },
    onClose: () => {
      // Closing with ✕, Esc or the backdrop is a one-time deny.
      const pendingRequest = osc52Prompt;
      osc52Prompt = null;
      denyOsc52Read(pendingRequest);
    },
  });
}

function modalHeader(title, subtitle) {
  return `
    <div class="modal-head">
      <div class="modal-head-main">
        <h2 class="modal-title">${esc(title)}</h2>
        ${subtitle ? `<p class="modal-sub">${esc(subtitle)}</p>` : ''}
      </div>
      <button class="icon-btn modal-close" type="button" data-modal-close aria-label="关闭">✕</button>
    </div>`;
}

function hasSeenOnboarding() {
  try {
    return localStorage.getItem(ONBOARDING_KEY) === '1';
  } catch {
    return false;
  }
}

function markOnboardingSeen() {
  try {
    localStorage.setItem(ONBOARDING_KEY, '1');
  } catch {
    // storage may be unavailable
  }
}

function maybeShowOnboarding() {
  if (!state.ready || modalState || hasSeenOnboarding()) return;
  showOnboardingModal();
}

function showOnboardingModal({ force = false } = {}) {
  if (!force && hasSeenOnboarding()) return;
  const html = `
    ${modalHeader('快速上手', '选择工程，启动 Agent，按需分屏。')}
    <div class="modal-body onboarding-body">
      <div class="onboarding-steps">
        <button class="onboarding-step" type="button" data-onboarding-action="pick-project">
          <span class="onboarding-step-num">1</span>
          <span class="onboarding-step-main"><strong>选择工程</strong><span>点击顶栏工程名切换目录，或从 GitHub 克隆仓库。</span></span>
          <span class="onboarding-step-go">选择…</span>
        </button>
        <button class="onboarding-step" type="button" data-onboarding-action="launch">
          <span class="onboarding-step-num">2</span>
          <span class="onboarding-step-main"><strong>启动 Agent</strong><span>点击顶栏「启动 Agent」，选择工具后在当前工程打开窗格。</span></span>
          <span class="onboarding-step-go">启动…</span>
        </button>
        <div class="onboarding-step is-static">
          <span class="onboarding-step-num">3</span>
          <span class="onboarding-step-main"><strong>管理窗格</strong><span>拖动窗格把手调整位置，拖动分隔条调整大小，双击分隔条等分；「窗格」菜单提供布局模板与广播。</span></span>
        </div>
      </div>
      <div class="onboarding-tip">按 ${shortcutKbd('commandPalette')} 打开命令面板。</div>
    </div>
    <div class="modal-foot">
      <span class="window-hint">可在「更多 → 新手引导」再次打开</span>
      <span class="foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-modal-close>先看看界面</button>
      <button class="btn btn-primary" type="button" data-modal-close>开始使用</button>
    </div>`;
  openModal({
    html,
    onClose: () => markOnboardingSeen(),
    onMount(modal, close) {
      const start = (action) => {
        markOnboardingSeen();
        close({ restoreFocus: false, silent: true });
        if (action === 'pick-project') openProjectPickerFromTopbar();
        else if (action === 'launch') openLaunchModal();
      };
      modal.querySelector('[data-onboarding-action="pick-project"]')?.addEventListener('click', () => start('pick-project'));
      modal.querySelector('[data-onboarding-action="launch"]')?.addEventListener('click', () => start('launch'));
    },
  });
}

function openHelpModal() {
  const html = `
    ${modalHeader('帮助与上手', '选择工程、启动 Agent 与管理窗格；详细说明与快捷键如下。')}
    <div class="modal-body">
      <div class="help-section help-quickstart">
        <h3>快速上手</h3>
        <div class="help-quick-steps">
          <button class="help-quick-step" type="button" data-help-action="pick-project">
            <span>1</span><strong>选择工程</strong><em>点击顶栏工程名切换目录，或从 GitHub 克隆仓库</em>
          </button>
          <button class="help-quick-step" type="button" data-help-action="launch">
            <span>2</span><strong>启动 Agent</strong><em>顶栏「启动 Agent」支持搜索、收藏与最近使用</em>
          </button>
          <div class="help-quick-step is-static">
            <span>3</span><strong>管理窗格</strong><em>顶栏「窗格」菜单 / 标题栏按钮 / 拖动分隔条；${esc(shortcutDisplayLabel('commandPalette'))} 打开命令面板</em>
          </div>
        </div>
        <div class="help-links">
          <button class="btn btn-primary btn-mini" type="button" id="help-open-onboarding">查看新手引导</button>
          <button class="btn btn-mini" type="button" data-help-action="pick-project">选择工程…</button>
          <button class="btn btn-mini" type="button" data-help-action="launch">启动 Agent…</button>
        </div>
      </div>
      <details class="help-advanced">
        <summary>快捷键与详细功能参考</summary>
      <div class="help-section">
        <h3>终端操作（与非嵌入式终端一致）</h3>
        <table class="shortcut-table">
          <tbody>
            <tr><td><kbd>Ctrl</kbd>+<kbd>C</kbd></td><td>有选区时复制；无选区时照常发送 SIGINT（中断进程）</td></tr>
            <tr><td><kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>C</kbd> / <kbd>Ctrl</kbd>+<kbd>Insert</kbd></td><td>复制选中文本到系统剪贴板</td></tr>
            <tr><td><kbd>Ctrl</kbd>+<kbd>V</kbd> / <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>V</kbd> / <kbd>Shift</kbd>+<kbd>Insert</kbd></td><td>粘贴（支持 bracketed paste、多行与中文）</td></tr>
            <tr><td>鼠标右键</td><td>复制、粘贴、全选、滚动到底部（向上滚动时）、清空终端视图、上一条/下一条命令、命令记录、重命名、最大化、指定智能体、导出回滚日志、关闭窗格</td></tr>
            <tr><td>鼠标中键</td><td>粘贴剪贴板内容</td></tr>
            <tr><td><kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>A</kbd></td><td>全选当前终端缓冲区</td></tr>
            <tr><td>${shortcutKbd('paneSearch')}</td><td>在当前窗格搜索回滚缓冲区（Enter 下一个、Shift+Enter 上一个、Esc 关闭；搜索历史自动补全；高亮上限 5000 条并提示；Aa / W / .* 或 Alt+C / Alt+W / Alt+R 切换选项，可导出当前筛选结果；命令面板「在所有窗格中搜索」支持跨窗格搜索）</td></tr>
            <tr><td>${shortcutKbd('commandPalette')}</td><td>打开命令面板：快速切换工程、启动窗格、打开模板 / GitHub / Magpie / 设置，或切换侧栏 / 广播 / 最大化 / 搜索（可在设置中心「快捷键」中自定义）</td></tr>
            <tr><td>${shortcutKbd('newShell')} / ${shortcutKbd('prevPane')} / ${shortcutKbd('nextPane')}</td><td>直接新建 Shell 窗格 / 在窗格间循环聚焦（均可在设置中心自定义）</td></tr>
            <tr><td>${shortcutKbd('nextAttention')}</td><td>跨工程聚焦下一个待处理窗格。点击侧栏状态汇总，或从「更多 → Agent 工作台」进入待处理中心。</td></tr>
            <tr><td>${shortcutKbd('toggleBroadcast')} / ${shortcutKbd('maximizePane')} / ${shortcutKbd('restartPane')} / ${shortcutKbd('closePane')}</td><td>广播输入 / 最大化 / 重启当前窗格 / 关闭当前窗格（可在设置中心自定义）</td></tr>
            <tr><td>${shortcutKbd('prevCommand')} / ${shortcutKbd('nextCommand')}</td><td>按 OSC 133 命令标记跳到上一条 / 下一条命令（可在设置中心「快捷键」中自定义）</td></tr>
            <tr><td>其余按键</td><td>原样送入 PTY：<kbd>Ctrl</kbd>+<kbd>D</kbd>、<kbd>Ctrl</kbd>+<kbd>Z</kbd>、<kbd>Tab</kbd>、方向键、<kbd>Shift</kbd>+<kbd>Enter</kbd>、<kbd>Esc</kbd>、IME 组合输入等均不被应用劫持</td></tr>
          </tbody>
        </table>
      </div>
      <div class="help-section">
        <h3>工程与分屏</h3>
        <ul>
          <li><strong>系统通知</strong>：等待输入 / 任务完成 / Shell 命令完成或失败时发送系统通知；失败命令不受耗时阈值限制，成功命令达到设置的长命令阈值（默认 10 秒）才通知；点击通知会显示窗口并聚焦对应窗格；可在设置中心关闭通知、仅在窗口不在前台时通知、关闭系统提示音或调整阈值（浏览器模式需授予通知权限）。</li>
          <li>点击顶栏的工程名（如 <code>cmd</code>）可切换工程：支持输入路径、浏览本机目录、最近工程、自动扫描主目录中的 Git 工程；桌面版还提供系统文件夹选择器。</li>
          <li>工程选择窗口的「GitHub 仓库」页：输入 <code>https://github.com/owner/repo</code>、<code>git@github.com:owner/repo.git</code> 或 <code>owner/repo</code>，克隆到指定目录（默认 <code>~/projects</code>）并切换为当前工程；已登录 GitHub CLI（<code>gh</code>）时可直接从「我的 GitHub 仓库」选择并克隆私有仓库，未登录时走 <code>git clone</code> 克隆公开仓库；搜索支持最佳匹配 / 星标最多 / 最近更新排序，并提供 AI 工作流 / Coding Agent / Claude Code / MCP 服务 / Starter 模板的高星推荐，一键填入仓库地址后克隆。</li>
          <li><strong>「更多」菜单 → GitHub → 工程信息</strong>：查看当前工程的 GitHub 概览——仓库信息、当前分支与领先/落后、未提交变更、最近提交（点击查看提交详情与 Diff，「全部历史」可查看文件级历史）、打开的 Pull Request、打开的 Issue 与最近 Actions 运行记录；Actions 详情支持重新运行全部或失败任务；PR 详情支持切换草稿状态、添加/移除标签与请求审查人。聚焦到其他工程目录的窗格时，顶部工程上下文会自动跟随。</li>
          <li><strong>工作区变更与 Diff</strong>：概览弹窗顶部列出当前工程未提交变更（修改 / 新增 / 删除 / 未跟踪 / 重命名 / 冲突）；点击文件行查看 unified diff（新增/删除行着色），可按 Hunk 暂存/取消暂存（未跟踪文件需整文件暂存），同时存在暂存与未暂存变更时可切换查看；支持全部暂存、填写提交信息提交、Amend 上次提交、Stash 全部变更并在列表查看 Diff / 弹出 / 应用 / 删除、推送当前分支（没有上游时自动执行 <code>git push -u origin &lt;branch&gt;</code>），Diff 面板可查看该文件的提交历史。</li>
          <li><strong>文件拖放 / 截图粘贴 / 文件链接</strong>：把文件拖进窗格会插入按当前 Shell 转义的本地路径（桌面版；浏览器模式无法读取本地路径）；剪贴板里的截图在 Ctrl+V / 粘贴时保存为临时 PNG 并插入路径；终端里的 <code>file:line:col</code> 可点击（支持带空格的引号路径、<code>file://</code> URI 与软换行长路径），优先用 VS Code/Cursor 定位行打开（<code>AGENTSPLIT_EDITOR</code> 可覆盖），否则用系统默认程序打开；支持 OSC 8 超链接且仅允许 <code>http(s)</code> / <code>file://</code> 协议。</li>
          <li><strong>布局模板</strong>：顶栏「窗格」菜单或命令面板 → 布局模板，把当前分屏布局、各窗格智能体、目录与 Shell 启动命令保存为模板（存储在 <code>&lt;AGENTSPLIT_HOME&gt;/templates.json</code>）；应用时可选「替换」（确认后关闭当前窗格重建，失败时尽量恢复原布局）或「追加」（保留现有窗格，按叶数比例合并到当前布局）。</li>
          <li><strong>Agent 管理</strong>：「更多」菜单 → 本机 Agent → Agent 管理（或命令面板搜索「Agent 管理」）可安装 / 升级 / 卸载本机 Agent（npm 或工具自带更新命令），并按 Agent 管理 Skills、MCP 服务器（stdio / HTTP，环境变量与请求头只显示键名）和 Plugins；卸载前会二次确认，命令输出截断显示。</li>
          <li><strong>窗口与缩放 / 内置 Magpie 网关</strong>：「更多」菜单 → 窗口与缩放 / Magpie 打开窗口面板——界面/终端原生缩放（50%–200%）、全屏、始终置顶、移动到下一显示器、回到主屏居中、可选全局快捷键（Ctrl+Alt+↑/↓ 缩放、Ctrl+Alt+0 重置、Ctrl+Alt+F 全屏、Ctrl+Alt+T 置顶）；窗口状态保存到 <code>&lt;AGENTSPLIT_HOME&gt;/window-state.json</code>。面板同时管理内置 yetone/magpie 网关：自动/手动启动与停止、查看网关地址与模型列表、打开 Magpie 管理界面；检测到已有外部 Magpie 网关时直接复用，不重复启动。</li>
          <li><strong>命令面板与系统托盘</strong>：顶栏命令图标或 ${shortcutKbd('commandPalette')} 打开命令面板（↑↓ 选择、Enter 执行、Esc 关闭），可快速切换最近工程、启动智能体、打开模板 / GitHub / Magpie 管理 / 设置等。桌面版关闭主窗口会隐藏到系统托盘（不结束守护与窗格）；托盘菜单可显示主窗口、新建窗格、打开命令面板、选择工程、快速切换最近工程、打开设置 / Magpie 管理，并支持「仅退出界面（保留后台终端）」或「彻底退出（关闭所有终端与守护）」。</li>
          <li><strong>自动更新</strong>：安装版启动约 6 秒后自动检查 GitHub Releases，发现新版本会发送系统通知并在设置中心「自动更新」区提示，可手动检查更新、下载并「重启并安装」（命令面板 / 托盘菜单「检查更新…」可直接打开设置并检查）；可用 <code>AGENTSPLIT_DISABLE_UPDATE_CHECK=1</code> 关闭启动检查，或用 <code>AGENTSPLIT_UPDATE_FEED_URL</code> 指定自定义 generic 更新源。</li>
          <li>选中的工程会设为「当前工程」并带入启动窗口，新建的智能体与终端默认在该工程目录中启动；启动成功后也会自动记住该工程。</li>
          <li><strong>工程文件与搜索</strong>：侧栏「工程文件」默认折叠，点击标题展开并按层加载目录；文件行点击在编辑器中打开，右侧 <kbd>＋</kbd> 把绝对路径插入当前终端；右键文件可先在应用内预览或直接编辑保存（带行号、冲突检测与重新加载/强制保存、可转入外部编辑器），或复制绝对/相对路径、插入相对/绝对路径、在资源管理器中显示或打开所在目录；上方搜索框可搜索文件名与内容（优先使用 ripgrep），支持区分大小写、正则（仅内容）、包含/排除路径与文件类型过滤（筛选条件随界面偏好保存），点击结果定位文件行号，<kbd>＋</kbd> 插入带行号路径。</li>
          <li><strong>工程脚本</strong>：命令面板「运行工程脚本…」读取当前工程的 <code>package.json</code> scripts、<code>deno.json(.jsonc)</code> tasks、<code>Makefile</code> 目标与 <code>justfile</code> recipes（合并展示，重复任务用 <code>make:</code> / <code>just:</code> / <code>deno:</code> 前缀 ID 区分）；<code>package.json</code> 自动识别 npm / pnpm / yarn / bun（<code>packageManager</code> 字段优先，其次 lockfile），选择任务后在新分屏 Shell 窗格中运行，并在重启/恢复窗格时保留该启动命令；脚本弹窗与命令面板保留最近运行记录，脚本窗格右键可发送 Ctrl+C 停止脚本并保留 Shell，或打开「查看监听端口」检测该窗格进程树监听的 TCP 端口并在浏览器打开。</li>
          <li><strong>GitHub 写操作</strong>：GitHub 概览内可直接新建 Issue；Issue 详情可发表评论、关闭 / 重新打开；PR 详情可切换草稿、管理标签（仓库标签自动补全）与请求审查人、按文件过滤 Diff、点击 Diff 行发表行内评论，并可选择 Merge / Squash / Rebase 合并（可选删除分支）或 Checkout 到本地；GitHub 通知支持单条标为已读、按类型/仓库/原因过滤及本地静音规则。</li>
          <li><strong>当前工程 Agent</strong>：选定工程后，侧栏每 10 秒自动扫描该工程内正在运行的 agent（窗口失焦后 30 秒）。本应用窗格显示为「窗格 pN」，点击即可聚焦；Windows Terminal / VS Code 等其他终端里的同工程 agent 以「外部 · PID」列出，点击可查看 PID / PPID、工作目录、终端类型、启动时间、识别依据、父进程链（含 PID）与命令行，并复制 PID、命令行或诊断信息。侧栏标题旁 ↻ 可立即刷新；「诊断」打开分析定位诊断（进程扫描健康度状态标记、快照进程数 / 耗时、缺 cwd 候选统计、近期排除 PID、带识别依据的当前会话列表）；也可从命令面板搜索「诊断」或「刷新当前工程 Agent 扫描」。扫描异常时侧栏会提示已回退到窗格 / 标题识别，点击警告可直接打开诊断。仅展示位置，不嵌入、不接管外部进程。</li>
          <li>每个窗格标题栏提供：拖动把手（拖到另一窗格中央交换位置，拖到边缘则移动到对应方向重新分屏）、向右分屏、向下分屏、最大化/还原、关闭；拖动分隔条可调整比例（双击等分，聚焦分隔条后可用方向键微调），顶栏「窗格」菜单提供等分全部窗格；启动器会记住上次选择的向右 / 向下分屏方向。新增窗格时会按窗格数自动扩展路径上的分割比例，避免出现 50/25/25 等失衡（已手动调好的比例在空间足够时保留）；窗格空间不足时自动切换为更均衡的布局，窄窗口会自动收起侧栏以免遮挡窗格。</li>
          <li><strong>Shell 类型</strong>：启动器选择 Shell 时可在系统默认、PowerShell 7、Windows PowerShell、cmd、Git Bash、WSL（按本机可用性列出）之间切换；每个 Shell 窗格的类型会随窗格状态和布局模板保存与恢复，快捷键新建 Shell 使用上次选择。</li>
          <li><strong>终端导出</strong>：窗格右键菜单或命令面板可把完整回滚缓冲区导出为 <code>.log</code>、带 ANSI 颜色的独立 HTML，或把当前会话录制帧导出为可播放/拖动进度的 HTML 回放；窗格搜索栏的 <kbd>⤓</kbd> 按钮可导出当前搜索词的全部匹配行。</li>
          <li>双击窗格标题可重命名；点击智能体徽标可手动指定 agent 或恢复自动识别。</li>
          <li><strong>无障碍与终端响铃</strong>：弹窗支持 <code>Esc</code> 关闭、<code>Tab</code> / <code>Shift+Tab</code> 焦点循环并在关闭后回到打开它的控件；菜单支持方向键 / Home / End 导航与 Esc 返回；侧栏宽度可用方向键调整（Hold Shift 大步进，Enter 重置），命令面板与快速打开提供组合框 / 列表语义；界面尊重系统「减少动态效果」并适配 Windows 高对比度（forced-colors）；设置中心「终端」可开启「屏幕阅读器模式」，启用 xterm 无障碍文本层供辅助技术读取终端内容；终端 BEL 默认闪烁窗格，可选择在窗口失焦时发送响铃通知（3 秒内最多一次）；WebGL 上下文丢失时立即回退 DOM 渲染器，随后自动尝试重建。</li>
          <li><strong>重启后输出恢复</strong>：设置中心「终端」可开启后，在关闭或更新守护前把各窗格最近最多 1000 行主屏幕输出保存到 <code>&lt;AGENTSPLIT_HOME&gt;/pane-history/</code>（默认关闭，凭据/密钥可能出现在终端输出中）；服务恢复重建窗格时按窗格 ID 与工作目录校验并写入回放与终端镜像，显示「上次会话输出已恢复」分隔标记；彻底退出或关闭开关会清除历史文件。</li>
          <li><strong>文件编辑器撤销/重做</strong>：文件预览的编辑模式支持撤销 / 重做按钮与 <kbd>Ctrl</kbd>+<kbd>Z</kbd> / <kbd>Ctrl</kbd>+<kbd>Y</kbd> / <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Z</kbd>（连续输入会合并为一步），有未保存修改时按 Esc 或点取消会先要求确认放弃。</li>
          <li><strong>广播输入范围</strong>：顶栏「窗格」菜单 → 广播输入…，先勾选接收窗格再开启；只有从已选中的窗格输入时才会广播到选中的目标，从其他窗格输入仍只发送到当前窗格。开启后顶部横幅会列出接收范围的窗格名称，可随时「调整范围」或关闭；终端的自动应答（如光标位置回复）不会广播。</li>
          <li>最多同时打开 ${esc(String(state.maxPanes))} 个窗格。关闭窗格会结束其中的进程；agent 运行中关闭前会二次确认。</li>
        </ul>
      </div>
      <div class="help-section">
        <h3>自动识别与状态</h3>
        <ul>
          <li><strong>身份识别</strong>：优先读取窗格进程树（穿透 node / npx / bun / sh -c 等包装器）；进程扫描不可用时回退到 OSC 窗口标题与屏幕输出。</li>
          <li><strong>状态判定</strong>：使用 herdr 的 23 份 TOML 检测清单，读取实时屏幕、标题与 OSC 9;4 进度，区分「工作中 / 等待输入 / 空闲」；working/blocked → idle 需稳定 600ms，避免重绘闪烁。</li>
          <li><strong>不猜测</strong>：没有清单的 agent 显示「已识别」；空闲但未命中规则时标记为兜底，不误报等待输入。</li>
          <li><strong>扩展状态通道（Pi / Oh My Pi）</strong>：为窗格注入 herdr 兼容环境变量并启动本地状态通道；AgentSplit 启动时会在已有的 <code>~/.pi/agent/extensions</code> / <code>~/.omp/agent/extensions</code> 放置可删除的内置状态扩展（不改现有配置，<code>AGENTSPLIT_INSTALL_EXTENSIONS=0</code> 可关闭），因此从启动器或 Shell 窗格手动运行 Pi / OMP 都会自动加载：已安装 herdr 扩展时以桥接模式补全权限/UI 阻塞提示，未安装时以完整模式直接上报 工作中 / 等待输入 / 空闲、审批/提问/重试失败原因与会话 ID。OMP 在主目录启动时自动追加 <code>--allow-home</code>；重启窗格或重新启动应用后会恢复窗格并自动恢复 Pi / OMP / Claude Code / Codex 会话（Claude 使用 <code>--resume</code>，Codex 使用 <code>resume</code>）。启动器显示版本、配置、模型、扩展与状态通道就绪状态。</li>
          <li>自定义 agent：<code>~/.agentsplit/agents.json</code>；覆盖或新增 herdr 清单：<code>~/.agentsplit/manifests/&lt;id&gt;.toml</code>。修改后重启应用生效。</li>
        </ul>
      </div>
      <div class="help-section">
        <h3>终端协议</h3>
        <ul>
          <li>支持 OSC 52 读写系统剪贴板（默认每次询问）与 Sixel / iTerm2 内联图像；Kitty 常用静态子集经桥接转换为 IIP（Windows ConPTY 可能过滤 APC/DCS 与 OSC 52 查询）。</li>
          <li>支持 OSC 8 超链接：仅允许 <code>http(s)</code> 与 <code>file://</code>，<code>file://</code> 可带行号列号并复用本地文件打开逻辑，其它协议会提示不支持。</li>
          <li>支持 OSC 133 / 633 命令标记：Shell 集成发出 A/B/C/D 序列后，窗格标题显示最近命令成功/失败与耗时，终端右侧概览标尺显示命令成功 / 失败 / 运行中标记，右键 / 快捷键 / 命令面板可跳转命令并打开命令记录（支持复制命令、复制命令输出与重新执行，运行中实时显示耗时；断线重连使用服务端快照时保留命令摘要与起止行）；设置中心「通知」可在命令失败或超过长命令阈值时发送系统通知。集成脚本位于 <code>&lt;AGENTSPLIT_HOME&gt;/shell-integration/</code>（PowerShell、Bash/Zsh、Clink），不会修改用户 profile；设置中心「终端」可开启自动加载，对新开的 PowerShell（<code>-NoExit -Command</code>）、Bash（临时 <code>--rcfile</code>）、Zsh（临时 <code>ZDOTDIR</code>）、Fish（<code>-C</code>）与 Clink 生效。</li>
          <li><strong>当前目录跟踪（OSC 7）</strong>：Shell 集成在每个提示符报告当前工作目录（也兼容其他工具自带的 OSC 7）；在窗格内 <code>cd</code> 后窗格 <code>cwd</code> 自动更新，用于相对文件链接解析、新分屏工作目录与页面/工程工作区持久化，窗格所属工程保持不变。</li>
        </ul>
        <label class="form-label" for="osc52-mode"><span>OSC 52 剪贴板访问</span></label>
        <select id="osc52-mode" class="text-input">
          <option value="ask">每次询问（默认）</option>
          <option value="allow">始终允许</option>
          <option value="deny">始终拒绝</option>
        </select>
      </div>
      <div class="help-section">
        <h3>安全提示</h3>
        <p>服务只监听 127.0.0.1；桌面版使用随机访问令牌。任何能访问该服务的人都能操作你的终端，请勿把 Web 模式暴露到公网。</p>
      </div>
      <div class="help-section">
        <h3>参考项目</h3>
        <div class="help-links">
          <button class="chip-btn" type="button" data-external="https://github.com/herdrdev/herdr">herdr</button>
          <button class="chip-btn" type="button" data-external="https://github.com/JRH89/hive">hive</button>
          <button class="chip-btn" type="button" data-external="https://github.com/asheshgoplani/agent-deck">agent-deck</button>
          <button class="chip-btn" type="button" data-external="https://github.com/flashclub/agent-deck">flashclub/agent-deck</button>
          <button class="chip-btn" type="button" data-external="https://github.com/daveowenatl/amux">amux</button>
        </div>
      </div>
      </details>
    </div>
    <div class="modal-foot"><span class="foot-spacer"></span><button class="btn btn-primary" type="button" data-modal-close>知道了</button></div>`;
  openModal({
    html,
    onMount(modal, close) {
      const select = modal.querySelector('#osc52-mode');
      if (select) {
        select.value = state.osc52Mode;
        select.addEventListener('change', () => setOsc52Mode(select.value));
      }
      modal.querySelectorAll('[data-help-action]').forEach((button) => {
        button.addEventListener('click', () => {
          const action = button.dataset.helpAction;
          close({ restoreFocus: false, silent: true });
          if (action === 'pick-project') openProjectPickerFromTopbar();
          else if (action === 'launch') openLaunchModal();
        });
      });
      modal.querySelector('#help-open-onboarding')?.addEventListener('click', () => {
        close({ restoreFocus: false, silent: true });
        showOnboardingModal({ force: true });
      });
    },
  });
}

function openRenameModal(paneId) {
  const meta = state.panes.get(paneId);
  if (!meta) return;
  const html = `
    ${modalHeader('重命名窗格', `当前：${meta.title}`)}
    <form class="modal-form" id="rename-form" novalidate>
      <div class="modal-body">
        <label class="form-label" for="rename-input"><span>窗格标题</span><span class="hint">最多 80 个字符</span></label>
        <input class="text-input" id="rename-input" type="text" maxlength="80" value="${esc(meta.title)}" autocomplete="off" autofocus />
        <div class="form-error" id="rename-error" hidden></div>
      </div>
      <div class="modal-foot">
        <button class="btn btn-ghost" type="button" data-modal-close>取消</button>
        <button class="btn btn-primary" type="submit">保存</button>
      </div>
    </form>`;
  openModal({
    html,
    small: true,
    onMount(modal, close) {
      const form = modal.querySelector('#rename-form');
      const input = modal.querySelector('#rename-input');
      const error = modal.querySelector('#rename-error');
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const title = input.value.trim();
        if (!title) {
          error.textContent = '标题不能为空';
          error.hidden = false;
          input.focus();
          return;
        }
        const button = form.querySelector('button[type="submit"]');
        button.disabled = true;
        try {
          await saveRename(paneId, title);
          close({ restoreFocus: true });
        } catch (err) {
          error.textContent = err.message;
          error.hidden = false;
          button.disabled = false;
        }
      });
    },
  });
}

function openConfirmModal({ title, message, confirmLabel = '确认', onConfirm }) {
  const html = `
    ${modalHeader(title, '')}
    <div class="modal-body">
      <div class="manual-note">${esc(message)}</div>
    </div>
    <div class="modal-foot">
      <button class="btn btn-ghost" type="button" data-modal-close>取消</button>
      <button class="btn btn-danger" type="button" id="confirm-action">${esc(confirmLabel)}</button>
    </div>`;
  openModal({
    html,
    small: true,
    onMount(modal, close) {
      const btn = modal.querySelector('#confirm-action');
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await onConfirm?.();
        } finally {
          close({ restoreFocus: true, silent: true });
        }
      });
    },
  });
}

function openOverrideModal(paneId) {
  const meta = state.panes.get(paneId);
  if (!meta) return;
  let selected = meta.manualAgentId || null;
  const autoSub = meta.agent
    ? `当前：${meta.agent.name}（来源：${SOURCE_TEXT[meta.agent.source] || '自动'}）`
    : '当前未识别到 agent';
  const items = [
    `<button class="choose-item ${selected === null ? 'is-selected' : ''}" type="button" data-agent-id="">
      <span class="row-glyph" style="--agent-color:#38bdf8">自</span>
      <span class="choose-item-main"><span class="choose-item-name">自动识别</span><span class="choose-item-sub">${esc(autoSub)}</span></span>
      <span class="choose-check">✓</span>
    </button>`,
    ...state.adapters.map(
      (adapter) => `
      <button class="choose-item ${selected === adapter.id ? 'is-selected' : ''}" type="button" data-agent-id="${esc(adapter.id)}">
        <span class="row-glyph" style="--agent-color:${esc(adapter.color)}">${esc(adapter.glyph)}</span>
        <span class="choose-item-main"><span class="choose-item-name">${esc(adapter.name)} <span class="tool-card-cmd">${esc(adapter.command || '')}</span></span><span class="choose-item-sub">${esc(adapter.tagline || '')} · ${adapter.hasManifest ? '有状态规则' : '仅识别身份'}</span></span>
        <span class="choose-check">✓</span>
      </button>`,
    ),
  ].join('');
  const html = `
    ${modalHeader('指定窗格智能体', `窗格：${meta.title}。手动指定会覆盖自动识别；选回「自动识别」即可恢复。`)}
    <div class="modal-body">
      <div class="manual-note">自动识别按「进程树 → 窗口标题 → 屏幕输出」的顺序判断。若同一窗格内切换了 agent 或进程包装方式特殊，可在此手动指定。</div>
      <div class="choose-list">${items}</div>
    </div>`;
  openModal({
    html,
    onMount(modal) {
      modal.querySelector('.choose-list').addEventListener('click', (event) => {
        const item = event.target.closest('[data-agent-id]');
        if (!item) return;
        const agentId = item.dataset.agentId || null;
        modal.querySelectorAll('.choose-item').forEach((el) => el.classList.toggle('is-selected', el === item));
        chooseAgentOverride(paneId, agentId);
      });
    },
  });
}

const FOLDER_SMALL_ICON =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path></svg>';

const GITHUB_SMALL_ICON =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>';

const MAGPIE_AGENT_IDS = {
  claude: 'claude',
  codex: 'codex',
  gemini: 'gemini',
  opencode: 'opencode',
  pi: 'pi',
  omp: 'omp',
  qwen: 'qwen',
  kimi: 'kimi',
  cline: 'cline',
  droid: 'droid',
  qoder: 'qoder',
  grok: 'grok',
  goose: 'goose',
  crush: 'crush',
  devin: 'devin',
  hermes: 'hermes',
  cursor: 'cursor',
  copilot: 'copilot',
  embit: 'embit',
};

function formatRelativeTime(iso) {
  const time = Date.parse(String(iso || ''));
  if (!Number.isFinite(time)) return '';
  const diff = Date.now() - time;
  if (diff < 0) {
    const future = Math.abs(diff);
    if (future < 3600000) return `${Math.max(1, Math.floor(future / 60000))} 分钟后`;
    if (future < 86400000) return `${Math.floor(future / 3600000)} 小时后`;
    return `${Math.floor(future / 86400000)} 天后`;
  }
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
  if (diff < 86400000 * 30) return `${Math.floor(diff / 86400000)} 天前`;
  return new Date(time).toLocaleDateString();
}

function nonNegativeDisplayCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function renderGithubProjectData(data, { commits = [], commitsError = '', actionsStatus = 'all', prReviewFilter = 'all', issueFilter = 'all', dashboardState = 'open', dashboardLimit = GITHUB_DASHBOARD_LIMIT.initial, searchQuery = '', commitsHasMore = false } = {}) {
  if (!data?.isGit) {
    return `<div class="gh-empty-card"><div class="gh-empty-title">不是 Git 仓库</div><div class="gh-empty-text">${esc(data?.reason || '当前工程不是 Git 仓库，无法读取 GitHub 信息。')}</div></div>`;
  }
  const commitList = Array.isArray(commits) ? commits : [];
  const searchActive = Boolean(String(searchQuery || '').trim());
  const commitMoreHint = commitsHasMore ? '，可点击「加载更多」扩大范围' : '';
  const commitCountText = formatGithubDashboardCount(commitList.length, commitsHasMore);
  const commitRows = commitList.length
    ? commitRowsHtml(commitList)
    : `<div class="project-empty">${commitsError ? esc(commitsError) : searchActive ? `已加载的条目中没有匹配的提交${commitMoreHint}` : '暂无提交'}</div>`;
  const commitsSection = `
    <div class="gh-section" data-gh-dashboard-section="commits">
      <div class="gh-section-head">
        <span>最近提交</span>
        <span class="gh-section-actions"><button class="link-btn" type="button" data-git-history>全部历史</button><span class="gh-count">${commitCountText}</span></span>
      </div>
      ${commitsError && commitList.length ? `<div class="gh-notice is-error">${esc(commitsError)}</div>` : ''}
      <div class="gh-list">${commitRows}</div>
    </div>`;
  if (!data.github) {
    return `<div class="gh-empty-card"><div class="gh-empty-title">未关联 GitHub 仓库</div><div class="gh-empty-text">${esc(data.reason || '当前工程没有 GitHub 远程仓库。')}</div>${data.remoteUrl ? `<div class="gh-empty-remote" title="${esc(data.remoteUrl)}">${esc(data.remoteUrl)}</div>` : ''}</div>${commitsSection}`;
  }
  const repo = data.repo || {};
  const branch = data.branch;
  const commit = data.latestCommit;
  const dashboardStats = githubDashboardStats(data);
  const tracking = branch
    ? `${branch.ahead ? `领先 ${branch.ahead}` : ''}${branch.ahead && branch.behind ? ' · ' : ''}${branch.behind ? `落后 ${branch.behind}` : ''}`
    : '';
  const branchHtml = branch
    ? `<strong>${esc(branch.name || '（游离 HEAD）')}</strong>${tracking ? `<span class="gh-meta-sub">${esc(tracking)}</span>` : ''}<button class="link-btn" type="button" data-branch-manage>管理分支…</button>`
    : '<strong>未知</strong><button class="link-btn" type="button" data-branch-manage>管理分支…</button>';
  const statusHtml = branch
    ? `<strong class="${branch.dirty ? 'is-dirty' : ''}">${branch.dirty ? `${branch.changedFiles} 个未提交变更` : '干净'}</strong>`
    : '<strong>未知</strong>';
  const prs = Array.isArray(data.prs) ? data.prs : [];
  const issues = Array.isArray(data.issues) ? data.issues : [];
  const runs = Array.isArray(data.runs) ? data.runs : [];
  const normalizedActionsStatus = normalizeGithubActionsStatus(actionsStatus);
  const normalizedPrReviewFilter = normalizeGithubPrReviewFilter(prReviewFilter);
  const normalizedIssueFilter = normalizeGithubIssueFilter(issueFilter);
  const prHasMore = githubDashboardSectionHasMore(data, 'prs', dashboardLimit, prs.length);
  const issueHasMore = githubDashboardSectionHasMore(data, 'issues', dashboardLimit, issues.length);
  const runHasMore = githubDashboardSectionHasMore(data, 'runs', dashboardLimit, runs.length);
  const prCountText = formatGithubDashboardCount(prs.length, prHasMore);
  const issueCountText = formatGithubDashboardCount(issues.length, issueHasMore);
  const runCountText = formatGithubDashboardCount(runs.length, runHasMore);
  const emptyStatePrefix = dashboardState === 'closed' ? '已关闭的' : dashboardState === 'all' ? '' : '打开的';
  const stateMetaLabel = dashboardState === 'closed' ? '已关闭' : dashboardState === 'all' ? '全部' : '打开';
  const prMoreHint = prHasMore ? '，可点击「加载更多」扩大范围' : '';
  const issueMoreHint = issueHasMore ? '，可点击「加载更多」扩大范围' : '';
  const runMoreHint = runHasMore ? '，可点击「加载更多」扩大范围' : '';
  const prEmptyText = data.authenticated
    ? searchActive
      ? `已加载的条目中没有匹配的 Pull Request${prMoreHint}`
      : normalizedPrReviewFilter !== 'all'
        ? `已加载的条目中没有符合「${githubPrReviewFilterLabel(normalizedPrReviewFilter)}」筛选的 Pull Request${prMoreHint}`
        : `没有${emptyStatePrefix} Pull Request`
    : '登录 GitHub CLI（gh auth login）后可查看 PR';
  const issueEmptyText = data.authenticated
    ? searchActive
      ? `已加载的条目中没有匹配的 Issue${issueMoreHint}`
      : normalizedIssueFilter !== 'all'
        ? `已加载的条目中没有符合「${githubIssueFilterLabel(normalizedIssueFilter)}」筛选的 Issue${issueMoreHint}`
        : `没有${emptyStatePrefix} Issue`
    : '登录 GitHub CLI（gh auth login）后可查看 Issue';
  const runEmptyText = data.authenticated
    ? searchActive
      ? `已加载的条目中没有匹配的工作流运行记录${runMoreHint}`
      : '没有工作流运行记录'
    : '登录 GitHub CLI（gh auth login）后可查看 Actions 运行';
  const prHtml = prs.length
    ? prs
        .map((pr) => {
          const decision = String(pr.reviewDecision || '').trim().toLowerCase();
          const decisionLabel = githubPrReviewDecisionLabel(decision);
          const conflicting = String(pr.mergeable || '').trim().toLowerCase() === 'conflicting';
          const changedFiles = nonNegativeDisplayCount(pr.changedFiles);
          const additions = nonNegativeDisplayCount(pr.additions);
          const deletions = nonNegativeDisplayCount(pr.deletions);
          const diffText = changedFiles || additions || deletions ? ` · ${changedFiles} 文件 +${additions} -${deletions}` : '';
          const labelBadges = (pr.labels || [])
            .slice(0, 4)
            .map((label) => `<span class="gh-label">${esc(label)}</span>`)
            .join('');
          return `
        <button class="gh-row" type="button" data-pr-number="${esc(pr.number)}" data-pr-draft="${pr.draft ? '1' : '0'}" data-pr-review-decision="${esc(decision)}" data-pr-mergeable="${esc(String(pr.mergeable || '').toLowerCase())}" title="${esc(pr.url)}">
          <span class="gh-row-dot is-pr">PR</span>
          <span class="gh-row-main">
            <span class="gh-row-title">${esc(pr.title)}${pr.draft ? '<span class="gh-draft">草稿</span>' : ''}${decisionLabel ? `<span class="gh-label pr-review-badge is-${esc(decision)}">${esc(decisionLabel)}</span>` : ''}${conflicting ? '<span class="gh-label pr-review-badge is-conflicting">有冲突</span>' : ''}${labelBadges}</span>
            <span class="gh-row-sub">#${pr.number}${pr.author ? ` · ${esc(pr.author)}` : ''}${pr.headBranch ? ` · ${esc(pr.headBranch)}` : ''}${diffText}${pr.updatedAt ? ` · ${esc(formatRelativeTime(pr.updatedAt))}` : ''}</span>
          </span>
          <span class="gh-row-arrow">›</span>
        </button>`;
        })
        .join('')
    : `<div class="project-empty">${esc(prEmptyText)}</div>`;
  const issueHtml = issues.length
    ? issues
        .map((issue) => {
          const assignees = Array.isArray(issue.assignees) ? issue.assignees.slice(0, 2) : [];
          return `
        <button class="gh-row" type="button" data-issue-number="${esc(issue.number)}" data-open-url="${esc(issue.url)}" title="${esc(issue.url)}">
          <span class="gh-row-dot is-issue">!</span>
          <span class="gh-row-main">
            <span class="gh-row-title">${esc(issue.title)}${(issue.labels || []).map((label) => `<span class="gh-label">${esc(label)}</span>`).join('')}</span>
            <span class="gh-row-sub">#${issue.number}${issue.author ? ` · ${esc(issue.author)}` : ''}${assignees.length ? ` · @${esc(assignees.join(', @'))}` : ''}${issue.milestone ? ` · ${esc(issue.milestone)}` : ''}${issue.updatedAt ? ` · ${esc(formatRelativeTime(issue.updatedAt))}` : ''}</span>
          </span>
          <span class="gh-row-arrow">›</span>
        </button>`;
        })
        .join('')
    : `<div class="project-empty">${esc(issueEmptyText)}</div>`;
  const runHtml = runs.length
    ? runs
        .map(
          (run) => `
        <button class="gh-row" type="button" data-run-id="${esc(run.id || '')}" data-open-url="${esc(run.url)}" title="${esc(run.url)}">
          <span class="gh-row-dot is-${githubRunTone(run)}">${run.status && run.status !== 'completed' ? '…' : '●'}</span>
          <span class="gh-row-main">
            <span class="gh-row-title">${esc(run.title || run.workflow)}</span>
            <span class="gh-row-sub">${esc(run.workflow)}${run.branch ? ` · ${esc(run.branch)}` : ''} · ${esc(githubRunLabel(run))}${run.createdAt ? ` · ${esc(formatRelativeTime(run.createdAt))}` : ''}</span>
          </span>
          <span class="gh-row-arrow">›</span>
        </button>`,
        )
        .join('')
    : `<div class="project-empty">${esc(runEmptyText)}</div>`;
  return `
    <div class="gh-repo-card">
      <div class="gh-repo-head">
        <span class="gh-repo-icon">${GITHUB_SMALL_ICON}</span>
        <div class="gh-repo-title-wrap">
          <div class="gh-repo-name">${esc(repo.fullName)}${repo.private ? '<span class="lock-badge">私有</span>' : '<span class="public-badge">公开</span>'}${repo.archived ? '<span class="lock-badge">已归档</span>' : ''}</div>
          <div class="gh-repo-desc">${esc(repo.description || '（无仓库描述）')}</div>
        </div>
      </div>
      <div class="gh-meta-grid">
        <div class="gh-meta-item"><span>当前分支</span>${branchHtml}</div>
        <div class="gh-meta-item"><span>工作区</span>${statusHtml}</div>
        <div class="gh-meta-item"><span>最近提交</span>${commit ? `<strong>${esc(commit.shortHash)} ${esc(commit.subject)}</strong><span class="gh-meta-sub">${esc(commit.author)}${commit.date ? ` · ${esc(formatRelativeTime(commit.date))}` : ''}</span>` : '<strong>暂无提交</strong>'}</div>
        <div class="gh-meta-item"><span>默认分支 / 权限</span><strong>${esc(repo.defaultBranch || '—')}${repo.viewerPermission ? ` · ${esc(repo.viewerPermission)}` : ''}</strong></div>
      </div>
      <div class="gh-dashboard-stats" aria-label="GitHub 工程摘要">
        <button class="gh-stat-card" type="button" data-gh-stat-target="prs" title="查看 Pull Request 列表"><span class="gh-stat-label">Pull Request</span><strong>${prCountText}</strong><span class="gh-stat-meta">${stateMetaLabel}</span></button>
        <button class="gh-stat-card" type="button" data-gh-stat-target="issues" title="查看 Issue 列表"><span class="gh-stat-label">Issue</span><strong>${issueCountText}</strong><span class="gh-stat-meta">${stateMetaLabel}</span></button>
        <button class="gh-stat-card ${dashboardStats.failedRuns ? 'is-danger' : dashboardStats.runningRuns ? 'is-running' : ''}" type="button" data-gh-stat-target="actions" title="查看 Actions 运行"><span class="gh-stat-label">Actions</span><strong>${dashboardStats.failedRuns || dashboardStats.runningRuns || runCountText}</strong><span class="gh-stat-meta">${dashboardStats.failedRuns ? `失败 · ${dashboardStats.runningRuns} 运行中` : dashboardStats.runningRuns ? '运行中' : '最近运行'}</span></button>
        <button class="gh-stat-card ${dashboardStats.dirty ? 'is-warning' : 'is-clean'}" type="button" data-gh-stat-target="workspace" title="查看本地工作区变更"><span class="gh-stat-label">工作区</span><strong>${dashboardStats.dirty ? dashboardStats.changedFiles : '✓'}</strong><span class="gh-stat-meta">${dashboardStats.dirty ? '个文件待提交' : '干净'}</span></button>
      </div>
      ${data.authReason ? `<div class="gh-notice">${esc(data.authReason)}</div>` : ''}
      ${data.error ? `<div class="gh-notice is-error">${esc(data.error)}</div>` : ''}
    </div>
    ${commitsSection}
    <div class="gh-section" data-gh-dashboard-section="prs">
      <div class="gh-section-head">
        <span data-gh-list-state-label>打开的 Pull Request</span>
        <span class="gh-section-actions">
          <label class="gh-pr-review-wrap"><span class="sr-only">按审查状态筛选 Pull Request</span><select class="text-input gh-pr-review-select" id="gh-pr-review-filter" aria-label="Pull Request 审查状态">${GITHUB_PR_REVIEW_FILTERS.map((option) => `<option value="${esc(option.id)}"${normalizedPrReviewFilter === option.id ? ' selected' : ''}>${esc(option.label)}</option>`).join('')}</select></label>
          ${data.authenticated ? '<button class="link-btn" type="button" data-pr-create>新建 PR</button>' : ''}<span class="gh-count">${prCountText}</span>
        </span>
      </div>
      <div class="gh-list">${prHtml}</div>
      <div class="project-empty" data-gh-pr-empty hidden>没有符合审查筛选的 Pull Request</div>
    </div>
    <div class="gh-section" data-gh-dashboard-section="issues">
      <div class="gh-section-head">
        <span data-gh-list-state-label>打开的 Issue</span>
        <span class="gh-section-actions">
          <label class="gh-issue-filter-wrap"><span class="sr-only">按指派、里程碑或标签筛选 Issue</span><select class="text-input gh-issue-filter-select" id="gh-issue-filter" aria-label="Issue 快速筛选">${GITHUB_ISSUE_FILTERS.map((option) => `<option value="${esc(option.id)}"${normalizedIssueFilter === option.id ? ' selected' : ''}>${esc(option.label)}</option>`).join('')}</select></label>
          ${data.authenticated ? '<button class="link-btn" type="button" data-issue-create>新建 Issue</button>' : ''}<span class="gh-count">${issueCountText}</span>
        </span>
      </div>
      <div class="gh-list">${issueHtml}</div>
      <div class="project-empty" data-gh-issue-empty hidden>没有符合筛选条件的 Issue</div>
    </div>
    <div class="gh-section" data-gh-dashboard-section="actions">
      <div class="gh-section-head">
        <span>最近 Actions 运行</span>
        <span class="gh-section-actions">
          <label class="gh-actions-status-wrap"><span class="sr-only">Actions 运行状态筛选</span><select class="text-input gh-actions-status-select" id="gh-actions-status" aria-label="Actions 运行状态">${GITHUB_ACTIONS_STATUS_OPTIONS.map((option) => `<option value="${esc(option.id)}"${normalizedActionsStatus === option.id ? ' selected' : ''}>${esc(option.label)}</option>`).join('')}</select></label>
          <span class="gh-count">${runCountText}</span>
        </span>
      </div>
      <div class="gh-list">${runHtml}</div>
    </div>
    <div class="gh-dashboard-empty" data-gh-dashboard-empty hidden>没有符合搜索条件的结果</div>`;
}

const GIT_CHANGE_STATUS_TEXT = {
  modified: '修改',
  added: '新增',
  deleted: '删除',
  untracked: '未跟踪',
  renamed: '重命名',
  copied: '复制',
  conflicted: '冲突',
  typechange: '类型变更',
};

const GIT_CHANGE_LETTER = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  untracked: '?',
  renamed: 'R',
  copied: 'C',
  conflicted: '!',
  typechange: 'T',
};

function renderGitChangesSection(data, { commitDraft = '', branch = null, stashes = [] } = {}) {
  if (!data?.isGit) return '';
  const changes = Array.isArray(data.changes) ? data.changes : [];
  const stashList = Array.isArray(stashes) ? stashes : [];
  // The listed changes are capped at 500 entries; the server counts every
  // change so commit/stage-all affordances stay correct for large worktrees.
  const counts = data.counts && typeof data.counts === 'object' ? data.counts : null;
  const stagedCount = Number.isFinite(counts?.staged)
    ? counts.staged
    : changes.filter((change) => change.staged).length;
  const unstagedCount = Number.isFinite(counts?.unstaged) || Number.isFinite(counts?.untracked)
    ? (Number(counts?.unstaged) || 0) + (Number(counts?.untracked) || 0)
    : changes.filter((change) => change.unstaged || change.untracked).length;
  const branchText = branch?.name
    ? `当前分支 ${branch.name}${branch.ahead ? ` · 领先 ${branch.ahead}` : ''}${branch.behind ? ` · 落后 ${branch.behind}` : ''}`
    : branch
      ? '当前处于游离 HEAD'
      : '';
  const canPush = !branch || Boolean(branch.name);
  const stashRows = stashList
    .map(
      (stash) => `
      <div class="git-stash-row">
        <span class="git-stash-main">
          <span class="git-stash-ref">${esc(stash.ref || `stash@{${stash.index}}`)}</span>
          <span class="git-stash-msg" title="${esc(stash.message || '')}">${esc(stash.message || '（无说明）')}</span>
          <span class="gh-meta-sub">${esc(stash.date ? formatRelativeTime(stash.date) : '')}</span>
        </span>
        <span class="git-stash-actions">
          <button class="link-btn" type="button" data-stash-diff="${esc(stash.index)}">Diff</button>
          <button class="link-btn" type="button" data-stash-action="pop" data-stash-index="${esc(stash.index)}">弹出</button>
          <button class="link-btn" type="button" data-stash-action="apply" data-stash-index="${esc(stash.index)}">应用</button>
          <button class="link-btn is-danger" type="button" data-stash-action="drop" data-stash-index="${esc(stash.index)}">删除</button>
        </span>
      </div>`,
    )
    .join('');
  const rows = changes
    .map((change) => {
      const status = change.status || 'modified';
      const defaultStaged = change.unstaged ? '0' : change.staged ? '1' : '0';
      const flags = [];
      if (change.staged) flags.push('已暂存');
      if (change.unstaged) flags.push('未暂存');
      return `
        <button class="gh-row git-change-row" type="button" data-change-path="${esc(change.path)}" data-change-staged="${defaultStaged}" data-change-both="${change.staged && change.unstaged ? '1' : '0'}" title="${esc(change.path)}">
          <span class="gh-row-dot git-status is-${esc(status)}">${esc(GIT_CHANGE_LETTER[status] || 'M')}</span>
          <span class="gh-row-main">
            <span class="gh-row-title">${esc(change.path)}</span>
            <span class="gh-row-sub">${esc(GIT_CHANGE_STATUS_TEXT[status] || status)}${flags.length ? ` · ${flags.join(' / ')}` : ''}${change.oldPath ? ` · 来自 ${esc(change.oldPath)}` : ''}</span>
          </span>
          <span class="gh-row-arrow">›</span>
        </button>`;
    })
    .join('');
  return `
    <div class="gh-section git-changes-section">
      <div class="gh-section-head">
        <span>工作区变更</span>
        <span class="git-changes-head-actions">
          <button class="link-btn" type="button" data-git-history>提交历史</button>
          ${unstagedCount ? '<button class="link-btn" type="button" data-git-stage-all>全部暂存</button>' : ''}
          <span class="gh-count">${data.counts?.total ?? changes.length}</span>
        </span>
      </div>
      ${data.error ? `<div class="gh-notice is-error">${esc(data.error)}</div>` : ''}
      ${changes.length ? `<div class="gh-list git-change-list">${rows}</div>` : data.error ? '' : '<div class="project-empty">工作区干净，没有未提交变更</div>'}
      ${data.truncated ? '<div class="gh-notice">变更数量较多，仅显示前 500 项。</div>' : ''}
      <div class="git-commit-box">
        <input class="text-input" id="git-commit-message" type="text" maxlength="5000" value="${esc(commitDraft)}" placeholder="提交信息（提交已暂存的 ${stagedCount} 项）" spellcheck="false" autocomplete="off" />
        <div class="git-commit-actions">
          <button class="btn btn-primary btn-mini" type="button" id="git-commit-btn" ${stagedCount ? '' : 'disabled'}>提交已暂存（${stagedCount}）</button>
          <button class="btn btn-mini" type="button" id="git-amend-btn" title="修改上一次提交：有暂存变更时并入，或使用上方提交信息改写提交说明">Amend 上次提交</button>
          <button class="btn btn-mini" type="button" id="git-push-btn" ${canPush ? '' : 'disabled'}>推送${branch?.ahead ? `（领先 ${branch.ahead}）` : ''}</button>
          <button class="btn btn-mini" type="button" id="git-stash-btn" ${changes.length ? '' : 'disabled'} title="暂存全部本地变更（包含未跟踪文件）">Stash 变更</button>
          <span class="window-hint" id="git-commit-hint">${esc(branchText || (stagedCount ? '填写提交信息后提交已暂存变更' : '在文件 Diff 中暂存文件后可提交'))}</span>
        </div>
      </div>
      <div class="git-stash-box">
        <div class="git-stash-head"><span>Stash</span><span class="gh-count">${stashList.length}</span></div>
        ${stashRows || '<div class="project-empty">暂无 Stash。可先把改动收进 Stash，稍后弹出或应用。</div>'}
      </div>
      <div class="gh-diff-panel" id="git-diff-panel" hidden></div>
    </div>`;
}

function renderDiffWithHunkActions(diff, { action = 'stage' } = {}) {
  const lines = String(diff || '').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const limited = lines.slice(0, 4000);
  let hunkIndex = -1;
  const html = limited
    .map((line) => {
      if (line.startsWith('@@ ')) {
        hunkIndex += 1;
        const label = action === 'unstage' ? '取消暂存此块' : '暂存此块';
        return `<span class="diff-hunk-row"><button class="link-btn diff-hunk-action" type="button" data-hunk-action="${action}" data-hunk-index="${hunkIndex}">${label}</button><span class="diff-line is-hunk">${esc(line)}</span></span>`;
      }
      let cls = 'is-meta';
      if (line.startsWith('+') && !line.startsWith('+++')) cls = 'is-add';
      else if (line.startsWith('-') && !line.startsWith('---')) cls = 'is-del';
      return `<span class="diff-line ${cls}">${esc(line || ' ')}</span>`;
    })
    .join('');
  return `${html}${lines.length > limited.length ? `\n<span class="diff-line is-meta">… 其余 ${lines.length - limited.length} 行已省略</span>` : ''}`;
}

function renderPullRequestDiff(blocks, inlineComments, viewedFiles) {
  const commentCounts = new Map();
  for (const comment of Array.isArray(inlineComments) ? inlineComments : []) {
    if (comment?.outdated) continue;
    const key = `${comment.path}:${comment.side || 'RIGHT'}:${comment.line}`;
    commentCounts.set(key, (commentCounts.get(key) || 0) + 1);
  }
  return blocks
    .map((item) => {
      const viewed = viewedFiles.has(item.file);
      let hunk = 0;
      let firstRow = true;
      const renameHint =
        item.oldFile && item.newFile && item.oldFile !== item.newFile
          ? `<span class="gh-meta-sub">重命名自 ${esc(item.oldFile)}</span>`
          : item.deleted
            ? '<span class="gh-meta-sub">已删除</span>'
            : item.added
              ? '<span class="gh-meta-sub">新增</span>'
              : '';
      const linesHtml = item.lines
        .map((line) => {
          if (line.type === 'meta' || line.type === 'hunk') {
            if (line.type === 'hunk') hunk += 1;
            return `<span class="diff-line ${line.type === 'hunk' ? 'is-hunk' : 'is-meta'}">${esc(line.text || ' ')}</span>`;
          }
          const cls = line.type === 'add' ? 'is-add' : line.type === 'del' ? 'is-del' : '';
          const commentable = Boolean(line.file && Number.isFinite(line.line));
          const key = commentable ? `${line.file}:${line.side}:${line.line}` : '';
          const count = key ? commentCounts.get(key) || 0 : 0;
          const attrs = commentable
            ? ` role="button" tabindex="${firstRow ? 0 : -1}" data-pr-hunk="${hunk}" data-pr-diff-file="${esc(line.file)}" data-pr-diff-line="${line.line}" data-pr-diff-side="${line.side}" data-pr-diff-raw="${esc(line.rawCode ?? '')}"`
            : '';
          if (commentable) firstRow = false;
          const badges = count ? `<span class="pr-inline-marker">评论 ${count}</span>` : '';
          return `<span class="diff-line pr-diff-line ${cls} ${commentable ? 'is-commentable' : ''}"${attrs}><span class="pr-diff-gutter is-old">${line.oldLine ?? ''}</span><span class="pr-diff-gutter is-new">${line.newLine ?? ''}</span><span class="pr-diff-code">${esc(line.text || ' ')}</span>${badges}</span>`;
        })
        .join('');
      const fileLabel = item.file || '（未知文件）';
      const viewedControl = item.file
        ? `<label class="pr-file-viewed"><input type="checkbox" data-pr-file-viewed="${esc(item.file)}" ${viewed ? 'checked' : ''} /><span>已审阅</span></label>`
        : '';
      return `<div class="pr-diff-block ${viewed ? 'is-viewed' : ''}" data-pr-diff-file="${esc(item.file)}">
        <div class="pr-diff-file-head">
          <span class="pr-diff-file-title" title="${esc(fileLabel)}"><code>${esc(fileLabel)}</code>${renameHint}</span>
          <span class="pr-diff-file-actions">${viewedControl}<button type="button" class="link-btn" data-pr-fold aria-expanded="${!viewed}">${viewed ? '展开' : '收起'}</button></span>
        </div>
        <pre class="gh-diff pr-diff" ${firstRow ? 'tabindex="0"' : ''} ${viewed ? 'hidden' : ''}>${linesHtml}</pre>
      </div>`;
    })
    .join('');
}

function renderDiffLines(diff) {
  const lines = String(diff || '').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const limited = lines.slice(0, 4000);
  const html = limited
    .map((line) => {
      let cls = 'is-meta';
      if (line.startsWith('@@')) cls = 'is-hunk';
      else if (line.startsWith('+') && !line.startsWith('+++')) cls = 'is-add';
      else if (line.startsWith('-') && !line.startsWith('---')) cls = 'is-del';
      return `<span class="diff-line ${cls}">${esc(line || ' ')}</span>`;
    })
    .join('');
  return `${html}${lines.length > limited.length ? `\n<span class="diff-line is-meta">… 其余 ${lines.length - limited.length} 行已省略</span>` : ''}`;
}

function loadNotificationMuteRules() {
  try {
    const list = JSON.parse(localStorage.getItem(NOTIFY_MUTE_KEY) || '[]');
    return Array.isArray(list)
      ? list
          .filter(
            (rule) =>
              rule &&
              ['repo', 'type', 'reason'].includes(rule.kind) &&
              typeof rule.value === 'string' &&
              rule.value,
          )
          .slice(0, 50)
      : [];
  } catch {
    return [];
  }
}

function saveNotificationMuteRules(rules) {
  try {
    localStorage.setItem(NOTIFY_MUTE_KEY, JSON.stringify(rules.slice(0, 50)));
  } catch {
    // ignore storage failures
  }
}

function isNotificationMuted(item, rules = loadNotificationMuteRules()) {
  if (!item) return false;
  return rules.some((rule) => {
    if (rule.kind === 'repo') return item.repository === rule.value;
    if (rule.kind === 'type') return item.type === rule.value;
    if (rule.kind === 'reason') return item.reason === rule.value;
    return false;
  });
}

const NOTIFICATION_REASON_TEXT = {
  review_requested: '待审查',
  mention: '提及',
  team_mention: '团队提及',
  assign: '指派',
  author: '你的动态',
  comment: '评论',
  subscribed: '关注',
  manual: '手动订阅',
  state_change: '状态变化',
  ci_activity: 'CI 活动',
  security_alert: '安全告警',
  invitation: '邀请',
  member_feature: '团队功能',
};

function notificationStateSummary() {
  const info = state.githubNotifications || {};
  const items = Array.isArray(info.notifications) ? info.notifications : [];
  const rules = loadNotificationMuteRules();
  const mutedPresent = items.filter((item) => isNotificationMuted(item, rules)).length;
  const unread = Math.max(0, (Number(info.unreadCount) || 0) - mutedPresent);
  return { info, unread, mutedPresent };
}

function updateNotificationsBadge() {
  const { info, unread, mutedPresent } = notificationStateSummary();
  const button = els.appMenuBtn;
  if (button) {
    const base = '更多：工作台 / 项目 / GitHub / 窗口';
    let title = base;
    if (unread > 0) {
      title = `${base} · GitHub 通知 ${unread} 条未读${mutedPresent ? `（已静音 ${mutedPresent} 条）` : ''}`;
    } else if (info.available !== false && info.authenticated === false) {
      title = `${base} · GitHub 未登录 gh`;
    } else if (mutedPresent) {
      title = `${base} · GitHub 通知已静音 ${mutedPresent} 条`;
    }
    const pending = attention.count ? ` · ${attention.count} 项待处理` : '';
    button.title = title + pending;
    const total = unread + attention.count;
    if (total > 0) button.dataset.unread = total > 99 ? '99+' : String(total);
    else delete button.dataset.unread;
    button.setAttribute('aria-label', (unread > 0 ? `更多功能 · GitHub ${unread} 条未读` : '更多功能') + pending);
    button.classList.toggle('has-unread', total > 0);
  }
  const pendingBadge = els.appMenu?.querySelector('[data-app-action="workbench-hub"] .menu-badge');
  if (pendingBadge) {
    pendingBadge.hidden = !attention.count;
    pendingBadge.textContent = attention.count ? `待处理 ${attention.count > 99 ? '99+' : attention.count}` : '';
  }
  const badge = els.appMenu?.querySelector('[data-app-action="github-notifications"] .menu-badge');
  if (badge) {
    badge.hidden = unread <= 0;
    badge.textContent = unread > 99 ? '99+' : String(unread);
  }
}

async function refreshGithubNotifications({ force = false } = {}) {
  if (!state.ready) return null;
  if (githubNotificationsRequest) return githubNotificationsRequest;
  const request = (async () => {
    try {
      const data = await apiFetch(`/api/github/notifications${force ? '?refresh=1' : ''}`);
      if (data && typeof data === 'object') {
        state.githubNotifications = data;
        updateNotificationsBadge();
        return data;
      }
    } catch {
      // Notifications are best-effort; keep the previous badge state.
    }
    return null;
  })();
  githubNotificationsRequest = request;
  try {
    return await request;
  } finally {
    if (githubNotificationsRequest === request) githubNotificationsRequest = null;
  }
}

async function openNotificationInApp(item) {
  const url = String(item?.url || '');
  const target = parseGithubNotificationTarget(url);
  if (!target) {
    if (url && /^https:\/\//i.test(url)) openExternal(url);
    return;
  }
  const candidates = uniqueStrings([state.projectPath, ...state.recentCwds].filter(Boolean)).slice(0, 8);
  const probed = await Promise.all(
    candidates.map(async (projectPath) => {
      try {
        const data = await apiFetch(`/api/github/project?path=${encodeURIComponent(projectPath)}&limit=1`);
        return { path: projectPath, fullName: data?.repo?.fullName || '' };
      } catch {
        return null;
      }
    }),
  );
  const projectPath = pickLocalProjectForRepo(target.fullName, probed.filter(Boolean));
  if (!projectPath) {
    showToast({
      tone: 'info',
      title: '本地未找到对应仓库的工程，已在浏览器打开',
      text: target.fullName,
      timeout: 3600,
    });
    openExternal(target.url);
    return;
  }
  if (target.kind === 'pr') openPullRequestModal(projectPath, target.number);
  else openIssueModal(projectPath, target.number);
}

function openNotificationsModal() {
  const html = `
    ${modalHeader('GitHub 通知', '未读通知与订阅更新（gh api notifications）')}
    <div class="modal-body">
      <div class="gh-project-toolbar">
        <div class="gh-project-path" id="notifications-summary">正在读取 GitHub 通知…</div>
        <div class="gh-diff-actions">
          <button class="btn btn-mini" type="button" id="notifications-refresh">刷新</button>
          <button class="btn btn-mini" type="button" id="notifications-mark-read">全部标为已读</button>
          <button class="btn btn-mini" type="button" id="notifications-open-all">在 GitHub 打开</button>
        </div>
      </div>
      <div class="notify-filters">
        <input class="text-input" id="notifications-filter" type="text" placeholder="过滤标题 / 仓库 / 原因…" autocomplete="off" spellcheck="false" />
        <select class="text-input" id="notifications-repo" aria-label="按仓库过滤"><option value="">全部仓库</option></select>
        <select class="text-input" id="notifications-type" aria-label="按类型过滤"><option value="">全部类型</option></select>
        <select class="text-input" id="notifications-reason" aria-label="按原因过滤"><option value="">全部原因</option></select>
      </div>
      <details class="notify-mute">
        <summary>静音规则（<span id="notify-mute-count">0</span>）</summary>
        <div class="notify-mute-add">
          <select class="text-input" id="notify-mute-kind" aria-label="静音规则类型">
            <option value="repo">仓库</option>
            <option value="type">通知类型</option>
            <option value="reason">原因</option>
          </select>
          <input class="text-input" id="notify-mute-value" type="text" placeholder="例如 acme/app、PullRequest、ci_activity" autocomplete="off" spellcheck="false" />
          <button class="btn btn-mini" type="button" id="notify-mute-add">添加静音</button>
        </div>
        <div id="notify-mute-list" class="notify-mute-list"></div>
      </details>
      <div id="notifications-list"><div class="project-empty">正在读取 GitHub 通知…</div></div>
    </div>
    <div class="modal-foot">
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    onMount(modal) {
      const summaryEl = modal.querySelector('#notifications-summary');
      const listEl = modal.querySelector('#notifications-list');
      const refreshBtn = modal.querySelector('#notifications-refresh');
      const markReadBtn = modal.querySelector('#notifications-mark-read');
      const openAllBtn = modal.querySelector('#notifications-open-all');
      const filterInput = modal.querySelector('#notifications-filter');
      const repoSelect = modal.querySelector('#notifications-repo');
      const typeSelect = modal.querySelector('#notifications-type');
      const reasonSelect = modal.querySelector('#notifications-reason');
      const muteKindEl = modal.querySelector('#notify-mute-kind');
      const muteValueEl = modal.querySelector('#notify-mute-value');
      const muteAddBtn = modal.querySelector('#notify-mute-add');
      const muteListEl = modal.querySelector('#notify-mute-list');
      const muteCountEl = modal.querySelector('#notify-mute-count');
      let seq = 0;
      let data = state.githubNotifications;
      let muteRules = loadNotificationMuteRules();
      let queryText = '';
      let repoFilter = '';
      let typeFilter = '';
      let reasonFilter = '';
      const syncFilterOptions = () => {
        const items = Array.isArray(data?.notifications) ? data.notifications : [];
        const repos = [...new Set(items.map((item) => item.repository).filter(Boolean))].sort((a, b) => a.localeCompare(b));
        const types = [...new Set(items.map((item) => item.type).filter(Boolean))].sort((a, b) => a.localeCompare(b));
        const reasons = [...new Set(items.map((item) => item.reason).filter(Boolean))];
        repoSelect.innerHTML =
          '<option value="">全部仓库</option>' +
          repos.map((repo) => `<option value="${esc(repo)}">${esc(repo)}</option>`).join('');
        typeSelect.innerHTML =
          '<option value="">全部类型</option>' +
          types.map((type) => `<option value="${esc(type)}">${esc(type)}</option>`).join('');
        reasonSelect.innerHTML =
          '<option value="">全部原因</option>' +
          reasons
            .map(
              (reason) =>
                `<option value="${esc(reason)}">${esc(NOTIFICATION_REASON_TEXT[reason] || reason)}</option>`,
            )
            .join('');
        if (!repos.includes(repoFilter)) repoFilter = '';
        if (!types.includes(typeFilter)) typeFilter = '';
        if (!reasons.includes(reasonFilter)) reasonFilter = '';
        repoSelect.value = repoFilter;
        typeSelect.value = typeFilter;
        reasonSelect.value = reasonFilter;
      };
      const renderMuteRules = () => {
        if (muteCountEl) muteCountEl.textContent = String(muteRules.length);
        if (!muteListEl) return;
        const labels = { repo: '仓库', type: '类型', reason: '原因' };
        muteListEl.innerHTML = muteRules.length
          ? muteRules
              .map(
                (rule, index) =>
                  `<span class="notify-mute-chip">${esc(labels[rule.kind] || rule.kind)}: ${esc(rule.value)}<button type="button" data-remove-mute="${index}" title="移除静音规则" aria-label="移除静音规则">×</button></span>`,
              )
              .join('')
          : '<span class="gh-meta-sub">暂无静音规则</span>';
      };
      const filteredItems = () => {
        const items = Array.isArray(data?.notifications) ? data.notifications : [];
        const needle = queryText.trim().toLowerCase();
        return items.filter((item) => {
          if (isNotificationMuted(item, muteRules)) return false;
          if (repoFilter && item.repository !== repoFilter) return false;
          if (typeFilter && item.type !== typeFilter) return false;
          if (reasonFilter && item.reason !== reasonFilter) return false;
          if (!needle) return true;
          const haystack = `${item.title} ${item.repository} ${item.reason} ${
            NOTIFICATION_REASON_TEXT[item.reason] || ''
          } ${item.type}`.toLowerCase();
          return haystack.includes(needle);
        });
      };
      const render = () => {
        if (!modal.isConnected) return;
        const info = data || {};
        const items = Array.isArray(info.notifications) ? info.notifications : [];
        const unread = Number(info.unreadCount) || 0;
        markReadBtn.disabled = !items.length || unread <= 0;
        renderMuteRules();
        if (info.error) {
          summaryEl.textContent = '读取通知出错';
          listEl.innerHTML = `<div class="gh-notice is-error">${esc(info.error)}</div>`;
          return;
        }
        if (info.authenticated === false) {
          summaryEl.textContent = '未登录 GitHub CLI';
          listEl.innerHTML = `<div class="gh-notice">${esc(info.reason || '登录 GitHub CLI（gh auth login）后可查看通知')}</div>`;
          return;
        }
        const mutedCount = items.filter((item) => isNotificationMuted(item, muteRules)).length;
        const visible = filteredItems();
        const filtering = Boolean(queryText.trim() || repoFilter || typeFilter || reasonFilter);
        summaryEl.textContent = filtering
          ? `${unread} 条未读 · 显示 ${visible.length} / ${items.length} 条${mutedCount ? ` · 已静音 ${mutedCount}` : ''}`
          : `${unread} 条未读 · 共 ${items.length} 条${mutedCount ? ` · 已静音 ${mutedCount}` : ''}`;
        if (!items.length) {
          listEl.innerHTML = '<div class="project-empty">暂无未读通知</div>';
          return;
        }
        if (!visible.length) {
          listEl.innerHTML = `<div class="project-empty">${mutedCount === items.length ? '所有通知均已被静音规则隐藏' : '没有符合过滤条件的通知'}</div>`;
          return;
        }
        listEl.innerHTML = `<div class="gh-list">${visible
          .map(
            (item) => `
          <div class="gh-row gh-notify-row" role="button" tabindex="0" data-notify-url="${esc(item.url)}" title="${esc(item.url)}">
            <span class="gh-row-dot ${item.unread ? 'is-running' : 'is-issue'}">${item.unread ? '●' : '○'}</span>
            <span class="gh-row-main">
              <span class="gh-row-title">${esc(item.title)}<span class="gh-label">${esc(NOTIFICATION_REASON_TEXT[item.reason] || item.reason || '通知')}</span>${item.unread ? '<span class="gh-draft">未读</span>' : ''}</span>
              <span class="gh-row-sub">${esc(item.repository || 'GitHub')}${item.type ? ` · ${esc(item.type)}` : ''}${item.updatedAt ? ` · ${esc(formatRelativeTime(item.updatedAt))}` : ''}</span>
            </span>
            <button class="btn btn-mini notify-read-btn" type="button" data-notify-read="${esc(item.id)}" title="标为已读">标为已读</button>
            <span class="gh-row-arrow">↗</span>
          </div>`,
          )
          .join('')}</div>`;
      };
      const load = async (force = true) => {
        const current = ++seq;
        refreshBtn.disabled = true;
        listEl.innerHTML = '<div class="project-empty">正在读取 GitHub 通知…</div>';
        try {
          const result = await apiFetch(`/api/github/notifications${force ? '?refresh=1' : ''}`);
          if (current !== seq || !modal.isConnected) return;
          data = result || {};
          state.githubNotifications = data;
          updateNotificationsBadge();
          syncFilterOptions();
          render();
        } catch (err) {
          if (current !== seq || !modal.isConnected) return;
          summaryEl.textContent = '读取通知出错';
          listEl.innerHTML = `<div class="gh-notice is-error">${esc(err?.message || '读取 GitHub 通知失败')}</div>`;
        } finally {
          if (current === seq && modal.isConnected) refreshBtn.disabled = false;
        }
      };
      refreshBtn.addEventListener('click', () => load(true));
      markReadBtn.addEventListener('click', async () => {
        markReadBtn.disabled = true;
        try {
          await apiFetch('/api/github/notifications/read', { method: 'POST', body: {} });
          showToast({ tone: 'success', title: '已全部标为已读', timeout: 2600 });
          await load(true);
        } catch (err) {
          markReadBtn.disabled = false;
          showToast({ tone: 'error', title: '标记已读失败', text: err?.message || '未知错误' });
        }
      });
      filterInput.addEventListener('input', () => {
        queryText = filterInput.value;
        render();
      });
      repoSelect.addEventListener('change', () => {
        repoFilter = repoSelect.value;
        render();
      });
      typeSelect.addEventListener('change', () => {
        typeFilter = typeSelect.value;
        render();
      });
      reasonSelect.addEventListener('change', () => {
        reasonFilter = reasonSelect.value;
        render();
      });
      const addMuteRule = () => {
        const kind = muteKindEl.value;
        const value = muteValueEl.value.trim();
        if (!value) {
          muteValueEl.focus();
          return;
        }
        if (!muteRules.some((rule) => rule.kind === kind && rule.value === value)) {
          muteRules = [...muteRules, { kind, value }];
          saveNotificationMuteRules(muteRules);
        }
        muteValueEl.value = '';
        updateNotificationsBadge();
        render();
      };
      muteAddBtn.addEventListener('click', addMuteRule);
      muteValueEl.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          addMuteRule();
        }
      });
      muteListEl.addEventListener('click', (event) => {
        const button = event.target.closest('[data-remove-mute]');
        if (!button) return;
        const index = Number(button.dataset.removeMute);
        muteRules = muteRules.filter((_, idx) => idx !== index);
        saveNotificationMuteRules(muteRules);
        updateNotificationsBadge();
        render();
      });
      openAllBtn.addEventListener('click', () => openExternal('https://github.com/notifications'));
      listEl.addEventListener('click', async (event) => {
        const readBtn = event.target.closest('[data-notify-read]');
        if (readBtn) {
          event.stopPropagation();
          readBtn.disabled = true;
          try {
            await apiFetch('/api/github/notifications/read', {
              method: 'POST',
              body: { id: readBtn.dataset.notifyRead },
            });
            showToast({ tone: 'success', title: '已标为已读', timeout: 2200 });
            await load(true);
          } catch (err) {
            readBtn.disabled = false;
            showToast({ tone: 'error', title: '标记已读失败', text: err?.message || '未知错误' });
          }
          return;
        }
        const row = event.target.closest('[data-notify-url]');
        if (!row) return;
        const targetUrl = row.dataset.notifyUrl;
        const found = (data?.notifications || []).find((n) => n.url === targetUrl) || { url: targetUrl };
        await openNotificationInApp(found);
      });
      listEl.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        if (event.target.closest('[data-notify-read]')) return;
        const row = event.target.closest('.gh-notify-row[data-notify-url]');
        if (!row) return;
        event.preventDefault();
        const targetUrl = row.dataset.notifyUrl;
        const found = (data?.notifications || []).find((n) => n.url === targetUrl) || { url: targetUrl };
        openNotificationInApp(found);
      });
      syncFilterOptions();
      render();
      load(true);
    },
  });
}

function applyUpdateStatus(info = {}) {
  if (!info || typeof info !== 'object') return;
  const previous = state.update || {};
  state.update = { ...previous, ...info };
  updateStatusSync?.();
  if (state.update.supported === false) return;
  if (
    state.update.status === 'available' &&
    state.update.version &&
    state.update.version !== updateNotifiedVersion
  ) {
    updateNotifiedVersion = state.update.version;
    showToast({
      tone: 'info',
      title: '发现新版本',
      text: `v${state.update.version} · 可在设置中下载更新`,
      timeout: 5200,
      actionLabel: '打开设置',
      onAction: () => openSettingsModal(),
    });
  }
  if (state.update.status === 'downloaded' && previous.status !== 'downloaded') {
    const portable = state.update.installSupported === false;
    showToast({
      tone: portable ? 'warning' : 'success',
      title: '更新已下载',
      text: portable
        ? `v${state.update.version || ''} · 免安装版不支持自动替换安装，请使用 NSIS 安装版`
        : `v${state.update.version || ''} · 在设置中重启并安装`,
      timeout: 5200,
      actionLabel: '打开设置',
      onAction: () => openSettingsModal(),
    });
  }
}

async function refreshUpdateStatus() {
  if (!window.agentsplitDesktop?.getUpdateStatus) {
    applyUpdateStatus({
      supported: false,
      status: 'disabled',
      message: '浏览器模式不支持自动更新（仅桌面安装版支持）',
    });
    return null;
  }
  try {
    const info = await window.agentsplitDesktop.getUpdateStatus();
    applyUpdateStatus(info || {});
    return state.update;
  } catch {
    return null;
  }
}

function buildPaletteCommands() {
  const paneId = state.focusedPaneId || firstLeaf(state.layout)?.paneId || null;
  const projects = uniqueStrings([state.projectPath, ...state.recentCwds].filter(Boolean)).slice(0, 10);
  const recentScripts = state.projectPath ? recentScriptsForProject(state.projectPath).slice(0, 5) : [];
  return [
    {
      id: 'snippets',
      title: '命令片段库…',
      hint: '保存常用命令片段，插入或发送到当前窗格',
      keywords: 'snippet snippets command library 片段 命令 模板',
      run: () => openSnippetsModal(),
    },
    {
      id: 'restore-project-panes',
      title: '恢复当前工程上次保存的窗格',
      hint: '按保存的工作区快照重建窗格、目录与布局',
      keywords: 'restore workspace project panes 恢复 工程 窗格 工作区',
      run: () => restoreCurrentProjectWorkspace(),
    },
    {
      id: 'quick-open',
      title: '快速打开工程文件…',
      hint: `按文件名 / 路径片段快速预览或编辑当前工程文件 (${shortcutDisplayLabel('quickOpen')})`,
      keywords: 'quick open file project search 快速 打开 文件',
      run: () => openQuickOpenModal(),
    },
    {
      id: 'new-pane',
      title: '新建智能体 / 终端窗格',
      hint: '选择本机工具与工作目录，在分屏窗格中启动',
      keywords: 'new pane launch agent shell terminal 新建 启动',
      run: () => openLaunchModal(),
    },
    {
      id: 'new-shell',
      title: '新建 Shell 窗格',
      hint: '直接在当前工程中分屏打开系统 Shell',
      keywords: 'new shell terminal split 新建 终端 分屏',
      run: () => spawnSplit('row'),
    },
    {
      id: 'next-pane',
      title: '聚焦下一个窗格',
      hint: '在分屏窗格之间循环切换',
      keywords: 'next pane focus cycle 下一个 窗格 切换',
      run: () => cyclePaneFocus(1),
    },
    {
      id: 'prev-pane',
      title: '聚焦上一个窗格',
      hint: '在分屏窗格之间反向循环切换',
      keywords: 'prev previous pane focus cycle 上一个 窗格 切换',
      run: () => cyclePaneFocus(-1),
    },
    {
      id: 'last-pane',
      title: '切换到上次聚焦的窗格',
      hint: '在最近两个聚焦窗格之间切换（类似 tmux last-pane）',
      keywords: 'last pane toggle previous focus 上次 上一个 窗格 切换 tmux',
      run: () => {
        const target = state.lastFocusedPaneId;
        const meta = target ? state.panes.get(target) : null;
        if (!target || !meta || !paneBelongsToProject(meta) || !findLeaf(state.layout, target)) {
          showToast({ tone: 'info', title: '没有可切换的上次窗格', text: '先聚焦另一个窗格再试。', timeout: 2200 });
          return;
        }
        focusPaneById(target, { focusTerminal: true });
      },
    },
    {
      id: 'equalize-layout',
      title: '等分布局（重置分屏）',
      hint: '将所有窗格重置为均衡网格并等分空间',
      keywords: 'layout equal reset grid split pane 布局 分屏 等分 均衡 重置',
      run: () => resetSplitLayout(),
    },
    {
      id: 'pick-project',
      title: '切换工程…',
      hint: '本机目录 / 最近工程 / 从 GitHub 克隆仓库',
      keywords: 'project switch open github clone 工程 切换',
      run: () => openProjectPickerFromTopbar(),
    },
    {
      id: 'templates',
      title: '布局模板',
      hint: '把当前分屏布局保存为可复用模板',
      keywords: 'template layout workspace 模板 布局',
      run: () => openTemplatesModal(),
    },
    {
      id: 'github-project',
      title: 'GitHub 工程信息',
      hint: '分支、工作区变更 Diff、PR、Issue、Actions',
      keywords: 'github git diff pr issue actions 工程',
      run: () => openGithubProjectModal(),
    },
    {
      id: 'git-branches',
      title: 'Git 分支管理',
      hint: '查看、新建、切换本地与远程分支',
      keywords: 'git branch checkout 分支 切换',
      run: () => {
        if (!state.projectPath) {
          showToast({ tone: 'warning', title: '未选择工程', text: '请先选择工程。' });
          return;
        }
        openBranchesModal(state.projectPath);
      },
    },
    {
      id: 'git-history',
      title: 'Git 提交历史',
      hint: '查看最近提交、文件变更与提交 Diff',
      keywords: 'git commit history log 提交 历史',
      run: () => {
        if (!state.projectPath) {
          showToast({ tone: 'warning', title: '未选择工程', text: '请先选择工程。' });
          return;
        }
        openCommitHistoryModal(state.projectPath);
      },
    },
    {
      id: 'next-attention',
      title: '聚焦下一个待处理窗格',
      hint: `跨工程跳转 · ${shortcutDisplayLabel('nextAttention')}`,
      keywords: 'next pending 跳转 等待输入',
      run: () => attention.next(currentWorkbench()),
    },
    {
      id: 'workbench-hub',
      title: 'Agent 工作台…',
      hint: '按类别浏览或搜索任务、审阅、会话与 Git 工具',
      keywords: 'workbench hub 工作台 工具 功能 分类 导航',
      run: () => openWorkbenchHubModal(),
    },
    ...workbenchActions,
    {
      id: 'git-worktrees',
      title: 'Git Worktree 并行工作区…',
      hint: '为同一仓库创建独立分支目录，切换或移除 Worktree',
      keywords: 'git worktree branch parallel workspace 并行 工作区 分支 目录',
      run: () => openWorktreeModal(),
    },
    {
      id: 'project-scripts',
      title: '运行工程脚本…',
      hint: '读取 package.json scripts，在分屏 Shell 窗格中运行',
      keywords: 'script run npm pnpm yarn bun package 脚本 运行',
      run: () => openProjectScriptsModal(state.projectPath),
    },
    {
      id: 'github-notifications',
      title: 'GitHub 通知',
      hint: '查看最近未读通知',
      keywords: 'github notification notifications 通知',
      run: () => openNotificationsModal(),
    },
    {
      id: 'magpie-manage',
      title: 'Magpie Provider / Profile 管理',
      hint: '管理 API Provider、Profile 与工程绑定',
      keywords: 'magpie provider profile ccs 管理',
      run: () => openMagpieManageModal(),
    },
    {
      id: 'magpie-window',
      title: '窗口与缩放 / Magpie 网关',
      hint: '缩放、全屏、置顶、多显示器、插件与网关状态',
      keywords: 'window zoom magpie gateway plugin 窗口 缩放',
      run: () => openWindowModal(),
    },
    {
      id: 'project-search',
      title: '搜索工程文件',
      hint: '聚焦侧栏搜索文件名 / 内容',
      keywords: 'search find project files 搜索 工程',
      run: () => focusProjectSearch(),
    },
    {
      id: 'new-issue',
      title: '新建 GitHub Issue',
      hint: '在当前工程的 GitHub 仓库创建 Issue',
      keywords: 'github issue new create 新建',
      run: () => openCreateIssueModal(state.projectPath),
    },
    {
      id: 'check-updates',
      title: '检查更新',
      hint: '打开设置并检查 AgentSplit 新版本',
      keywords: 'update upgrade version 更新 升级',
      run: () => openSettingsModal({ checkUpdate: true }),
    },
    {
      id: 'agent-manager',
      title: 'Agent 管理',
      hint: '安装、升级、卸载本机 Agent，管理 Skills / MCP / Plugins',
      keywords: 'agent manage install uninstall skills mcp plugins 安装 卸载 资源 插件 管理',
      run: () => openAgentManagerModal(),
    },
    {
      id: 'agent-versions',
      title: '本机 Agent 版本与更新',
      hint: '查看已安装 Agent 的版本、路径与最新版本',
      keywords: 'agent versions upgrade update 版本 更新 升级 管理 工具',
      run: () => openAgentVersionsModal(),
    },
    {
      id: 'embit-model-settings',
      title: 'Embit 模型配置',
      hint: '配置当前工程模型、API Key 与默认模型预设',
      keywords: 'embit model api key default 模型 默认 配置',
      run: () => openSettingsModal({ section: 'settings-section-embit' }),
    },
    {
      id: 'settings',
      title: '设置',
      hint: '通知、终端字号、CCS 导入、Embit 配置、守护进程',
      keywords: 'settings preferences ccs embit 设置',
      run: () => openSettingsModal(),
    },
    {
      id: 'toggle-project-files',
      title: '切换工程文件面板',
      hint: '展开 / 收起侧栏工程文件树',
      keywords: 'files tree project sidebar 工程 文件 侧栏',
      run: () => setProjectFilesOpen(!state.projectFilesOpen),
    },
    {
      id: 'sessions-diagnostics',
      title: 'Agent 分析定位诊断',
      hint: '查看进程扫描健康度、候选过滤统计与当前会话',
      keywords: 'diagnose diagnostics scan agent sessions 分析 定位 诊断 扫描 会话',
      run: () => openSessionsDiagnosticsModal(),
    },
    {
      id: 'sessions-refresh',
      title: '刷新当前工程 Agent 扫描',
      hint: '立即重新扫描当前工程内运行的 Agent',
      keywords: 'refresh scan agent sessions 刷新 扫描 定位 会话',
      run: () => refreshProjectSessions({ force: true }),
    },
    {
      id: 'onboarding',
      title: '新手引导',
      hint: '三步上手：选择工程 → 启动 Agent → 管理窗格',
      keywords: 'onboarding guide start welcome 新手 引导 上手 教程',
      run: () => showOnboardingModal({ force: true }),
    },
    {
      id: 'help',
      title: '帮助与操作说明',
      hint: '快速上手、快捷键、拖放、终端协议与已知限制',
      keywords: 'help docs shortcuts 帮助 说明',
      run: () => openHelpModal(),
    },
    {
      id: 'ui-theme-light',
      title: '界面外观：浅色',
      hint: normalizeUiTheme(state.settings?.uiTheme) === 'light' ? '当前使用浅色界面' : '切换到浅色界面',
      keywords: 'appearance theme light ui 外观 主题 浅色 明亮 界面',
      run: () => setUiThemePreference('light'),
    },
    {
      id: 'ui-theme-dark',
      title: '界面外观：深色',
      hint: normalizeUiTheme(state.settings?.uiTheme) === 'dark' ? '当前使用深色界面' : '切换到深色界面',
      keywords: 'appearance theme dark ui 外观 主题 深色 暗色 界面',
      run: () => setUiThemePreference('dark'),
    },
    {
      id: 'ui-theme-system',
      title: '界面外观：跟随系统',
      hint: normalizeUiTheme(state.settings?.uiTheme) === 'system' ? '当前跟随系统外观' : '随系统浅色 / 深色偏好自动切换',
      keywords: 'appearance theme system auto ui 外观 主题 系统 跟随 自动 界面',
      run: () => setUiThemePreference('system'),
    },
    {
      id: 'toggle-sidebar',
      title: '切换侧栏显示',
      hint: '显示 / 隐藏侧栏',
      keywords: 'sidebar toggle panel 侧栏',
      run: () => toggleSidebar(),
    },
    {
      id: 'toggle-broadcast',
      title: state.broadcast ? '调整广播范围…' : '广播输入…',
      hint: '先选择接收窗格，再开启广播输入',
      keywords: 'broadcast input sync 广播 范围 窗格',
      run: () => openBroadcastModal(),
    },
    {
      id: 'maximize-pane',
      title: state.maximizedPaneId ? '还原当前窗格' : '最大化当前窗格',
      hint: paneId ? '切换当前聚焦窗格最大化' : '当前没有窗格',
      keywords: 'maximize pane zoom 最大化',
      run: () => {
        if (!paneId) {
          showToast({ tone: 'warning', title: '当前没有窗格', text: '先启动一个终端窗格。' });
          return;
        }
        toggleMaximize(paneId);
      },
    },
    {
      id: 'close-pane',
      title: '关闭当前窗格',
      hint: paneId ? '关闭聚焦窗格（运行中的智能体会确认）' : '当前没有窗格',
      keywords: 'close pane kill 关闭 窗格',
      run: () => {
        if (!paneId) {
          showToast({ tone: 'warning', title: '当前没有窗格', text: '先启动一个终端窗格。' });
          return;
        }
        requestClosePane(paneId);
      },
    },
    {
      id: 'restart-pane',
      title: '重启当前窗格',
      hint: paneId ? '重启聚焦窗格的进程' : '当前没有窗格',
      keywords: 'restart pane reload 重启 窗格',
      run: () => {
        if (!paneId) {
          showToast({ tone: 'warning', title: '当前没有窗格', text: '先启动一个终端窗格。' });
          return;
        }
        restartPane(paneId);
      },
    },
    {
      id: 'toggle-input-lock',
      title: '锁定 / 解锁当前窗格输入',
      hint: paneId ? '锁定后忽略键盘输入，适合多人协作只读观察' : '当前没有窗格',
      keywords: 'lock unlock input readonly 锁定 解锁 输入 只读',
      run: () => {
        if (!paneId) {
          showToast({ tone: 'warning', title: '当前没有窗格', text: '先启动一个终端窗格。' });
          return;
        }
        togglePaneInputLock(paneId);
      },
    },
    {
      id: 'search-pane',
      title: '搜索当前窗格',
      hint: `在终端回滚缓冲区中搜索（${shortcutDisplayLabel('paneSearch')}）`,
      keywords: 'search find terminal 搜索',
      run: () => {
        if (!paneId) {
          showToast({ tone: 'warning', title: '当前没有窗格', text: '先启动一个终端窗格。' });
          return;
        }
        openPaneSearch(paneId);
      },
    },
    {
      id: 'search-all-panes',
      title: '在所有窗格中搜索',
      hint: '搜索所有窗格回滚缓冲区并统一查看结果',
      keywords: 'search all panes global find 搜索 所有 窗格',
      run: () => openAllPanesSearchModal(state.terminal.get(paneId)?.searchInput?.value || ''),
    },
    {
      id: 'command-prev',
      title: '跳到上一条命令',
      hint: '按 OSC 133 命令标记定位上一条命令',
      keywords: 'command previous shell integration osc 133 上一条 命令 跳转',
      run: () => {
        if (!paneId) {
          showToast({ tone: 'warning', title: '当前没有窗格', text: '先启动一个终端窗格。' });
          return;
        }
        jumpToAdjacentCommandMark(state.terminal.get(paneId), -1);
      },
    },
    {
      id: 'command-next',
      title: '跳到下一条命令',
      hint: '按 OSC 133 命令标记定位下一条命令',
      keywords: 'command next shell integration osc 133 下一条 命令 跳转',
      run: () => {
        if (!paneId) {
          showToast({ tone: 'warning', title: '当前没有窗格', text: '先启动一个终端窗格。' });
          return;
        }
        jumpToAdjacentCommandMark(state.terminal.get(paneId), 1);
      },
    },
    {
      id: 'command-history',
      title: '查看当前窗格命令记录',
      hint: '显示命令状态、退出码与耗时，点击可跳转定位',
      keywords: 'command history marks osc 133 命令 记录 历史 状态 耗时',
      run: () => {
        if (!paneId) {
          showToast({ tone: 'warning', title: '当前没有窗格', text: '先启动一个终端窗格。' });
          return;
        }
        openCommandMarksModal(paneId);
      },
    },
    {
      id: 'export-pane-log',
      title: '导出当前窗格回滚日志',
      hint: paneId ? '把终端回滚缓冲区导出为 .log 文件' : '当前没有窗格',
      keywords: 'export save log terminal scrollback 导出 日志',
      run: () => {
        if (!paneId) {
          showToast({ tone: 'warning', title: '当前没有窗格', text: '先启动一个终端窗格。' });
          return;
        }
        return exportPaneScrollback(paneId);
      },
    },
    {
      id: 'export-pane-html',
      title: '导出当前窗格回滚日志 (HTML)',
      hint: paneId ? '保留 ANSI 颜色的独立 HTML 文件' : '当前没有窗格',
      keywords: 'export save html ansi color terminal scrollback 导出 html 日志',
      run: () => {
        if (!paneId) {
          showToast({ tone: 'warning', title: '当前没有窗格', text: '先启动一个终端窗格。' });
          return;
        }
        return exportPaneScrollbackHtml(paneId);
      },
    },
    {
      id: 'export-pane-replay',
      title: '导出当前窗格会话回放 (HTML)',
      hint: paneId ? '把当前会话录制的屏幕帧导出为可播放 HTML' : '当前没有窗格',
      keywords: 'export replay recording html session 导出 回放 录制',
      run: () => {
        if (!paneId) {
          showToast({ tone: 'warning', title: '当前没有窗格', text: '先启动一个终端窗格。' });
          return;
        }
        return exportPaneReplay(paneId);
      },
    },
    {
      id: 'ports-pane',
      title: '查看当前窗格监听端口',
      hint: paneId ? '检测进程树监听的 TCP 端口并在浏览器打开' : '当前没有窗格',
      keywords: 'ports listen tcp server 端口 监听 浏览器',
      run: () => {
        if (!paneId) {
          showToast({ tone: 'warning', title: '当前没有窗格', text: '先启动一个终端窗格。' });
          return;
        }
        openPortsModal(paneId);
      },
    },
    {
      id: 'stop-script',
      title: '停止当前脚本窗格',
      hint: paneId ? '向脚本窗格发送 Ctrl+C，保留 Shell' : '当前没有窗格',
      keywords: 'stop script ctrl-c 停止 脚本',
      run: () => {
        if (!paneId) {
          showToast({ tone: 'warning', title: '当前没有窗格', text: '先启动一个终端窗格。' });
          return;
        }
        if (!state.panes.get(paneId)?.scriptCommand) {
          showToast({ tone: 'info', title: '当前窗格不是脚本窗格', timeout: 2400 });
          return;
        }
        stopScriptPane(paneId);
      },
    },
    ...state.snippets.map((snippet) => ({
      id: `snippet:${snippet.id}`,
      title: `插入片段：${snippet.title}`,
      hint: snippet.description || snippet.command,
      keywords: `snippet 片段 ${snippet.title} ${snippet.description || ''} ${snippet.command}`,
      run: () => insertSnippetIntoPane(snippet.command, { execute: false }),
    })),
    ...projects.map((cwd) => ({
      id: `project:${cwd}`,
      title: `切换到工程：${projectNameOf(cwd)}`,
      hint: cwd,
      keywords: `project switch recent ${cwd}`,
      run: () => {
        setProjectPath(cwd);
        refreshProjectSessions({ force: true });
        showToast({ tone: 'success', title: '已切换工程', text: cwd, timeout: 2400 });
      },
    })),
    ...recentScripts.map((item) => ({
      id: `script:${item.name}`,
      title: `运行脚本：${item.label || item.name}`,
      hint: state.projectPath,
      keywords: `script run ${item.name} ${item.label || ''} 脚本`,
      run: async () => {
        try {
          await spawnProjectScript(state.projectPath, item.name, item.label || item.name);
        } catch (err) {
          showToast({ tone: 'error', title: '脚本启动失败', text: err?.message || '未知错误' });
        }
      },
    })),
  ];
}

async function loadSnippets() {
  try {
    const data = await apiFetch('/api/snippets');
    state.snippets = Array.isArray(data?.snippets) ? data.snippets : [];
  } catch {
    state.snippets = [];
  }
  return state.snippets;
}

function insertSnippetIntoPane(command, { execute = false } = {}) {
  const paneId = state.focusedPaneId || firstLeaf(state.layout)?.paneId || null;
  if (!paneId || !state.panes.has(paneId)) {
    showToast({ tone: 'warning', title: '当前没有窗格', text: '先启动一个终端窗格，再插入命令片段。' });
    return false;
  }
  const text = String(command || '');
  if (!text) return false;
  sendTerminalInput(paneId, execute ? `${text}\r` : text);
  focusTerminal(paneId);
  showToast({
    tone: 'success',
    title: execute ? '已发送命令片段' : '已插入命令片段',
    text: text.split(/\r?\n/)[0].slice(0, 80),
    timeout: 2000,
  });
  return true;
}

async function restoreCurrentProjectWorkspace(workspace = null) {
  const target = state.projectPath || state.defaultCwd || '';
  if (!target) {
    showToast({ tone: 'warning', title: '未选择工程', text: '请先选择工程。' });
    return false;
  }
  let saved = workspace;
  if (!saved) {
    try {
      const data = await apiFetch(`/api/project/workspace?path=${encodeURIComponent(target)}`);
      saved = data?.workspace || null;
    } catch (err) {
      showToast({ tone: 'error', title: '读取工程工作区失败', text: err?.message || '未知错误' });
      return false;
    }
  }
  if (!saved || !Array.isArray(saved.panes) || !saved.panes.length) {
    showToast({ tone: 'info', title: '该工程暂无已保存窗格', text: '打开窗格后会自动保存当前工程的工作区快照。' });
    return false;
  }
  return restoreProjectWorkspacePanes(saved, target);
}

function openSnippetsModal() {
  const html = `
    ${modalHeader('命令片段库', '保存常用命令；在命令面板直接搜索片段即可插入当前窗格')}
    <div class="modal-body">
      <div class="snippet-form">
        <input class="text-input" id="snippet-title" type="text" maxlength="80" placeholder="片段标题，例如：启动开发服务器" autocomplete="off" />
        <input class="text-input" id="snippet-description" type="text" maxlength="300" placeholder="说明（可选）" autocomplete="off" />
        <textarea class="text-input" id="snippet-command" maxlength="4000" placeholder="命令内容，例如：npm run dev" spellcheck="false"></textarea>
        <div class="form-error" id="snippet-error" hidden></div>
        <div class="config-actions">
          <button class="btn btn-primary btn-mini" type="button" id="snippet-save">保存片段</button>
          <button class="btn btn-mini" type="button" id="snippet-cancel-edit" hidden>取消编辑</button>
          <span class="window-hint" id="snippet-hint">插入不会自动回车；执行会发送回车。</span>
        </div>
      </div>
      <div class="snippet-list" id="snippet-list"></div>
    </div>
    <div class="modal-foot">
      <span class="window-hint">片段保存在本机 AgentSplit 配置中，不上传网络。</span>
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    onMount(modal) {
      const titleEl = modal.querySelector('#snippet-title');
      const descEl = modal.querySelector('#snippet-description');
      const cmdEl = modal.querySelector('#snippet-command');
      const errorEl = modal.querySelector('#snippet-error');
      const listEl = modal.querySelector('#snippet-list');
      const saveBtn = modal.querySelector('#snippet-save');
      const cancelEditBtn = modal.querySelector('#snippet-cancel-edit');
      const hintEl = modal.querySelector('#snippet-hint');
      const baseHint = hintEl.textContent;
      let editingId = null;

      const resetForm = () => {
        editingId = null;
        titleEl.value = '';
        descEl.value = '';
        cmdEl.value = '';
        errorEl.hidden = true;
        cancelEditBtn.hidden = true;
        saveBtn.textContent = '保存片段';
        hintEl.textContent = baseHint;
      };
      const renderList = () => {
        if (!state.snippets.length) {
          listEl.innerHTML = '<div class="command-empty">还没有保存片段。填写上方表单即可创建第一条。</div>';
          return;
        }
        listEl.innerHTML = state.snippets
          .map(
            (snippet) => `
          <div class="snippet-item" data-snippet-id="${esc(snippet.id)}">
            <div class="snippet-item-head">
              <span class="snippet-item-title">${esc(snippet.title)}</span>
              ${snippet.description ? `<span class="window-hint">${esc(snippet.description)}</span>` : ''}
            </div>
            <pre class="snippet-item-command">${esc(snippet.command)}</pre>
            <div class="snippet-item-actions">
              <button class="btn btn-primary btn-mini" type="button" data-snippet-action="insert">插入</button>
              <button class="btn btn-mini" type="button" data-snippet-action="run">执行</button>
              <button class="btn btn-mini" type="button" data-snippet-action="edit">编辑</button>
              <button class="btn btn-danger btn-mini" type="button" data-snippet-action="delete">删除</button>
            </div>
          </div>`,
          )
          .join('');
      };
      renderList();
      cancelEditBtn.addEventListener('click', resetForm);
      saveBtn.addEventListener('click', async () => {
        const title = titleEl.value.trim();
        const command = cmdEl.value.trim();
        if (!title) {
          errorEl.textContent = '请填写片段标题。';
          errorEl.hidden = false;
          titleEl.focus();
          return;
        }
        if (!command) {
          errorEl.textContent = '请填写命令内容。';
          errorEl.hidden = false;
          cmdEl.focus();
          return;
        }
        errorEl.hidden = true;
        saveBtn.disabled = true;
        try {
          const body = { title, description: descEl.value.trim(), command };
          if (editingId) body.id = editingId;
          const wasEditing = Boolean(editingId);
          const result = await apiFetch('/api/snippets', { method: wasEditing ? 'PUT' : 'POST', body });
          state.snippets = Array.isArray(result?.snippets) ? result.snippets : await loadSnippets();
          resetForm();
          renderList();
          showToast({ tone: 'success', title: wasEditing ? '片段已更新' : '片段已保存', timeout: 1800 });
        } catch (err) {
          errorEl.textContent = err?.message || '保存片段失败';
          errorEl.hidden = false;
        } finally {
          saveBtn.disabled = false;
        }
      });
      listEl.addEventListener('click', async (event) => {
        const button = event.target.closest('[data-snippet-action]');
        const itemEl = button?.closest('[data-snippet-id]');
        if (!button || !itemEl) return;
        const snippet = state.snippets.find((entry) => entry.id === itemEl.dataset.snippetId);
        if (!snippet) return;
        const action = button.dataset.snippetAction;
        if (action === 'insert' || action === 'run') {
          insertSnippetIntoPane(snippet.command, { execute: action === 'run' });
          return;
        }
        if (action === 'edit') {
          editingId = snippet.id;
          titleEl.value = snippet.title || '';
          descEl.value = snippet.description || '';
          cmdEl.value = snippet.command || '';
          cancelEditBtn.hidden = false;
          saveBtn.textContent = '更新片段';
          hintEl.textContent = '正在编辑已有片段。';
          errorEl.hidden = true;
          titleEl.focus();
          return;
        }
        if (action === 'delete') {
          if (!window.confirm(`删除命令片段「${snippet.title}」？`)) return;
          try {
            const result = await apiFetch(`/api/snippets?id=${encodeURIComponent(snippet.id)}`, { method: 'DELETE' });
            state.snippets = Array.isArray(result?.snippets) ? result.snippets : await loadSnippets();
            if (editingId === snippet.id) resetForm();
            renderList();
            showToast({ tone: 'success', title: '片段已删除', timeout: 1800 });
          } catch (err) {
            showToast({ tone: 'error', title: '删除片段失败', text: err?.message || '未知错误' });
          }
        }
      });
      titleEl.focus();
    },
  });
}

function openCommandPalette() {
  const html = `
    ${modalHeader('命令面板', '输入命令或工程名；↑↓ 选择，Enter 执行，Esc 关闭')}
    <div class="modal-body">
      <input class="text-input command-input" id="command-input" type="text" placeholder="输入命令，例如：工程、模板、Embit、设置、GitHub…" autocomplete="off" spellcheck="false" autofocus role="combobox" aria-autocomplete="list" aria-expanded="true" aria-controls="command-list" aria-activedescendant="" aria-label="搜索命令" />
      <div class="command-list" id="command-list" role="listbox" aria-label="命令列表"></div>
    </div>
    <div class="modal-foot">
      <span class="window-hint">${esc(shortcutDisplayLabel('commandPalette'))} 打开 · ↑↓ 选择 · Enter 执行 · Esc 关闭</span>
      <span class="foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    onMount(modal, close) {
      const inputEl = modal.querySelector('#command-input');
      const listEl = modal.querySelector('#command-list');
      const commands = buildPaletteCommands();
      const recentIds = readPaletteRecentCommands();
      const recentIdSet = new Set(recentIds);
      let selected = 0;
      const markRecent = (list) => list.map((item) => ({ ...item, recent: recentIdSet.has(item.id) }));
      const filter = (query) => {
        const q = String(query || '').trim();
        if (!q) {
          const byId = new Map(commands.map((item) => [item.id, item]));
          const recent = recentIds.map((id) => byId.get(id)).filter(Boolean);
          const seen = new Set(recent.map((item) => item.id));
          return markRecent([...recent, ...commands.filter((item) => !seen.has(item.id))].slice(0, 30));
        }
        return markRecent(filterCommandPalette(commands, query, 30));
      };
      let visible = filter('');
      const render = () => {
        if (!modal.isConnected) return;
        if (!visible.length) {
          listEl.removeAttribute('role');
          listEl.innerHTML = '<div class="command-empty" role="status">没有匹配的命令</div>';
          inputEl.setAttribute('aria-expanded', 'false');
          inputEl.removeAttribute('aria-activedescendant');
          return;
        }
        if (selected >= visible.length) selected = visible.length - 1;
        if (selected < 0) selected = 0;
        listEl.setAttribute('role', 'listbox');
        listEl.innerHTML = visible
          .map(
            (item, index) => `
          <button class="command-item ${index === selected ? 'is-selected' : ''}" type="button" role="option" id="command-option-${index}" aria-selected="${index === selected ? 'true' : 'false'}" data-command-index="${index}">
            <span class="command-title">${esc(item.title)}</span>
            <span class="command-hint">${item.recent ? '<span class="command-recent">最近</span> · ' : ''}${esc(item.hint || '')}</span>
          </button>`,
          )
          .join('');
        inputEl.setAttribute('aria-expanded', 'true');
        inputEl.setAttribute('aria-activedescendant', `command-option-${selected}`);
        listEl.querySelector('.is-selected')?.scrollIntoView({ block: 'nearest' });
      };
      const runCommand = (item) => {
        if (!item) return;
        rememberPaletteCommand(item.id);
        close({ restoreFocus: false, silent: true });
        Promise.resolve()
          .then(() => item.run())
          .catch((err) => {
            showToast({ tone: 'error', title: '命令执行失败', text: err?.message || '未知错误' });
          });
      };
      inputEl.addEventListener('input', () => {
        visible = filter(inputEl.value);
        selected = 0;
        render();
      });
      inputEl.addEventListener('keydown', (event) => {
        if (event.isComposing) return;
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          selected = visible.length ? (selected + 1) % visible.length : 0;
          render();
        } else if (event.key === 'ArrowUp') {
          event.preventDefault();
          selected = visible.length ? (selected - 1 + visible.length) % visible.length : 0;
          render();
        } else if (event.key === 'Home') {
          event.preventDefault();
          selected = 0;
          render();
        } else if (event.key === 'End') {
          event.preventDefault();
          selected = Math.max(0, visible.length - 1);
          render();
        } else if (event.key === 'Enter') {
          event.preventDefault();
          runCommand(visible[selected]);
        }
      });
      listEl.addEventListener('mousemove', (event) => {
        const button = event.target.closest('[data-command-index]');
        if (!button) return;
        const index = Number(button.dataset.commandIndex);
        if (!Number.isInteger(index) || index === selected) return;
        selected = index;
        listEl.querySelectorAll('.command-item').forEach((el, i) => {
          const active = i === selected;
          el.classList.toggle('is-selected', active);
          el.setAttribute('aria-selected', active ? 'true' : 'false');
        });
        inputEl.setAttribute('aria-activedescendant', `command-option-${selected}`);
      });
      listEl.addEventListener('click', (event) => {
        const button = event.target.closest('[data-command-index]');
        if (!button) return;
        runCommand(visible[Number(button.dataset.commandIndex)]);
      });
      render();
      inputEl.focus();
    },
  });
}

function openGithubProjectModal() {
  const projectPath = state.projectPath || state.defaultCwd || '';
  const html = `
    ${modalHeader('GitHub 工程', `当前工程：${projectNameOf(projectPath)}`)}
    <div class="modal-body">
      <div class="gh-project-toolbar gh-project-toolbar-primary">
        <label class="gh-project-search-wrap" for="gh-dashboard-search">
          <span class="gh-project-search-icon" aria-hidden="true">⌕</span>
          <input class="text-input" id="gh-dashboard-search" type="search" placeholder="搜索 PR、Issue、Actions、提交…" autocomplete="off" spellcheck="false" />
          <kbd class="gh-project-search-kbd">/</kbd>
        </label>
        <div class="gh-project-toolbar-actions">
          <label class="gh-dashboard-state-wrap"><span class="sr-only">筛选 Pull Request 和 Issue 状态</span><select class="text-input" id="gh-dashboard-state" aria-label="Pull Request 和 Issue 状态"><option value="open">开放</option><option value="closed">已关闭</option><option value="all">全部</option></select></label>
          <button class="btn btn-ghost" type="button" id="gh-dashboard-more" hidden title="加载更多 Pull Request、Issue 和 Actions 记录">加载更多</button>
          <button class="btn btn-ghost" type="button" id="gh-project-refresh" title="刷新 GitHub 数据和工作区状态">刷新</button>
          <button class="btn" type="button" id="gh-project-open" hidden>在 GitHub 打开</button>
        </div>
      </div>
      <div class="gh-project-context"><span class="gh-project-context-dot" aria-hidden="true"></span><span class="gh-project-path" title="${esc(projectPath)}">${esc(projectPath)}</span><span class="gh-project-context-sep" aria-hidden="true">·</span><span id="gh-dashboard-context">正在同步 GitHub 与本地状态</span></div>
      <div class="gh-dashboard-tabs" role="tablist" aria-label="GitHub 工程视图">
        ${GITHUB_DASHBOARD_VIEWS.map((view, index) => `<button id="gh-dashboard-tab-${view.id}" class="gh-dashboard-tab${index === 0 ? ' is-active' : ''}" type="button" role="tab" aria-selected="${index === 0 ? 'true' : 'false'}" tabindex="${index === 0 ? '0' : '-1'}" aria-controls="gh-project-body" data-gh-view="${view.id}">${view.label}</button>`).join('')}
      </div>
      <div class="form-error" id="gh-project-error" hidden></div>
      <div id="gh-project-body" role="tabpanel" aria-labelledby="gh-dashboard-tab-all"><div class="project-empty">正在读取 GitHub 工程信息…</div></div>
      <div id="git-changes-panel" hidden></div>
    </div>
    <div class="modal-foot">
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  let dashboardTabsObserver = null;
  openModal({
    html,
    onClose: () => {
      dashboardTabsObserver?.disconnect();
      dashboardTabsObserver = null;
    },
    onMount(modal) {
      const bodyEl = modal.querySelector('#gh-project-body');
      const changesEl = modal.querySelector('#git-changes-panel');
      const errorEl = modal.querySelector('#gh-project-error');
      const refreshBtn = modal.querySelector('#gh-project-refresh');
      const loadMoreBtn = modal.querySelector('#gh-dashboard-more');
      const openBtn = modal.querySelector('#gh-project-open');
      const dashboardSearchEl = modal.querySelector('#gh-dashboard-search');
      const dashboardStateEl = modal.querySelector('#gh-dashboard-state');
      const dashboardContextEl = modal.querySelector('#gh-dashboard-context');
      const dashboardTabsEl = modal.querySelector('.gh-dashboard-tabs');
      const dashboardTabs = Array.from(modal.querySelectorAll('[data-gh-view]'));
      const syncDashboardTabCue = () => {
        if (!dashboardTabsEl) return;
        const hasOverflow = dashboardTabsEl.scrollWidth > dashboardTabsEl.clientWidth + 1;
        dashboardTabsEl.classList.toggle('is-scrollable', hasOverflow);
        dashboardTabsEl.classList.toggle('is-at-start', dashboardTabsEl.scrollLeft <= 1);
        dashboardTabsEl.classList.toggle(
          'is-at-end',
          dashboardTabsEl.scrollLeft + dashboardTabsEl.clientWidth >= dashboardTabsEl.scrollWidth - 1,
        );
      };
      const revealDashboardTab = (tab) => {
        if (!tab || !dashboardTabsEl || dashboardTabsEl.scrollWidth <= dashboardTabsEl.clientWidth + 1) return;
        try {
          tab.scrollIntoView({ inline: 'nearest', block: 'nearest' });
        } catch {
          // ignore scroll failures
        }
        requestAnimationFrame(syncDashboardTabCue);
      };
      dashboardTabsEl?.addEventListener('scroll', syncDashboardTabCue, { passive: true });
      if (dashboardTabsEl && typeof ResizeObserver === 'function') {
        dashboardTabsObserver = new ResizeObserver(() => syncDashboardTabCue());
        dashboardTabsObserver.observe(dashboardTabsEl);
      }
      requestAnimationFrame(syncDashboardTabCue);
      const LIST_PAGE_SIZE = GITHUB_DASHBOARD_LIMIT.initial;
      const COMMIT_PAGE_SIZE = 8;
      let dashboardView = 'all';
      let dashboardState = 'open';
      let actionsStatus = 'all';
      let prReviewFilter = 'all';
      let issueFilter = 'all';
      let listOffsets = { prs: 0, issues: 0, runs: 0, commits: 0 };
      let commitsHasMore = false;
      let pendingFilterReload = false;
      let filterSeq = 0;
      let searchTimer = null;
      let loadMoreToken = null;
      const nextListToken = (result, fallback) => {
        const token = result?.nextCursor ?? result?.nextOffset;
        return token !== undefined && token !== null && token !== '' ? token : fallback;
      };
      let dashboardQuery = '';
      // Query text that produced the currently displayed items/cursors. Load-more
      // must always use this value so a failed filter/search reload cannot pair
      // an old GraphQL cursor with a new search query.
      let appliedQuery = '';
      let seq = 0;
      let lastData = null;
      let lastChanges = null;
      let lastStashes = [];
      let lastCommits = [];
      let commitsError = '';
      let activeChange = null;
      let diffSeq = 0;
      let commitDraft = '';
      const cancelPendingLoadMore = () => {
        if (!loadMoreToken) return;
        loadMoreToken = null;
        loadMoreBtn?.removeAttribute('aria-busy');
        renderDashboardBody();
      };
      const renderDashboardBody = () => {
        const stats = githubDashboardStats(lastData);
        const hasMoreBySection = {
          prs: githubDashboardSectionHasMore(lastData, 'prs', LIST_PAGE_SIZE, stats.prs),
          issues: githubDashboardSectionHasMore(lastData, 'issues', LIST_PAGE_SIZE, stats.issues),
          runs: githubDashboardSectionHasMore(lastData, 'runs', LIST_PAGE_SIZE, stats.runs),
        };
        const hasGithubResults = Boolean(lastData?.authenticated && lastData.github);
        const anySectionHasMore =
          hasMoreBySection.prs || hasMoreBySection.issues || hasMoreBySection.runs || commitsHasMore;
        const activeSectionHasMore =
          githubDashboardLoadMoreKinds(dashboardView, hasMoreBySection, commitsHasMore, hasGithubResults).length > 0;
        const prCountText = formatGithubDashboardCount(stats.prs, hasMoreBySection.prs);
        const issueCountText = formatGithubDashboardCount(stats.issues, hasMoreBySection.issues);
        const runCountText = formatGithubDashboardCount(stats.runs, hasMoreBySection.runs);
        const commitCountText = formatGithubDashboardCount(lastCommits.length, commitsHasMore);
        const allCountText = formatGithubDashboardCount(
          stats.prs + stats.issues + stats.runs + lastCommits.length,
          anySectionHasMore,
        );
        const tabCounts = {
          all: allCountText,
          prs: prCountText,
          issues: issueCountText,
          actions: runCountText,
          commits: commitCountText,
        };
        const normalizedPrReviewFilter = normalizeGithubPrReviewFilter(prReviewFilter);
        const normalizedIssueFilter = normalizeGithubIssueFilter(issueFilter);
        const stateLabel = githubDashboardStateLabel(dashboardState);
        for (const section of bodyEl.querySelectorAll('[data-gh-list-state-label]')) {
          section.textContent = `${stateLabel} ${section.closest('[data-gh-dashboard-section]')?.dataset.ghDashboardSection === 'issues' ? 'Issue' : 'Pull Request'}`;
        }
        bodyEl.setAttribute('aria-labelledby', `gh-dashboard-tab-${dashboardView}`);
        for (const tab of dashboardTabs) {
          const active = tab.dataset.ghView === dashboardView;
          tab.classList.toggle('is-active', active);
          tab.setAttribute('aria-selected', active ? 'true' : 'false');
          tab.tabIndex = active ? 0 : -1;
          tab.dataset.count = String(tabCounts[tab.dataset.ghView] ?? 0);
        }
        revealDashboardTab(dashboardTabs.find((tab) => tab.dataset.ghView === dashboardView));
        changesEl.hidden = !lastChanges?.isGit || dashboardView !== 'all';
        const sections = Array.from(bodyEl.querySelectorAll('[data-gh-dashboard-section]'));
        let visibleRows = 0;
        for (const section of sections) {
          const sectionName = section.dataset.ghDashboardSection;
          const viewMatches = dashboardView === 'all' || dashboardView === sectionName;
          section.hidden = !viewMatches;
          if (!viewMatches) continue;
          visibleRows += section.querySelectorAll('.gh-row').length;
          if (sectionName === 'prs') {
            const countEl = section.querySelector('.gh-count');
            if (countEl) countEl.textContent = prCountText;
          } else if (sectionName === 'issues') {
            const countEl = section.querySelector('.gh-count');
            if (countEl) countEl.textContent = issueCountText;
          } else if (sectionName === 'actions') {
            const countEl = section.querySelector('.gh-count');
            if (countEl) countEl.textContent = runCountText;
          } else if (sectionName === 'commits') {
            const countEl = section.querySelector('.gh-count');
            if (countEl) countEl.textContent = commitCountText;
          }
          const overlayEmpty = section.querySelector('[data-gh-pr-empty], [data-gh-issue-empty]');
          if (overlayEmpty) overlayEmpty.hidden = true;
        }
        const globalEmptyEl = bodyEl.querySelector('[data-gh-dashboard-empty]');
        if (globalEmptyEl) globalEmptyEl.hidden = true;
        if (loadMoreBtn) {
          if (loadMoreToken) {
            loadMoreBtn.hidden = false;
            loadMoreBtn.disabled = true;
          } else {
            loadMoreBtn.hidden = !activeSectionHasMore;
            loadMoreBtn.disabled = !activeSectionHasMore;
            if (activeSectionHasMore) {
              const viewLabel =
                dashboardView === 'prs'
                  ? 'PR'
                  : dashboardView === 'issues'
                    ? 'Issue'
                    : dashboardView === 'actions'
                      ? 'Actions'
                      : dashboardView === 'commits'
                        ? '提交记录'
                        : '';
              loadMoreBtn.textContent = `加载更多${viewLabel ? ` ${viewLabel}` : ''}`;
              loadMoreBtn.title = viewLabel
                ? `继续加载下一批 ${viewLabel}`
                : '继续加载下一批 PR、Issue、Actions 与提交';
            } else {
              loadMoreBtn.textContent = '加载更多';
              loadMoreBtn.title = '加载更多 Pull Request、Issue、Actions 与提交';
            }
          }
        }
        bodyEl.classList.toggle(
          'is-filtering',
          dashboardView !== 'all' ||
            Boolean(dashboardQuery.trim()) ||
            normalizedPrReviewFilter !== 'all' ||
            normalizedIssueFilter !== 'all',
        );
        if (dashboardContextEl) {
          const queryText = dashboardQuery.trim();
          const searchNote = queryText ? ` · 搜索「${queryText}」` : '';
          const scanNote =
            queryText && lastData?.scanLimited
              ? ` · Actions 搜索仅覆盖前 ${lastData.scanLimit || 500} 条`
              : '';
          const viewNote = dashboardView !== 'all' ? ` · 当前显示 ${visibleRows} 项` : '';
          dashboardContextEl.textContent = hasGithubResults
            ? `${prCountText} PR · ${issueCountText} Issue · ${stats.runningRuns} 运行中 · ${stats.failedRuns} 失败${actionsStatus !== 'all' ? ` · Actions ${githubActionsStatusLabel(actionsStatus)}` : ''}${normalizedPrReviewFilter !== 'all' ? ` · PR ${githubPrReviewFilterLabel(normalizedPrReviewFilter)}` : ''}${normalizedIssueFilter !== 'all' ? ` · Issue ${githubIssueFilterLabel(normalizedIssueFilter)}` : ''}${searchNote}${scanNote}${viewNote}`
            : lastData?.authenticated === false
              ? '登录 GitHub CLI 后显示完整项目数据'
              : '本地 Git 状态与提交历史';
        }
      };
      const renderChangesHtml = () =>
        lastChanges?.isGit
          ? renderGitChangesSection(lastChanges, {
              commitDraft,
              branch: lastData?.branch || null,
              stashes: lastStashes,
            })
          : '';
      const setError = (message = '') => {
        errorEl.textContent = message;
        errorEl.hidden = !message;
      };
      const openChangeDiff = async (change, staged) => {
        if (!change) return;
        activeChange = {
          path: change.path,
          both: Boolean(change.both),
          staged: Boolean(change.staged),
          unstaged: Boolean(change.unstaged),
          untracked: Boolean(change.untracked),
          status: change.status || 'modified',
          currentViewStaged: Boolean(staged),
          armed: false,
        };
        const panel = changesEl.querySelector('#git-diff-panel');
        if (!panel) return;
        const currentDiff = ++diffSeq;
        panel.hidden = false;
        panel.innerHTML = `
          <div class="gh-diff-head">
            <span class="gh-diff-title" title="${esc(change.path)}">${esc(change.path)}</span>
            <div class="gh-diff-actions">
              ${change.both ? `<button class="link-btn ${staged ? '' : 'is-active'}" type="button" data-diff-staged="0">未暂存</button><button class="link-btn ${staged ? 'is-active' : ''}" type="button" data-diff-staged="1">已暂存</button>` : ''}
              ${activeChange.unstaged || activeChange.untracked ? '<button class="link-btn" type="button" data-change-action="stage">暂存</button>' : ''}
              ${activeChange.staged ? '<button class="link-btn" type="button" data-change-action="unstage">取消暂存</button>' : ''}
              ${
                activeChange.unstaged || activeChange.untracked
                  ? `<button class="link-btn is-danger" type="button" data-change-action="discard">${
                      activeChange.untracked ? '删除文件' : activeChange.both ? '丢弃未暂存改动' : '丢弃变更'
                    }</button>`
                  : ''
              }
              <button class="link-btn" type="button" data-diff-send-context title="将当前文件 Diff 发送到 Agent 窗格">发给 Agent</button>
              <button class="link-btn" type="button" data-diff-history>历史</button>
              <button class="link-btn" type="button" data-diff-close>收起</button>
            </div>
          </div>
          <div class="gh-diff-body"><div class="project-empty">正在读取 Diff…</div></div>`;
        try {
          const data = await apiFetch(
            `/api/git/diff?path=${encodeURIComponent(projectPath)}&file=${encodeURIComponent(change.path)}&staged=${staged ? '1' : '0'}`,
          );
          if (currentDiff !== diffSeq || !modal.isConnected) return;
          const diffBody = panel.querySelector('.gh-diff-body');
          if (!diffBody) return;
          if (data.binary) {
            diffBody.innerHTML = `<div class="project-empty">${esc(data.diff || '二进制文件，无法显示文本 Diff')}</div>`;
          } else if (!data.diff) {
            diffBody.innerHTML = '<div class="project-empty">没有可显示的 Diff（文件可能未修改或已无差异）</div>';
          } else {
            activeChange.diffHash = data.diffHash;
            activeChange.diffText = data.diff || '';
            const canHunk = !activeChange.untracked && !data.truncated;
            const diffHtml = canHunk
              ? renderDiffWithHunkActions(data.diff, { action: staged ? 'unstage' : 'stage' })
              : renderDiffLines(data.diff);
            diffBody.innerHTML = `<pre class="gh-diff">${diffHtml}</pre>${data.truncated ? '<div class="gh-notice">Diff 过长，已截断显示。</div>' : ''}`;
          }
        } catch (err) {
          if (currentDiff !== diffSeq || !modal.isConnected) return;
          const diffBody = panel.querySelector('.gh-diff-body');
          if (diffBody) diffBody.innerHTML = `<div class="gh-notice is-error">${esc(err?.message || '无法读取 Diff')}</div>`;
        }
      };
      changesEl.addEventListener('input', (event) => {
        if (event.target.id === 'git-commit-message') commitDraft = event.target.value;
      });
      changesEl.addEventListener('keydown', (event) => {
        if (event.target.id !== 'git-commit-message' || event.key !== 'Enter' || event.isComposing) return;
        event.preventDefault();
        changesEl.querySelector('#git-commit-btn:not([disabled])')?.click();
      });
      changesEl.addEventListener('click', async (event) => {
        if (event.target.closest('[data-git-history]')) {
          openCommitHistoryModal(projectPath);
          return;
        }
        if (event.target.closest('[data-diff-send-context]')) {
          if (activeChange?.path) {
            openContextBridgeModal(
              [
                {
                  kind: 'diff',
                  path: activeChange.path,
                  title: `${activeChange.path}（${activeChange.currentViewStaged ? '已暂存' : '未暂存'} Diff）`,
                  content: activeChange.diffText || '',
                  meta: activeChange.untracked ? '未跟踪新文件' : activeChange.currentViewStaged ? 'git diff --cached' : 'git diff 工作区改动',
                },
              ],
              {
                instruction: '请审查这段代码变更，指出潜在问题、边界情况或改进建议；如需修改代码请直接读取并编辑对应文件。',
                title: '发送文件 Diff 到 Agent',
              },
            );
          }
          return;
        }
        if (event.target.closest('[data-diff-history]')) {
          if (activeChange?.path) openCommitHistoryModal(projectPath, { file: activeChange.path });
          return;
        }
        const stashDiffBtn = event.target.closest('[data-stash-diff]');
        if (stashDiffBtn) {
          const stash = lastStashes.find((item) => item.index === Number(stashDiffBtn.dataset.stashDiff)) || {
            index: Number(stashDiffBtn.dataset.stashDiff),
            ref: `stash@{${Number(stashDiffBtn.dataset.stashDiff)}}`,
          };
          openStashDiffModal(projectPath, stash);
          return;
        }
        const stashActionBtn = event.target.closest('[data-stash-action]');
        if (stashActionBtn) {
          const action = stashActionBtn.dataset.stashAction;
          if (action === 'drop' && stashActionBtn.dataset.armed !== '1') {
            stashActionBtn.dataset.armed = '1';
            stashActionBtn.textContent = '确认删除';
            stashActionBtn.classList.add('is-armed');
            return;
          }
          stashActionBtn.disabled = true;
          try {
            const result = await apiFetch('/api/git/stash', {
              method: 'POST',
              body: {
                path: projectPath, action, index: Number(stashActionBtn.dataset.stashIndex) || 0,
                expectedHash: lastStashes.find((item) => item.index === Number(stashActionBtn.dataset.stashIndex))?.hash,
              },
            });
            if (result?.changes) lastChanges = result.changes;
            if (Array.isArray(result?.stashes)) lastStashes = result.stashes;
            diffSeq++;
            activeChange = null;
            changesEl.innerHTML = renderChangesHtml();
            showToast({
              tone: 'success',
              title: action === 'pop' ? '已弹出 Stash' : action === 'apply' ? '已应用 Stash' : '已删除 Stash',
              text: `stash@{${stashActionBtn.dataset.stashIndex}}`,
              timeout: 2600,
            });
            await load(true);
          } catch (err) {
            stashActionBtn.disabled = false;
            if (action === 'drop') {
              stashActionBtn.dataset.armed = '';
              stashActionBtn.textContent = '删除';
              stashActionBtn.classList.remove('is-armed');
            }
            showToast({ tone: 'error', title: 'Stash 操作失败', text: err?.message || '未知错误', timeout: 4800 });
            if (err?.code === 'STASH_CHANGED') await load(true);
          }
          return;
        }
        const amendBtn = event.target.closest('#git-amend-btn');
        if (amendBtn) {
          if (amendBtn.dataset.armed !== '1') {
            amendBtn.dataset.armed = '1';
            amendBtn.textContent = '确认 Amend 上次提交';
            amendBtn.classList.add('btn-danger', 'is-armed');
            return;
          }
          const message = commitDraft.trim();
          const stagedCount = Number.isFinite(lastChanges?.counts?.staged)
            ? lastChanges.counts.staged
            : Array.isArray(lastChanges?.changes)
              ? lastChanges.changes.filter((change) => change.staged).length
              : 0;
          const inputEl = changesEl.querySelector('#git-commit-message');
          if (!message && !stagedCount) {
            showToast({
              tone: 'warning',
              title: '没有可 Amend 的内容',
              text: '请先暂存变更，或填写新的提交信息后重试。',
              timeout: 3000,
            });
            inputEl?.focus();
            return;
          }
          amendBtn.disabled = true;
          try {
            const result = await apiFetch('/api/git/amend', {
              method: 'POST',
              body: { path: projectPath, message },
            });
            commitDraft = '';
            showToast({
              tone: 'success',
              title: '已 Amend 上次提交',
              text: [result?.hash, message || '保留原提交信息'].filter(Boolean).join(' · ').slice(0, 140),
              timeout: 3000,
            });
            scheduleSessionsRefresh(300);
            await load(true);
          } catch (err) {
            amendBtn.disabled = false;
            amendBtn.dataset.armed = '';
            amendBtn.classList.remove('btn-danger', 'is-armed');
            amendBtn.textContent = 'Amend 上次提交';
            showToast({ tone: 'error', title: 'Amend 失败', text: err?.message || '未知错误' });
          }
          return;
        }
        const stashBtn = event.target.closest('#git-stash-btn');
        if (stashBtn) {
          if (stashBtn.dataset.armed !== '1') {
            stashBtn.dataset.armed = '1';
            stashBtn.textContent = '确认 Stash 全部变更';
            stashBtn.classList.add('is-armed');
            return;
          }
          stashBtn.disabled = true;
          try {
            const result = await apiFetch('/api/git/stash', {
              method: 'POST',
              body: {
                path: projectPath,
                action: 'push',
                message: commitDraft.trim(),
                includeUntracked: true,
              },
            });
            if (result?.changes) lastChanges = result.changes;
            if (Array.isArray(result?.stashes)) lastStashes = result.stashes;
            commitDraft = '';
            diffSeq++;
            activeChange = null;
            changesEl.innerHTML = renderChangesHtml();
            showToast({ tone: 'success', title: '已收进 Stash', text: lastStashes[0]?.ref || '', timeout: 2800 });
            scheduleSessionsRefresh(300);
            await load(true);
          } catch (err) {
            stashBtn.disabled = false;
            stashBtn.dataset.armed = '';
            stashBtn.textContent = 'Stash 变更';
            stashBtn.classList.remove('is-armed');
            showToast({ tone: 'error', title: 'Stash 失败', text: err?.message || '未知错误' });
          }
          return;
        }
        const stageAllBtn = event.target.closest('[data-git-stage-all]');
        if (stageAllBtn) {
          stageAllBtn.disabled = true;
          try {
            const result = await apiFetch('/api/git/stage-all', {
              method: 'POST',
              body: { path: projectPath },
            });
            if (result?.changes) {
              lastChanges = result.changes;
              diffSeq++;
              activeChange = null;
              changesEl.innerHTML = renderChangesHtml();
            }
            showToast({ tone: 'success', title: '已暂存全部变更', timeout: 2400 });
          } catch (err) {
            stageAllBtn.disabled = false;
            showToast({ tone: 'error', title: '暂存失败', text: err?.message || '未知错误' });
          }
          return;
        }
        const commitBtn = event.target.closest('#git-commit-btn');
        if (commitBtn) {
          const message = commitDraft.trim();
          const inputEl = changesEl.querySelector('#git-commit-message');
          if (!message) {
            showToast({ tone: 'warning', title: '请输入提交信息', timeout: 2200 });
            inputEl?.focus();
            return;
          }
          commitBtn.disabled = true;
          try {
            const result = await apiFetch('/api/git/commit', {
              method: 'POST',
              body: { path: projectPath, message },
            });
            commitDraft = '';
            showToast({
              tone: 'success',
              title: '已提交',
              text: [result?.hash, message].filter(Boolean).join(' · ').slice(0, 140),
              timeout: 3000,
            });
            scheduleSessionsRefresh(300);
            await load(true);
          } catch (err) {
            commitBtn.disabled = false;
            showToast({ tone: 'error', title: '提交失败', text: err?.message || '未知错误' });
          }
          return;
        }
        const pushBtn = event.target.closest('#git-push-btn');
        if (pushBtn) {
          pushBtn.disabled = true;
          try {
            const result = await apiFetch('/api/git/push', {
              method: 'POST',
              body: { path: projectPath },
              timeoutMs: 90000,
            });
            showToast({
              tone: 'success',
              title: '推送成功',
              text: result?.upstreamSet
                ? `${result.branch || '当前分支'} · 已自动设置上游 origin/${result.branch || ''}`
                : lastData?.branch?.name || '',
              timeout: 3200,
            });
            scheduleSessionsRefresh(300);
            await load(true);
          } catch (err) {
            pushBtn.disabled = false;
            showToast({ tone: 'error', title: '推送失败', text: err?.message || '未知错误', timeout: 4800 });
          }
          return;
        }
        const hunkBtn = event.target.closest('[data-hunk-action]');
        if (hunkBtn && activeChange) {
          const action = hunkBtn.dataset.hunkAction;
          const snapshot = { ...activeChange };
          const viewStaged = Boolean(snapshot.currentViewStaged);
          hunkBtn.disabled = true;
          try {
            const result = await apiFetch('/api/git/hunk', {
              method: 'POST',
              body: {
                path: projectPath,
                file: snapshot.path,
                hunkIndex: Number(hunkBtn.dataset.hunkIndex),
                expectedDiffHash: snapshot.diffHash,
                reverse: action === 'unstage',
              },
            });
            if (result?.changes) lastChanges = result.changes;
            diffSeq++;
            const updated = Array.isArray(lastChanges?.changes)
              ? lastChanges.changes.find((change) => change.path === snapshot.path)
              : null;
            if (updated) {
              snapshot.both = Boolean(updated.staged && updated.unstaged);
              snapshot.staged = Boolean(updated.staged);
              snapshot.unstaged = Boolean(updated.unstaged);
              snapshot.untracked = Boolean(updated.untracked);
              snapshot.status = updated.status || snapshot.status;
            }
            changesEl.innerHTML = renderChangesHtml();
            showToast({
              tone: 'success',
              title: action === 'unstage' ? '已取消暂存该块' : '已暂存该块',
              text: snapshot.path,
              timeout: 2400,
            });
            if (Array.isArray(lastChanges?.changes) && lastChanges.changes.some((change) => change.path === snapshot.path)) {
              openChangeDiff(snapshot, viewStaged);
            } else {
              activeChange = null;
            }
          } catch (err) {
            hunkBtn.disabled = false;
            if (err?.code === 'DIFF_CHANGED' && activeChange?.path === snapshot.path) openChangeDiff(snapshot, viewStaged);
            showToast({ tone: 'error', title: 'Hunk 操作失败', text: err?.message || '未知错误', timeout: 4800 });
          }
          return;
        }
        const fileBtn = event.target.closest('[data-change-path]');
        if (fileBtn) {
          const changePath = fileBtn.dataset.changePath;
          const change = Array.isArray(lastChanges?.changes)
            ? lastChanges.changes.find((item) => item.path === changePath)
            : null;
          openChangeDiff(
            change || { path: changePath, both: fileBtn.dataset.changeBoth === '1' },
            fileBtn.dataset.changeStaged === '1',
          );
          return;
        }
        const actionBtn = event.target.closest('[data-change-action]');
        if (actionBtn && activeChange) {
          const action = actionBtn.dataset.changeAction;
          if (action === 'discard' && !activeChange.armed) {
            activeChange.armed = true;
            actionBtn.textContent = activeChange.untracked ? '确认删除' : '确认丢弃';
            actionBtn.classList.add('is-armed');
            return;
          }
          const targetPath = activeChange.path;
          const endpoint = action === 'stage' ? '/api/git/stage' : action === 'unstage' ? '/api/git/unstage' : '/api/git/discard';
          actionBtn.disabled = true;
          try {
            const result = await apiFetch(endpoint, {
              method: 'POST',
              body: { path: projectPath, file: targetPath },
            });
            if (result?.changes) {
              lastChanges = result.changes;
              diffSeq++;
              activeChange = null;
              changesEl.innerHTML = renderChangesHtml();
            }
            showToast({
              tone: 'success',
              title: action === 'stage' ? '已暂存' : action === 'unstage' ? '已取消暂存' : '已丢弃',
              text: targetPath,
              timeout: 2600,
            });
          } catch (err) {
            actionBtn.disabled = false;
            showToast({ tone: 'error', title: 'Git 操作失败', text: err?.message || '未知错误' });
          }
          return;
        }
        const closeBtn = event.target.closest('[data-diff-close]');
        if (closeBtn) {
          diffSeq++;
          activeChange = null;
          const panel = changesEl.querySelector('#git-diff-panel');
          if (panel) {
            panel.hidden = true;
            panel.innerHTML = '';
          }
          return;
        }
        const stagedBtn = event.target.closest('[data-diff-staged]');
        if (stagedBtn && activeChange) {
          const snapshot = { ...activeChange };
          openChangeDiff(snapshot, stagedBtn.dataset.diffStaged === '1');
        }
      });
      const load = async (refresh = false) => {
        const current = ++seq;
        filterSeq += 1;
        refreshBtn.disabled = true;
        setError('');
        if (!lastData) bodyEl.innerHTML = '<div class="project-empty">正在读取 GitHub 工程信息…</div>';
        const [projectResult, changesResult, commitsResult, stashesResult] = await Promise.allSettled([
          apiFetch(`/api/github/project?path=${encodeURIComponent(projectPath)}&limit=${LIST_PAGE_SIZE}&state=${dashboardState}&runStatus=${actionsStatus}&probe=1${refresh ? '&refresh=1' : ''}`),
          apiFetch(`/api/git/changes?path=${encodeURIComponent(projectPath)}`),
          apiFetch(`/api/git/commits?path=${encodeURIComponent(projectPath)}&limit=${COMMIT_PAGE_SIZE}`),
          apiFetch(`/api/git/stashes?path=${encodeURIComponent(projectPath)}`),
        ]);
        if (current !== seq || !modal.isConnected) return 'stale';
        let outcome = 'error';
        try {
          if (commitsResult.status === 'fulfilled') {
            lastCommits = Array.isArray(commitsResult.value?.commits) ? commitsResult.value.commits : [];
            commitsHasMore = Boolean(commitsResult.value?.hasMore);
            commitsError = '';
          } else {
            lastCommits = [];
            commitsHasMore = false;
            commitsError = commitsResult.reason?.message || '读取提交历史失败';
          }
          lastStashes =
            stashesResult.status === 'fulfilled' && Array.isArray(stashesResult.value?.stashes)
              ? stashesResult.value.stashes
              : [];
          if (projectResult.status === 'fulfilled') {
            lastData = projectResult.value;
            appliedQuery = '';
            const initialCursors = lastData.cursors && typeof lastData.cursors === 'object' ? lastData.cursors : {};
            listOffsets = {
              prs: initialCursors.prs || (Array.isArray(lastData.prs) ? lastData.prs.length : 0),
              issues: initialCursors.issues || (Array.isArray(lastData.issues) ? lastData.issues.length : 0),
              runs: initialCursors.runs || (Array.isArray(lastData.runs) ? lastData.runs.length : 0),
              commits: nextListToken(commitsResult.value, lastCommits.length),
            };
            openBtn.hidden = !(lastData?.github && lastData?.repo?.url);
            bodyEl.innerHTML = renderGithubProjectData(lastData, {
              commits: lastCommits,
              commitsError,
              actionsStatus,
              prReviewFilter,
              issueFilter,
              dashboardState,
              dashboardLimit: LIST_PAGE_SIZE,
              searchQuery: '',
              commitsHasMore,
            });
            renderDashboardBody();
            outcome = 'ok';
            if (pendingFilterReload) {
              pendingFilterReload = false;
              reloadFilteredLists();
            }
          } else {
            const message = projectResult.reason?.message || '无法读取 GitHub 工程信息';
            if (!lastData) {
              openBtn.hidden = true;
              bodyEl.innerHTML = '';
            }
            setError(message);
          }
          if (changesResult.status === 'fulfilled') {
            lastChanges = changesResult.value;
            changesEl.hidden = !lastChanges?.isGit || dashboardView !== 'all';
            changesEl.innerHTML = renderChangesHtml();
            diffSeq++;
            activeChange = null;
          } else {
            lastChanges = null;
            changesEl.hidden = dashboardView !== 'all';
            changesEl.innerHTML = `<div class="gh-section"><div class="gh-section-head"><span>工作区变更</span></div><div class="gh-notice is-error">${esc(changesResult.reason?.message || '无法读取 Git 变更')}</div></div>`;
          }
        } finally {
          if (current === seq && modal.isConnected) refreshBtn.disabled = false;
        }
        return outcome;
      };
      const reloadFilteredLists = async ({ refresh = false } = {}) => {
        if (!lastData) {
          pendingFilterReload = true;
          return 'ok';
        }
        if (!lastData.isGit) return 'ok';
        const githubAvailable = Boolean(lastData.github);
        pendingFilterReload = false;
        cancelPendingLoadMore();
        seq += 1;
        const current = ++filterSeq;
        refreshBtn.disabled = true;
        const queryText = dashboardQuery.trim();
        const listParams = (kind) => {
          const params = new URLSearchParams({
            path: projectPath,
            kind,
            limit: String(LIST_PAGE_SIZE),
            offset: '0',
            state: dashboardState,
            runStatus: actionsStatus,
            search: queryText,
          });
          if (kind === 'prs') params.set('filter', normalizeGithubPrReviewFilter(prReviewFilter));
          if (kind === 'issues') params.set('filter', normalizeGithubIssueFilter(issueFilter));
          if (refresh) params.set('refresh', '1');
          return params;
        };
        const commitParams = new URLSearchParams({
          path: projectPath,
          limit: String(COMMIT_PAGE_SIZE),
          offset: '0',
        });
        if (queryText) commitParams.set('search', queryText);
        const results = await Promise.allSettled([
          ...(githubAvailable
            ? [
                apiFetch(`/api/github/list?${listParams('prs')}`),
                apiFetch(`/api/github/list?${listParams('issues')}`),
                apiFetch(`/api/github/list?${listParams('runs')}`),
              ]
            : []),
          apiFetch(`/api/git/commits?${commitParams.toString()}`),
        ]);
        if (current !== filterSeq || !modal.isConnected) return 'stale';
        const failure = results.find((result) => result.status === 'rejected');
        if (failure) {
          // Revert the search box/query to the last successfully applied query so
          // subsequent "load more" calls never mix old cursors with new text.
          clearTimeout(searchTimer);
          searchTimer = null;
          dashboardQuery = appliedQuery;
          if (dashboardSearchEl) dashboardSearchEl.value = appliedQuery;
          setError(`${failure.reason?.message || '刷新列表失败'}（已保留上次成功的结果）`);
          refreshBtn.disabled = false;
          renderDashboardBody();
          return 'error';
        }
        const values = results.map((result) => result.value);
        const prResult = githubAvailable ? values[0] : null;
        const issueResult = githubAvailable ? values[1] : null;
        const runResult = githubAvailable ? values[2] : null;
        const commitResult = values[values.length - 1];
        const prs = Array.isArray(prResult?.items) ? prResult.items : [];
        const issues = Array.isArray(issueResult?.items) ? issueResult.items : [];
        const runs = Array.isArray(runResult?.items) ? runResult.items : [];
        const commitList = Array.isArray(commitResult.commits) ? commitResult.commits : [];
        lastData = githubAvailable
          ? {
              ...lastData,
              prs,
              issues,
              runs,
              hasMore: {
                prs: Boolean(prResult.hasMore),
                issues: Boolean(issueResult.hasMore),
                runs: Boolean(runResult.hasMore),
              },
              scanLimited: Boolean(runResult.scanLimited),
              scanLimit: Number.isFinite(runResult.scanLimit) ? runResult.scanLimit : 500,
            }
          : { ...lastData };
        listOffsets = githubAvailable
          ? {
              prs: nextListToken(prResult, prs.length),
              issues: nextListToken(issueResult, issues.length),
              runs: nextListToken(runResult, runs.length),
              commits: nextListToken(commitResult, commitList.length),
            }
          : {
              ...listOffsets,
              commits: nextListToken(commitResult, commitList.length),
            };
        commitsHasMore = Boolean(commitResult.hasMore);
        lastCommits = commitList;
        commitsError = '';
        appliedQuery = queryText;
        bodyEl.innerHTML = renderGithubProjectData(lastData, {
          commits: lastCommits,
          commitsError,
          actionsStatus,
          prReviewFilter,
          issueFilter,
          dashboardState,
          dashboardLimit: LIST_PAGE_SIZE,
          searchQuery: queryText,
          commitsHasMore,
        });
        renderDashboardBody();
        setError('');
        refreshBtn.disabled = false;
        return 'ok';
      };
      const scheduleFilteredReload = (delay = 250) => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
          searchTimer = null;
          reloadFilteredLists();
        }, delay);
      };
      dashboardSearchEl.addEventListener('input', () => {
        dashboardQuery = dashboardSearchEl.value;
        scheduleFilteredReload();
      });
      const sectionHasMoreFor = (kind) =>
        kind === 'commits'
          ? commitsHasMore
          : githubDashboardSectionHasMore(
              lastData,
              kind,
              LIST_PAGE_SIZE,
              Array.isArray(lastData?.[kind]) ? lastData[kind].length : 0,
            );
      dashboardStateEl.addEventListener('change', async () => {
        const previousState = dashboardState;
        const nextState = normalizeGithubDashboardState(dashboardStateEl.value);
        if (nextState === previousState) {
          dashboardStateEl.value = previousState;
          return;
        }
        cancelPendingLoadMore();
        dashboardState = nextState;
        dashboardStateEl.value = nextState;
        const outcome = await reloadFilteredLists();
        if (!modal.isConnected || outcome === 'stale') return;
        if (outcome === 'error') {
          dashboardState = previousState;
          dashboardStateEl.value = previousState;
          renderDashboardBody();
          dashboardStateEl.focus({ preventScroll: true });
        }
      });
      loadMoreBtn?.addEventListener('click', async () => {
        if (loadMoreToken || refreshBtn.disabled || !lastData) return;
        if (dashboardQuery.trim() !== appliedQuery) {
          clearTimeout(searchTimer);
          scheduleFilteredReload(0);
          return;
        }
        const view = dashboardView;
        const kinds = githubDashboardLoadMoreKinds(
          view,
          {
            prs: sectionHasMoreFor('prs'),
            issues: sectionHasMoreFor('issues'),
            runs: sectionHasMoreFor('runs'),
          },
          commitsHasMore,
          Boolean(lastData.authenticated && lastData.github),
        );
        if (!kinds.length) return;
        const token = { kinds };
        loadMoreToken = token;
        loadMoreBtn.hidden = false;
        loadMoreBtn.disabled = true;
        loadMoreBtn.setAttribute('aria-busy', 'true');
        const viewLabel =
          view === 'prs' ? 'PR' : view === 'issues' ? 'Issue' : view === 'actions' ? 'Actions' : view === 'commits' ? '提交记录' : '';
        loadMoreBtn.textContent = `正在加载${viewLabel ? ` ${viewLabel}` : ''}…`;
        // Load-more always matches the query that produced the current cursors.
        const queryText = appliedQuery;
        const requests = kinds.map((kind) => {
          if (kind === 'commits') {
            const params = new URLSearchParams({
              path: projectPath,
              limit: String(COMMIT_PAGE_SIZE),
              offset: String(listOffsets.commits || 0),
            });
            if (queryText) params.set('search', queryText);
            return apiFetch(`/api/git/commits?${params.toString()}`);
          }
          const params = new URLSearchParams({
            path: projectPath,
            kind,
            limit: String(LIST_PAGE_SIZE),
            state: dashboardState,
            runStatus: actionsStatus,
            search: queryText,
          });
          const listToken = listOffsets[kind];
          if (typeof listToken === 'string' && listToken) params.set('cursor', listToken);
          else params.set('offset', String(listToken || 0));
          if (kind === 'prs') params.set('filter', normalizeGithubPrReviewFilter(prReviewFilter));
          if (kind === 'issues') params.set('filter', normalizeGithubIssueFilter(issueFilter));
          return apiFetch(`/api/github/list?${params.toString()}`);
        });
        const results = await Promise.allSettled(requests);
        if (!modal.isConnected || loadMoreToken !== token) return;
        loadMoreToken = null;
        loadMoreBtn.removeAttribute('aria-busy');
        const failure = results.find((result) => result.status === 'rejected');
        if (failure) {
          setError(failure.reason?.message || '加载更多失败');
          renderDashboardBody();
          refreshBtn.focus({ preventScroll: true });
          return;
        }
        const nextData = {
          ...lastData,
          prs: Array.isArray(lastData.prs) ? lastData.prs.slice() : [],
          issues: Array.isArray(lastData.issues) ? lastData.issues.slice() : [],
          runs: Array.isArray(lastData.runs) ? lastData.runs.slice() : [],
          hasMore: { ...(lastData.hasMore || {}) },
        };
        const nextOffsets = { ...listOffsets };
        let nextCommits = lastCommits.slice();
        let nextCommitsHasMore = commitsHasMore;
        let nextScanLimited = Boolean(lastData.scanLimited);
        let nextScanLimit = Number.isFinite(lastData.scanLimit) ? lastData.scanLimit : 500;
        results.forEach((result, index) => {
          const kind = kinds[index];
          const value = result.value;
          if (kind === 'commits') {
            const commits = Array.isArray(value.commits) ? value.commits : [];
            nextCommits = nextCommits.concat(commits);
            nextCommitsHasMore = Boolean(value.hasMore);
            nextOffsets.commits = nextListToken(value, nextCommits.length);
          } else {
            const items = Array.isArray(value.items) ? value.items : [];
            nextData[kind] = nextData[kind].concat(items);
            nextData.hasMore[kind] = Boolean(value.hasMore);
            nextOffsets[kind] = nextListToken(value, nextData[kind].length);
            if (kind === 'runs' && value.scanLimited) nextScanLimited = true;
            if (kind === 'runs' && Number.isFinite(value.scanLimit)) nextScanLimit = value.scanLimit;
          }
        });
        lastData = { ...nextData, scanLimited: nextScanLimited, scanLimit: nextScanLimit };
        lastCommits = nextCommits;
        commitsHasMore = nextCommitsHasMore;
        listOffsets = nextOffsets;
        bodyEl.innerHTML = renderGithubProjectData(lastData, {
          commits: lastCommits,
          commitsError,
          actionsStatus,
          prReviewFilter,
          issueFilter,
          dashboardState,
          dashboardLimit: LIST_PAGE_SIZE,
          searchQuery: queryText,
          commitsHasMore,
        });
        renderDashboardBody();
        setError('');
        (loadMoreBtn.hidden ? refreshBtn : loadMoreBtn).focus({ preventScroll: true });
      });
      bodyEl.addEventListener('change', async (event) => {
        const issueFilterSelect = event.target.closest('#gh-issue-filter');
        if (issueFilterSelect) {
          const previousFilter = issueFilter;
          const nextFilter = normalizeGithubIssueFilter(issueFilterSelect.value);
          if (nextFilter === previousFilter) {
            issueFilterSelect.value = previousFilter;
            return;
          }
          cancelPendingLoadMore();
          issueFilter = nextFilter;
          issueFilterSelect.value = nextFilter;
          const outcome = await reloadFilteredLists();
          if (!modal.isConnected || outcome === 'stale') return;
          if (outcome === 'error') {
            issueFilter = previousFilter;
            issueFilterSelect.value = previousFilter;
            renderDashboardBody();
          } else {
            bodyEl.querySelector('#gh-issue-filter')?.focus({ preventScroll: true });
          }
          return;
        }
        const prFilterSelect = event.target.closest('#gh-pr-review-filter');
        if (prFilterSelect) {
          const previousFilter = prReviewFilter;
          const nextFilter = normalizeGithubPrReviewFilter(prFilterSelect.value);
          if (nextFilter === previousFilter) {
            prFilterSelect.value = previousFilter;
            return;
          }
          cancelPendingLoadMore();
          prReviewFilter = nextFilter;
          prFilterSelect.value = nextFilter;
          const outcome = await reloadFilteredLists();
          if (!modal.isConnected || outcome === 'stale') return;
          if (outcome === 'error') {
            prReviewFilter = previousFilter;
            prFilterSelect.value = previousFilter;
            renderDashboardBody();
          } else {
            bodyEl.querySelector('#gh-pr-review-filter')?.focus({ preventScroll: true });
          }
          return;
        }
        const statusSelect = event.target.closest('#gh-actions-status');
        if (!statusSelect) return;
        const previousStatus = actionsStatus;
        const nextStatus = normalizeGithubActionsStatus(statusSelect.value);
        if (nextStatus === previousStatus) {
          statusSelect.value = previousStatus;
          return;
        }
        cancelPendingLoadMore();
        actionsStatus = nextStatus;
        statusSelect.value = nextStatus;
        const outcome = await reloadFilteredLists();
        if (!modal.isConnected || outcome === 'stale') return;
        if (outcome === 'error') {
          actionsStatus = previousStatus;
          renderDashboardBody();
          const restoredSelect = bodyEl.querySelector('#gh-actions-status');
          if (restoredSelect) {
            restoredSelect.value = previousStatus;
            restoredSelect.focus({ preventScroll: true });
          }
          return;
        }
        bodyEl.querySelector('#gh-actions-status')?.focus({ preventScroll: true });
      });
      dashboardTabs.forEach((tab) => {
        tab.addEventListener('click', () => {
          dashboardView = normalizeGithubDashboardView(tab.dataset.ghView);
          renderDashboardBody();
        });
        tab.addEventListener('keydown', (event) => {
          const next = moveGithubDashboardView(tab.dataset.ghView, event.key);
          if (next === tab.dataset.ghView) return;
          event.preventDefault();
          dashboardView = next;
          renderDashboardBody();
          const nextTab = dashboardTabs.find((item) => item.dataset.ghView === next);
          revealDashboardTab(nextTab);
          nextTab?.focus();
        });
      });
      modal.addEventListener('keydown', (event) => {
        if (event.key === '/' && !event.isComposing && !event.ctrlKey && !event.metaKey && !event.altKey) {
          const target = event.target;
          if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target?.isContentEditable) return;
          event.preventDefault();
          dashboardSearchEl.focus();
        }
        if (event.key === 'Escape' && document.activeElement === dashboardSearchEl && dashboardSearchEl.value) {
          event.stopPropagation();
          clearTimeout(searchTimer);
          searchTimer = null;
          dashboardSearchEl.value = '';
          dashboardQuery = '';
          reloadFilteredLists();
        }
      });
      refreshBtn.addEventListener('click', async () => {
        const outcome = await load(true);
        if (!modal.isConnected || outcome !== 'ok') return;
        if (
          dashboardQuery.trim() ||
          normalizeGithubPrReviewFilter(prReviewFilter) !== 'all' ||
          normalizeGithubIssueFilter(issueFilter) !== 'all'
        ) {
          await reloadFilteredLists({ refresh: true });
        }
      });
      openBtn.addEventListener('click', () => {
        const repoUrl = lastData?.repo?.url;
        if (repoUrl && /^https:\/\//i.test(repoUrl)) openExternal(repoUrl);
      });
      bodyEl.addEventListener('click', (event) => {
        const statTarget = event.target.closest('[data-gh-stat-target]');
        if (statTarget) {
          const target = statTarget.dataset.ghStatTarget;
          if (target === 'workspace') {
            dashboardView = 'all';
            renderDashboardBody();
            requestAnimationFrame(() => changesEl.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' }));
            return;
          }
          dashboardView = normalizeGithubDashboardView(target);
          renderDashboardBody();
          requestAnimationFrame(() => bodyEl.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' }));
          return;
        }
        if (event.target.closest('[data-git-history]')) {
          openCommitHistoryModal(projectPath);
          return;
        }
        const commitRow = event.target.closest('[data-commit-hash]');
        if (commitRow) {
          openCommitDetailModal(projectPath, commitRow.dataset.commitHash);
          return;
        }
        if (event.target.closest('[data-branch-manage]')) {
          closeModal({ restoreFocus: false, silent: true });
          openBranchesModal(projectPath);
          return;
        }
        if (event.target.closest('[data-pr-create]')) {
          openCreatePrModal(projectPath, lastData);
          return;
        }
        if (event.target.closest('[data-issue-create]')) {
          closeModal({ restoreFocus: false, silent: true });
          openCreateIssueModal(projectPath);
          return;
        }
        const prRow = event.target.closest('[data-pr-number]');
        if (prRow) {
          openPullRequestModal(projectPath, Number(prRow.dataset.prNumber));
          return;
        }
        const issueRow = event.target.closest('[data-issue-number]');
        if (issueRow) {
          openIssueModal(projectPath, Number(issueRow.dataset.issueNumber));
          return;
        }
        const runRow = event.target.closest('[data-run-id]');
        if (runRow && runRow.dataset.runId) {
          openWorkflowRunModal(projectPath, runRow.dataset.runId);
          return;
        }
        const row = event.target.closest('[data-open-url]');
        if (!row) return;
        const target = row.dataset.openUrl;
        if (target && /^https:\/\//i.test(target)) openExternal(target);
      });
      load(false);
    },
  });
}

function commitRowsHtml(commits) {
  return (Array.isArray(commits) ? commits : [])
    .map(
      (commit) => `
      <button class="gh-row" type="button" data-commit-hash="${esc(commit.hash)}" title="${esc(commit.hash)}">
        <span class="gh-row-dot is-commit">●</span>
        <span class="gh-row-main">
          <span class="gh-row-title">${esc(commit.subject || '(无提交说明)')}${(commit.refs || []).slice(0, 3).map((ref) => `<span class="gh-label">${esc(ref)}</span>`).join('')}</span>
          <span class="gh-row-sub">${esc(commit.shortHash || String(commit.hash || '').slice(0, 7))}${commit.author ? ` · ${esc(commit.author)}` : ''}${commit.date ? ` · ${esc(formatRelativeTime(commit.date))}` : ''}</span>
        </span>
        <span class="gh-row-arrow">›</span>
      </button>`,
    )
    .join('');
}

function openCommitHistoryModal(projectPath, { file = '' } = {}) {
  const subtitle = file ? `文件：${file}` : `工程：${projectNameOf(projectPath)}`;
  const pathLabel = file ? `${projectPath} · ${file}` : projectPath;
  const html = `
    ${modalHeader('提交历史', subtitle)}
    <div class="modal-body">
      <div class="gh-project-toolbar">
        <div class="gh-project-path" title="${esc(pathLabel)}">${esc(pathLabel)}</div>
        <div class="gh-project-toolbar-actions">
          ${file ? '<button class="btn btn-ghost btn-mini" type="button" id="commit-history-all">全部提交</button>' : ''}
          <button class="btn btn-ghost btn-mini" type="button" id="commit-history-refresh">刷新</button>
        </div>
      </div>
      <div class="commit-filters">
        <input class="text-input" id="commit-filter-branch" type="text" placeholder="分支 / ref（如 main、origin/main）" autocomplete="off" spellcheck="false" />
        <input class="text-input" id="commit-filter-author" type="text" placeholder="作者（姓名或邮箱）" autocomplete="off" spellcheck="false" />
        <label class="commit-date-filter"><span>从</span><input class="text-input" id="commit-filter-since" type="date" /></label>
        <label class="commit-date-filter"><span>到</span><input class="text-input" id="commit-filter-until" type="date" /></label>
        <div class="commit-filter-actions">
          <button class="btn btn-primary btn-mini" type="button" id="commit-filter-apply">应用筛选</button>
          <button class="btn btn-ghost btn-mini" type="button" id="commit-filter-clear">清空</button>
        </div>
      </div>
      <div id="commit-history-list"><div class="project-empty">正在读取提交历史…</div></div>
      <div class="commit-filter-actions"><button class="btn btn-ghost btn-mini" type="button" id="commit-history-more" hidden>加载更多提交</button></div>
    </div>
    <div class="modal-foot">
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    onMount(modal) {
      const listEl = modal.querySelector('#commit-history-list');
      const refreshBtn = modal.querySelector('#commit-history-refresh');
      const branchEl = modal.querySelector('#commit-filter-branch');
      const authorEl = modal.querySelector('#commit-filter-author');
      const sinceEl = modal.querySelector('#commit-filter-since');
      const untilEl = modal.querySelector('#commit-filter-until');
      const applyBtn = modal.querySelector('#commit-filter-apply');
      const clearBtn = modal.querySelector('#commit-filter-clear');
      const moreBtn = modal.querySelector('#commit-history-more');
      let seq = 0;
      let loadedCommits = [];
      let nextOffset = 0;
      let hasMore = false;
      let emptyText = '没有提交记录';
      let lastParams = null;
      const renderLoaded = () => {
        listEl.innerHTML = loadedCommits.length
          ? `<div class="gh-list">${commitRowsHtml(loadedCommits)}</div>`
          : `<div class="project-empty">${esc(emptyText)}</div>`;
        moreBtn.hidden = !hasMore;
        moreBtn.disabled = false;
        moreBtn.textContent = '加载更多提交';
      };
      const buildParams = () => {
        const params = new URLSearchParams({ path: projectPath, limit: '30' });
        if (file) params.set('file', file);
        if (branchEl.value.trim()) params.set('branch', branchEl.value.trim());
        if (authorEl.value.trim()) params.set('author', authorEl.value.trim());
        // <input type="date"> yields YYYY-MM-DD; git would otherwise anchor a
        // bare date to the current time of day instead of the day boundary.
        if (sinceEl.value) params.set('since', `${sinceEl.value}T00:00:00`);
        if (untilEl.value) params.set('until', `${untilEl.value}T23:59:59`);
        return params;
      };
      const load = async () => {
        const current = ++seq;
        refreshBtn.disabled = true;
        applyBtn.disabled = true;
        moreBtn.disabled = true;
        listEl.innerHTML = '<div class="project-empty">正在读取提交历史…</div>';
        try {
          const params = buildParams();
          lastParams = params;
          const data = await apiFetch(`/api/git/commits?${params.toString()}`);
          if (current !== seq || !modal.isConnected) return;
          if (!data?.isGit) {
            loadedCommits = [];
            hasMore = false;
            nextOffset = 0;
            emptyText = '当前工程不是 Git 仓库';
            renderLoaded();
            return;
          }
          loadedCommits = Array.isArray(data.commits) ? data.commits : [];
          hasMore = Boolean(data.hasMore);
          nextOffset = Number.isFinite(data.nextOffset) ? data.nextOffset : loadedCommits.length;
          emptyText = data.empty ? '仓库还没有提交' : '没有提交记录';
          renderLoaded();
        } catch (err) {
          if (current === seq && modal.isConnected) {
            loadedCommits = [];
            hasMore = false;
            moreBtn.hidden = true;
            listEl.innerHTML = `<div class="form-error">${esc(err?.message || '读取提交历史失败')}</div>`;
          }
        } finally {
          if (current === seq && modal.isConnected) {
            refreshBtn.disabled = false;
            applyBtn.disabled = false;
            moreBtn.disabled = false;
          }
        }
      };
      const loadMore = async () => {
        if (!hasMore || moreBtn.disabled || !lastParams) return;
        const current = seq;
        const params = new URLSearchParams(lastParams);
        params.set('offset', String(nextOffset));
        moreBtn.disabled = true;
        moreBtn.textContent = '正在加载…';
        try {
          const data = await apiFetch(`/api/git/commits?${params.toString()}`);
          if (current !== seq || !modal.isConnected) return;
          if (!data?.isGit) return;
          const more = Array.isArray(data.commits) ? data.commits : [];
          loadedCommits = loadedCommits.concat(more);
          hasMore = Boolean(data.hasMore);
          nextOffset = Number.isFinite(data.nextOffset) ? data.nextOffset : loadedCommits.length;
          renderLoaded();
          if (!moreBtn.hidden) moreBtn.focus({ preventScroll: true });
        } catch (err) {
          if (current === seq && modal.isConnected) {
            moreBtn.disabled = false;
            moreBtn.textContent = '加载更多提交';
            showToast({ tone: 'error', title: '读取提交历史失败', text: err?.message || '无法加载更多提交' });
          }
        } finally {
          if (current === seq && modal.isConnected && moreBtn.disabled) moreBtn.disabled = false;
        }
      };
      listEl.addEventListener('click', (event) => {
        const row = event.target.closest('[data-commit-hash]');
        if (row) openCommitDetailModal(projectPath, row.dataset.commitHash);
      });
      refreshBtn.addEventListener('click', load);
      applyBtn.addEventListener('click', load);
      moreBtn.addEventListener('click', loadMore);
      clearBtn.addEventListener('click', () => {
        branchEl.value = '';
        authorEl.value = '';
        sinceEl.value = '';
        untilEl.value = '';
        load();
      });
      for (const input of [branchEl, authorEl, sinceEl, untilEl]) {
        input.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            load();
          }
        });
      }
      modal.querySelector('#commit-history-all')?.addEventListener('click', () => openCommitHistoryModal(projectPath));
      load();
    },
  });
}

function openCommitDetailModal(projectPath, hash) {
  const html = `
    ${modalHeader('提交详情', String(hash || '').slice(0, 12))}
    <div class="modal-body" id="commit-detail-body"><div class="project-empty">正在读取提交详情…</div></div>
    <div class="modal-foot">
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    onMount(modal) {
      const bodyEl = modal.querySelector('#commit-detail-body');
      const load = async () => {
        bodyEl.innerHTML = '<div class="project-empty">正在读取提交详情…</div>';
        try {
          const data = await apiFetch(
            `/api/git/commit?path=${encodeURIComponent(projectPath)}&hash=${encodeURIComponent(hash)}`,
          );
          if (!modal.isConnected) return;
          const commit = data.commit || {};
          const files = Array.isArray(data.files) ? data.files : [];
          const filesHtml = files.length
            ? `<details class="pr-files" open><summary>变更文件（${files.length}）</summary><ul>${files
                .map(
                  (file) =>
                    `<li><code>${esc(file.path)}</code> <span class="gh-meta-sub">${
                      file.binary ? '二进制' : `+${file.additions ?? 0} -${file.deletions ?? 0}`
                    }</span></li>`,
                )
                .join('')}</ul></details>`
            : '';
          const refsHtml = (commit.refs || [])
            .map((ref) => `<span class="magpie-badge">${esc(ref)}</span>`)
            .join('');
          bodyEl.innerHTML = `
            <div class="pr-detail-head">
              <div class="pr-detail-title">${esc(commit.subject || '(无提交说明)')}</div>
              <div class="pr-badges">
                ${refsHtml}
                <span class="gh-meta-sub">${esc(commit.shortHash || String(commit.hash || hash).slice(0, 7))}</span>
              </div>
            </div>
            <div class="commit-meta">
              提交人：${esc(commit.author || '未知')}${commit.authorEmail ? ` <${esc(commit.authorEmail)}>` : ''}
              ${commit.date ? ` · ${esc(formatRelativeTime(commit.date))}` : ''}
              ${commit.committer && commit.committer !== commit.author ? ` · 提交者：${esc(commit.committer)}` : ''}
            </div>
            ${commit.body ? `<pre class="pr-body">${esc(String(commit.body).trim())}</pre>` : ''}
            ${filesHtml}
            <div class="gh-section">
              <div class="gh-section-head"><span>Diff</span>${data.truncated ? '<span class="gh-meta-sub">已截断</span>' : ''}</div>
              ${
                data.diffError
                  ? `<div class="gh-notice is-error">读取 Diff 失败：${esc(data.diffError)}</div>`
                  : data.diff
                    ? `<pre class="gh-diff pr-diff">${renderDiffLines(data.diff)}</pre>`
                    : '<div class="project-empty">没有可显示的 Diff</div>'
              }
            </div>`;
        } catch (err) {
          if (modal.isConnected) {
            bodyEl.innerHTML = `<div class="form-error">${esc(err?.message || '读取提交详情失败')}</div>`;
          }
        }
      };
      load();
    },
  });
}

function openStashDiffModal(projectPath, stash = {}) {
  const index = Number(stash.index) || 0;
  const ref = stash.ref || `stash@{${index}}`;
  const subtitle = `${projectNameOf(projectPath)} · ${ref}${stash.message ? ` · ${stash.message}` : ''}`;
  const html = `
    ${modalHeader('Stash Diff', subtitle)}
    <div class="modal-body">
      <div id="stash-diff-body"><div class="project-empty">正在读取 Stash Diff…</div></div>
    </div>
    <div class="modal-foot">
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    onMount(modal) {
      const bodyEl = modal.querySelector('#stash-diff-body');
      apiFetch(`/api/git/stash/diff?path=${encodeURIComponent(projectPath)}&index=${encodeURIComponent(index)}${stash.hash ? `&expectedHash=${encodeURIComponent(stash.hash)}` : ''}`)
        .then((data) => {
          if (!modal.isConnected) return;
          if (!data?.diff) {
            bodyEl.innerHTML = '<div class="project-empty">该 Stash 没有可显示的文本 Diff。</div>';
            return;
          }
          bodyEl.innerHTML = `
            <div class="file-preview-meta">${esc(data.ref || ref)}${data.stash?.date ? ` · ${esc(formatRelativeTime(data.stash.date))}` : ''}</div>
            <pre class="gh-diff pr-diff">${renderDiffLines(data.diff)}</pre>
            ${data.truncated ? '<div class="gh-notice">Diff 过长，已截断显示。</div>' : ''}`;
        })
        .catch((err) => {
          if (!modal.isConnected) return;
          bodyEl.innerHTML = `<div class="form-error">${esc(err?.message || '读取 Stash Diff 失败')}</div>`;
        });
    },
  });
}

function loadRecentScripts() {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_SCRIPTS_KEY) || '[]');
    return Array.isArray(list)
      ? list
          .filter((item) => item && typeof item.projectPath === 'string' && typeof item.name === 'string')
          .slice(0, 20)
      : [];
  } catch {
    return [];
  }
}

function recentScriptsForProject(projectPath) {
  const key = normalizeProjectKey(projectPath);
  return loadRecentScripts().filter((item) => normalizeProjectKey(item.projectPath) === key);
}

function rememberScriptRun(projectPath, name, label = '') {
  if (!projectPath || !name) return;
  const key = normalizeProjectKey(projectPath);
  const rest = loadRecentScripts().filter(
    (item) => !(normalizeProjectKey(item.projectPath) === key && item.name === name),
  );
  const next = [{ projectPath, name, label: label || name, at: Date.now() }, ...rest].slice(0, 20);
  try {
    localStorage.setItem(RECENT_SCRIPTS_KEY, JSON.stringify(next));
  } catch {
    // ignore storage failures
  }
}

async function spawnProjectScript(projectPath, name, scriptLabel = '') {
  if (atPaneLimit()) {
    showToast({
      tone: 'warning',
      title: '已达到窗格上限',
      text: `最多同时打开 ${state.maxPanes} 个窗格，请先关闭一个窗格。`,
    });
    return null;
  }
  const focused = state.panes.get(state.focusedPaneId) || null;
  const targetId =
    focused?.id && findLeaf(state.layout, focused.id) ? focused.id : rightmostLeaf(state.layout)?.paneId || null;
  const pendingSpawn = beginPendingSpawn({
    targetId,
    dir: 'row',
    adapterId: 'shell',
    projectPath,
  });
  try {
    const result = await apiFetch('/api/project/run-script', {
      method: 'POST',
      body: { path: projectPath, name, projectPath },
    });
    clearPendingSpawn(pendingSpawn);
    const pane = result.pane;
    if (state.panes.has(pane.id)) upsertPane(pane);
    else insertPane(pane, { targetId, dir: 'row' });
    focusTerminal(pane.id);
    const label = result.script?.name || scriptLabel || name;
    rememberScriptRun(projectPath, name, label);
    showToast({
      tone: 'success',
      title: '已启动工程脚本',
      text: `${label} · ${result.runner || result.packageManager || ''}`,
      timeout: 2800,
    });
    return result;
  } catch (err) {
    clearPendingSpawn(pendingSpawn);
    throw err;
  }
}

function stopScriptPane(paneId) {
  const meta = state.panes.get(paneId);
  if (!meta?.scriptCommand) return;
  if (!socket || socket.readyState !== 1) {
    showToast({ tone: 'warning', title: '尚未连接服务', text: '无法发送中断信号。' });
    return;
  }
  socket.send({ type: 'input', paneId, data: '\x03' });
  showToast({ tone: 'info', title: '已发送中断信号', text: `${meta.title} · 脚本已停止后回到 Shell`, timeout: 2800 });
}

function openPortsModal(paneId = state.focusedPaneId || firstLeaf(state.layout)?.paneId || null) {
  const meta = paneId ? state.panes.get(paneId) : null;
  if (!paneId || !meta) {
    showToast({ tone: 'warning', title: '当前没有窗格', text: '先启动一个终端窗格。' });
    return;
  }
  const projectPath = state.projectPath || state.defaultCwd || meta.cwd || '';
  const html = `
    ${modalHeader('监听端口', `窗格：${meta.title} · ${projectNameOf(projectPath)}`)}
    <div class="modal-body">
      <div class="gh-project-toolbar">
        <div class="gh-project-path" id="ports-summary">检测端口…</div>
        <div class="gh-project-toolbar-actions">
          <button class="btn btn-mini" type="button" id="ports-refresh">刷新</button>
        </div>
      </div>
      <div id="ports-list"><div class="project-empty">正在检测当前窗格进程树的监听端口…</div></div>
    </div>
    <div class="modal-foot">
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    onMount(modal) {
      const summaryEl = modal.querySelector('#ports-summary');
      const listEl = modal.querySelector('#ports-list');
      const refreshBtn = modal.querySelector('#ports-refresh');
      let ports = [];
      let seq = 0;
      const render = () => {
        if (!modal.isConnected) return;
        if (!ports.length) {
          listEl.innerHTML =
            '<div class="project-empty">该窗格进程树没有检测到 TCP 监听端口。启动开发服务器后点击「刷新」。</div>';
          return;
        }
        listEl.innerHTML = `<div class="port-list">${ports
          .map(
            (port) => `
          <div class="port-row">
            <span class="port-badge">${esc(port.port)}</span>
            <div class="port-main">
              <div class="port-url">${esc(port.url)}</div>
              <div class="gh-meta-sub">${esc(port.processName || '未知进程')} · PID ${esc(port.pid)}${port.host ? ` · ${esc(port.host)}` : ''}</div>
            </div>
            <div class="port-actions">
              <button class="btn btn-primary btn-mini" type="button" data-port-open="${esc(port.url)}">在浏览器打开</button>
              <button class="btn btn-mini" type="button" data-port-copy="${esc(port.url)}">复制</button>
            </div>
          </div>`,
          )
          .join('')}</div>`;
      };
      const load = async () => {
        const current = ++seq;
        refreshBtn.disabled = true;
        listEl.innerHTML = '<div class="project-empty">正在检测当前窗格进程树的监听端口…</div>';
        try {
          const params = new URLSearchParams({ path: projectPath, paneId, refresh: '1' });
          const data = await apiFetch(`/api/project/ports?${params.toString()}`);
          if (current !== seq || !modal.isConnected) return;
          ports = Array.isArray(data?.ports) ? data.ports : [];
          summaryEl.textContent = data?.available === false
            ? data.error || '端口检测不可用'
            : `${ports.length} 个监听端口`;
          render();
        } catch (err) {
          if (current !== seq || !modal.isConnected) return;
          summaryEl.textContent = '检测失败';
          listEl.innerHTML = `<div class="gh-notice is-error">${esc(err?.message || '检测监听端口失败')}</div>`;
        } finally {
          if (current === seq && modal.isConnected) refreshBtn.disabled = false;
        }
      };
      listEl.addEventListener('click', async (event) => {
        const openBtn = event.target.closest('[data-port-open]');
        if (openBtn) {
          const url = openBtn.dataset.portOpen;
          if (/^https?:\/\//i.test(url)) openExternal(url);
          return;
        }
        const copyBtn = event.target.closest('[data-port-copy]');
        if (copyBtn) {
          await writeClipboard(copyBtn.dataset.portCopy);
          showToast({ tone: 'success', title: '已复制端口地址', text: copyBtn.dataset.portCopy, timeout: 2200 });
        }
      });
      refreshBtn.addEventListener('click', load);
      load();
    },
  });
}

function openProjectScriptsModal(projectPath = state.projectPath || state.defaultCwd || '') {
  if (!projectPath) {
    showToast({ tone: 'warning', title: '未选择工程', text: '请先选择工程。' });
    return;
  }
  const html = `
    ${modalHeader('运行工程脚本', `工程：${projectNameOf(projectPath)}`)}
    <div class="modal-body">
      <div class="form-error" id="project-scripts-error" hidden></div>
      <div class="window-hint" id="project-scripts-hint">正在读取工程脚本与任务…</div>
      <div id="project-scripts-list"><div class="project-empty">正在读取脚本…</div></div>
    </div>
    <div class="modal-foot">
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    onMount(modal, close) {
      const listEl = modal.querySelector('#project-scripts-list');
      const hintEl = modal.querySelector('#project-scripts-hint');
      const errorEl = modal.querySelector('#project-scripts-error');
      let info = null;
      const setError = (message = '') => {
        errorEl.textContent = message;
        errorEl.hidden = !message;
      };
      const render = () => {
        if (!modal.isConnected) return;
        const scripts = Array.isArray(info?.scripts) ? info.scripts : [];
        if (!scripts.length) {
          hintEl.textContent = '';
          const present = (info?.sources || []).map((source) => source.label).filter(Boolean);
          listEl.innerHTML = `<div class="project-empty">${
            present.length
              ? `${esc(present.join('、'))} 中没有可运行的任务。`
              : '当前工程没有 package.json、Makefile、justfile 或 deno.json 任务配置。'
          }</div>`;
          return;
        }
        const sourceSummary = (info.sources || [])
          .filter((source) => source.count > 0 || source.file === 'package.json')
          .map((source) => `${source.label}${source.count ? ` · ${source.count}` : ''}`)
          .join(' / ');
        hintEl.textContent =
          `${info.packageName ? `${info.packageName} · ` : ''}${sourceSummary || `${scripts.length} 个脚本`}` +
          (info.skipped ? ` · 已忽略 ${info.skipped} 项不安全的脚本名称或配置` : '');
        const validNames = new Set(scripts.map((script) => script.id || script.name));
        const recent = recentScriptsForProject(projectPath)
          .filter((item) => validNames.has(item.name))
          .slice(0, 5);
        listEl.innerHTML = `
          ${
            recent.length
              ? `<div class="script-recent">
                  <div class="form-label"><span>最近运行</span></div>
                  <div class="script-recent-list">${recent
                    .map(
                      (item) =>
                        `<button class="chip-btn" type="button" data-run-script="${esc(item.name)}" data-script-label="${esc(item.label || item.name)}">${esc(item.label || item.name)}</button>`,
                    )
                    .join('')}</div>
                </div>`
              : ''
          }
          <div class="script-list">${scripts
            .map(
              (script) => `
            <div class="script-row">
              <div class="script-main">
                <span class="script-name">${esc(script.name)}</span>
                <code class="script-cmd">${esc(script.runCommand)}</code>
                <span class="gh-meta-sub" title="${esc(script.command || script.runCommand)}">${esc(script.source || '')}${script.source && script.command ? ' · ' : ''}${esc(script.command || '')}</span>
              </div>
              <button class="btn btn-primary btn-mini" type="button" data-run-script="${esc(script.id || script.name)}" data-script-label="${esc(script.name)}">运行</button>
            </div>`,
            )
            .join('')}</div>`;
      };
      const runScript = async (name, label, button) => {
        setError('');
        if (button) button.disabled = true;
        try {
          const result = await spawnProjectScript(projectPath, name, label);
          if (!result) {
            if (button) button.disabled = false;
            return;
          }
          close({ restoreFocus: false });
        } catch (err) {
          if (button) button.disabled = false;
          setError(err?.message || '启动脚本失败');
        }
      };
      listEl.addEventListener('click', (event) => {
        const button = event.target.closest('[data-run-script]');
        if (button && !button.disabled) {
          runScript(button.dataset.runScript, button.dataset.scriptLabel || '', button);
        }
      });
      apiFetch(`/api/project/scripts?path=${encodeURIComponent(projectPath)}`)
        .then((data) => {
          if (!modal.isConnected) return;
          info = data;
          render();
        })
        .catch((err) => {
          if (!modal.isConnected) return;
          hintEl.textContent = '';
          listEl.innerHTML = '';
          setError(err?.message || '读取工程脚本失败');
        });
    },
  });
}

function openBranchesModal(projectPath) {
  const html = `
    ${modalHeader('分支管理', `工程：${projectNameOf(projectPath)}`)}
    <div class="modal-body">
      <div class="form-error" id="branches-error" hidden></div>
      <div class="branch-current" id="branch-current">正在读取分支…</div>
      <div class="branch-create-row">
        <button class="btn btn-mini" type="button" id="branch-fetch" title="git fetch --prune：更新远程跟踪分支并清理已删除引用">获取 Fetch</button>
        <button class="btn btn-mini" type="button" id="branch-pull" title="git pull --ff-only：快进拉取当前分支">拉取 Pull</button>
        <button class="btn btn-mini" type="button" id="branch-pull-rebase" title="git pull --rebase：以变基方式拉取当前分支">Rebase 拉取</button>
      </div>
      <div class="branch-create-row">
        <input class="text-input" id="branch-new-name" type="text" placeholder="新分支名，例如 feature/login" spellcheck="false" autocomplete="off" />
        <button class="btn btn-primary btn-mini" type="button" id="branch-create">新建并切换</button>
      </div>
      <div class="form-label"><span>本地分支</span><span class="hint"><button class="link-btn" type="button" id="branches-refresh">刷新</button></span></div>
      <div class="branch-list" id="branch-local-list"></div>
      <div class="form-label"><span>远程分支</span><span class="hint" id="branch-remote-count"></span></div>
      <div class="branch-list" id="branch-remote-list"></div>
    </div>
    <div class="modal-foot">
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    onMount(modal) {
      const errorEl = modal.querySelector('#branches-error');
      const currentEl = modal.querySelector('#branch-current');
      const newInput = modal.querySelector('#branch-new-name');
      const createBtn = modal.querySelector('#branch-create');
      const fetchBtn = modal.querySelector('#branch-fetch');
      const pullBtn = modal.querySelector('#branch-pull');
      const pullRebaseBtn = modal.querySelector('#branch-pull-rebase');
      const localEl = modal.querySelector('#branch-local-list');
      const remoteEl = modal.querySelector('#branch-remote-list');
      const remoteCountEl = modal.querySelector('#branch-remote-count');
      const refreshBtn = modal.querySelector('#branches-refresh');
      let info = null;
      let busy = false;
      let deleteArm = null; // { name, force, timer }
      const setError = (message = '') => {
        errorEl.textContent = message;
        errorEl.hidden = !message;
      };
      const clearDeleteArm = () => {
        if (deleteArm?.timer) clearTimeout(deleteArm.timer);
        deleteArm = null;
      };
      const syncBusy = (isBusy) => {
        busy = isBusy;
        for (const btn of [fetchBtn, pullBtn, pullRebaseBtn, createBtn, refreshBtn]) {
          if (btn) btn.disabled = isBusy;
        }
      };
      const render = () => {
        if (!modal.isConnected) return;
        if (!info?.isGit) {
          currentEl.textContent = '当前工程不是 Git 仓库';
          localEl.innerHTML = '';
          remoteEl.innerHTML = '';
          return;
        }
        if (info.error) setError(info.error);
        currentEl.textContent = info.detached ? '当前处于游离 HEAD（拉取不可用）' : `当前分支：${info.current || '—'}`;
        pullBtn.disabled = busy || Boolean(info.detached);
        pullRebaseBtn.disabled = busy || Boolean(info.detached);
        localEl.innerHTML = info.local?.length
          ? info.local
              .map((branch) => {
                const armed = deleteArm && deleteArm.name === branch.name && !branch.current;
                const deleteLabel = armed
                  ? deleteArm.force
                    ? '确认强制删除'
                    : '确认删除'
                  : '删除';
                return `
              <div class="branch-row ${branch.current ? 'is-current' : ''}">
                <span class="branch-name">${esc(branch.name)}</span>
                <span class="branch-meta">${branch.current ? '当前' : ''}${branch.ahead ? ` · 领先 ${branch.ahead}` : ''}${branch.behind ? ` · 落后 ${branch.behind}` : ''}${branch.gone ? ' · 上游已删除' : ''}${branch.upstream ? ` · ${esc(branch.upstream)}` : ''}</span>
                ${branch.current ? '' : `<button class="btn btn-mini" type="button" data-branch-switch="${esc(branch.name)}">切换</button>`}
                ${branch.current ? '' : `<button class="btn btn-mini ${armed ? 'btn-danger' : ''}" type="button" data-branch-delete="${esc(branch.name)}" data-force="${armed && deleteArm.force ? '1' : '0'}" ${busy ? 'disabled' : ''}>${deleteLabel}</button>`}
              </div>`;
              })
              .join('')
          : '<div class="project-empty">没有本地分支</div>';
        remoteEl.innerHTML = info.remote?.length
          ? info.remote
              .slice(0, 100)
              .map(
                (branch) => `
              <div class="branch-row">
                <span class="branch-name">${esc(branch.name)}</span>
                <span class="branch-meta">${branch.hash ? esc(branch.hash) : ''}</span>
                <button class="btn btn-mini" type="button" data-branch-switch="${esc(branch.name)}">切换</button>
              </div>`,
              )
              .join('')
          : '<div class="project-empty">没有远程分支</div>';
        remoteCountEl.textContent = `${info.remote?.length || 0} 个`;
      };
      const load = async () => {
        setError('');
        try {
          const data = await apiFetch(`/api/git/branches?path=${encodeURIComponent(projectPath)}`);
          if (!modal.isConnected) return;
          info = data;
          render();
        } catch (err) {
          if (modal.isConnected) setError(err?.message || '读取分支失败');
        }
      };
      const switchTo = async (name) => {
        if (busy) return;
        clearDeleteArm();
        setError('');
        try {
          const data = await apiFetch('/api/git/switch', { method: 'POST', body: { path: projectPath, name } });
          if (!modal.isConnected) return;
          info = data;
          render();
          showToast({ tone: 'success', title: '已切换分支', text: name, timeout: 2600 });
          scheduleSessionsRefresh(300);
        } catch (err) {
          setError(err?.message || '切换分支失败');
        }
      };
      const create = async () => {
        if (busy) return;
        const name = newInput.value.trim();
        if (!name) {
          setError('请输入新分支名');
          newInput.focus();
          return;
        }
        clearDeleteArm();
        setError('');
        syncBusy(true);
        try {
          const data = await apiFetch('/api/git/branch', { method: 'POST', body: { path: projectPath, name } });
          if (!modal.isConnected) return;
          info = data;
          newInput.value = '';
          render();
          showToast({ tone: 'success', title: '已创建并切换分支', text: name, timeout: 2800 });
        } catch (err) {
          setError(err?.message || '创建分支失败');
        } finally {
          syncBusy(false);
          if (modal.isConnected) render();
        }
      };
      const runRemoteSync = async (kind) => {
        if (busy) return;
        clearDeleteArm();
        setError('');
        syncBusy(true);
        currentEl.textContent = kind === 'fetch' ? '正在获取远程更新…' : '正在拉取远程更新…';
        try {
          const endpoint = kind === 'fetch' ? '/api/git/fetch' : '/api/git/pull';
          const body = kind === 'fetch' ? { path: projectPath } : { path: projectPath, rebase: kind === 'rebase' };
          const data = await apiFetch(endpoint, { method: 'POST', body });
          if (!modal.isConnected) return;
          info = data;
          showToast({
            tone: 'success',
            title: kind === 'fetch' ? '已获取远程更新' : kind === 'rebase' ? 'Rebase 拉取完成' : '拉取完成',
            text: data.output || (data.branch ? `当前分支：${data.branch}` : ''),
            timeout: 3000,
          });
          scheduleSessionsRefresh(300);
        } catch (err) {
          setError(err?.message || '远程同步失败');
        } finally {
          syncBusy(false);
          if (modal.isConnected && info) render();
          else if (modal.isConnected) load();
        }
      };
      const removeBranch = async (name, force) => {
        if (busy) return;
        setError('');
        syncBusy(true);
        try {
          const data = await apiFetch('/api/git/branch/delete', {
            method: 'POST',
            body: { path: projectPath, name, force: Boolean(force) },
          });
          if (!modal.isConnected) return;
          clearDeleteArm();
          info = data;
          showToast({
            tone: 'success',
            title: '已删除分支',
            text: `${name}${data.forced ? '（强制删除）' : ''}`,
            timeout: 2600,
          });
          scheduleSessionsRefresh(300);
        } catch (err) {
          if (err?.code === 'BRANCH_NOT_MERGED' && modal.isConnected) {
            if (deleteArm?.timer) clearTimeout(deleteArm.timer);
            deleteArm = {
              name,
              force: true,
              timer: setTimeout(() => {
                clearDeleteArm();
                if (modal.isConnected) render();
              }, 8000),
            };
          }
          setError(`${err?.message || '删除分支失败'}${err?.code === 'BRANCH_NOT_MERGED' ? '；再次点击红色按钮可强制删除（-D）' : ''}`);
        } finally {
          syncBusy(false);
          if (modal.isConnected) render();
        }
      };
      modal.querySelector('.modal-body').addEventListener('click', (event) => {
        const delBtn = event.target.closest('[data-branch-delete]');
        if (delBtn) {
          const name = delBtn.dataset.branchDelete;
          const force = delBtn.dataset.force === '1';
          if (deleteArm && deleteArm.name === name && deleteArm.force === force) {
            removeBranch(name, force);
          } else {
            if (deleteArm?.timer) clearTimeout(deleteArm.timer);
            deleteArm = {
              name,
              force,
              timer: setTimeout(() => {
                clearDeleteArm();
                if (modal.isConnected) render();
              }, 5000),
            };
            render();
          }
          return;
        }
        const btn = event.target.closest('[data-branch-switch]');
        if (btn) switchTo(btn.dataset.branchSwitch);
      });
      fetchBtn.addEventListener('click', () => runRemoteSync('fetch'));
      pullBtn.addEventListener('click', () => runRemoteSync('pull'));
      pullRebaseBtn.addEventListener('click', () => runRemoteSync('rebase'));
      createBtn.addEventListener('click', create);
      newInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          create();
        }
      });
      refreshBtn.addEventListener('click', load);
      load();
    },
  });
}

function openCreatePrModal(projectPath, repoData) {
  const defaultBase = repoData?.repo?.defaultBranch || '';
  const html = `
    ${modalHeader('新建 Pull Request', `仓库：${repoData?.repo?.fullName || projectNameOf(projectPath)}（当前分支需已推送到 GitHub）`)}
    <form class="modal-form" id="pr-create-form" novalidate>
      <div class="modal-body">
        <label class="form-label" for="pr-create-title"><span>标题</span></label>
        <input class="text-input" id="pr-create-title" type="text" maxlength="256" placeholder="PR 标题" autocomplete="off" autofocus />
        <label class="form-label" for="pr-create-body"><span>描述</span><span class="hint">可选，最多 20000 字符</span></label>
        <textarea class="text-input pr-textarea" id="pr-create-body" rows="6" placeholder="变更说明…"></textarea>
        <div class="settings-grid">
          <div>
            <label class="form-label" for="pr-create-base"><span>目标分支</span><span class="hint">留空使用仓库默认分支</span></label>
            <input class="text-input" id="pr-create-base" type="text" value="${esc(defaultBase)}" placeholder="main" spellcheck="false" autocomplete="off" />
          </div>
          <div class="pr-draft-row">
            <label class="settings-check"><input type="checkbox" id="pr-create-draft" /><span>草稿（Draft）</span></label>
          </div>
        </div>
        <div class="form-error" id="pr-create-error" hidden></div>
      </div>
      <div class="modal-foot">
        <button class="btn btn-ghost" type="button" data-modal-close>取消</button>
        <button class="btn btn-primary" type="submit" id="pr-create-submit">创建 PR</button>
      </div>
    </form>`;
  openModal({
    html,
    onMount(modal, close) {
      const form = modal.querySelector('#pr-create-form');
      const titleEl = modal.querySelector('#pr-create-title');
      const bodyEl = modal.querySelector('#pr-create-body');
      const baseEl = modal.querySelector('#pr-create-base');
      const draftEl = modal.querySelector('#pr-create-draft');
      const errorEl = modal.querySelector('#pr-create-error');
      const submitBtn = modal.querySelector('#pr-create-submit');
      const setError = (message = '') => {
        errorEl.textContent = message;
        errorEl.hidden = !message;
      };
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const title = titleEl.value.trim();
        if (!title) {
          setError('请填写 PR 标题');
          titleEl.focus();
          return;
        }
        setError('');
        submitBtn.disabled = true;
        submitBtn.textContent = '创建中…';
        try {
          const result = await apiFetch('/api/github/pr/create', {
            method: 'POST',
            body: {
              path: projectPath,
              title,
              body: bodyEl.value,
              base: baseEl.value.trim(),
              draft: draftEl.checked,
            },
          });
          close({ restoreFocus: false, silent: true });
          showToast({
            tone: 'success',
            title: 'Pull Request 已创建',
            text: result.url || '',
            timeout: 5200,
          });
          if (result.url) openExternal(result.url);
        } catch (err) {
          submitBtn.disabled = false;
          submitBtn.textContent = '创建 PR';
          setError(err?.message || '创建 PR 失败');
        }
      });
    },
  });
}

// Unsent review text stays in this window only; never persist code snippets to disk.
const prReviewDrafts = new Map();

function openPullRequestModal(projectPath, number) {
  let mutationBusy = false;
  const html = `
    ${modalHeader(`Pull Request #${number}`, `仓库：${projectNameOf(projectPath)}`)}
    <nav class="pr-nav" aria-label="审查导航" hidden>
      <button type="button" class="link-btn" data-pr-section="pr-detail-head">概览</button>
      <button type="button" class="link-btn" data-pr-section="pr-changes">文件变更</button>
      <button type="button" class="link-btn" data-pr-section="pr-threads-section">审查线程</button>
      <button type="button" class="link-btn" data-pr-section="pr-review-section">提交审查</button>
      <span class="gh-meta-sub" id="pr-draft-state" role="status"></span>
    </nav>
    <div class="modal-body" id="pr-detail-body"><div class="project-empty">正在读取 Pull Request…</div></div>
    <div class="modal-foot">
      <button class="btn btn-ghost" type="button" id="pr-send-context" title="将 PR 描述、未解决审阅意见与 Diff 发送到 Agent 窗格">发给 Agent</button>
      <button class="btn btn-ghost" type="button" id="pr-open-external" hidden>在 GitHub 打开</button>
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    onBeforeClose() {
      if (mutationBusy) showToast({ tone: 'info', title: '操作进行中，请稍候' });
      return !mutationBusy;
    },
    onMount(modal) {
      const bodyEl = modal.querySelector('#pr-detail-body');
      const openExternalBtn = modal.querySelector('#pr-open-external');
      const nav = modal.querySelector('.pr-nav');
      const draftKey = JSON.stringify([normalizeProjectKey(projectPath), number]);
      const draft = prReviewDrafts.get(draftKey) || { summary: '', inline: '', pending: [], replies: new Map() };
      const pendingComments = draft.pending;
      const syncDraft = () => {
        const dirty = Boolean(draft.summary || draft.inline || pendingComments.length || draft.replies.size);
        if (dirty) prReviewDrafts.set(draftKey, draft);
        else prReviewDrafts.delete(draftKey);
        const hint = modal.querySelector('#pr-draft-state');
        const message = dirty ? '草稿保留在本窗口' : '';
        if (hint.textContent !== message) hint.textContent = message;
      };
      nav.addEventListener('click', (event) => {
        const button = event.target.closest('[data-pr-section]');
        if (!button) return;
        const section = bodyEl.querySelector(`.${button.dataset.prSection}`);
        section.tabIndex = -1;
        section.focus({ preventScroll: true });
        section.scrollIntoView({ block: 'start' });
      });
      bodyEl.addEventListener('input', (event) => {
        const field = event.target;
        if (field.id === 'pr-review-body') draft.summary = field.value;
        else if (field.id === 'pr-inline-body') {
          draft.inline = field.value;
          draft.target = field.value ? inlineTarget : null;
        } else {
          const id = field.closest('[data-pr-reply-box]')?.dataset.prReplyBox;
          if (!id || field.tagName !== 'TEXTAREA') return;
          if (field.value) draft.replies.set(id, field.value);
          else draft.replies.delete(id);
        }
        syncDraft();
      });
      let data = null;
      let loadSeq = 0;
      const runMutation = async (url, options) => {
        if (mutationBusy) {
          const busyError = new Error('操作进行中，请稍候');
          busyError.code = 'BUSY';
          throw busyError;
        }
        mutationBusy = true;
        bodyEl.inert = true;
        try {
          return await apiFetch(url, options);
        } finally {
          mutationBusy = false;
          bodyEl.inert = false;
        }
      };
      let inlineTarget = null;
      let inlineAnchor = null;
      let threadFilter = 'all';
      let diffFileFilter = '';
      let onlyUnviewed = false;
      let wrapLines = false;
      let revision = null;
      const staleQueue = () => pendingComments.length > 0 && draft.queueRevision !== revision;
      const viewedFiles = new Set();
      let viewedHeadSha = '';
      const viewedStorageKey = (headSha) =>
        `agentsplit.prViewed.v1:${normalizeProjectKey(projectPath)}:${number}:${headSha || 'head'}`;
      const syncViewedStorage = (headSha) => {
        const nextSha = String(headSha || 'head');
        if (viewedHeadSha === nextSha) return;
        viewedHeadSha = nextSha;
        viewedFiles.clear();
        try {
          const saved = JSON.parse(localStorage.getItem(viewedStorageKey(nextSha)) || '[]');
          if (Array.isArray(saved)) {
            for (const item of saved.slice(0, 300)) {
              if (typeof item === 'string' && item) viewedFiles.add(item);
            }
          }
        } catch {
          // ignore storage failures
        }
      };
      const persistViewedStorage = () => {
        if (!viewedHeadSha) return;
        try {
          localStorage.setItem(viewedStorageKey(viewedHeadSha), JSON.stringify([...viewedFiles].slice(0, 300)));
        } catch {
          // ignore storage failures
        }
      };
      const formatInlineLocation = (item) => {
        const range =
          item.startLine && item.startLine < item.line ? `${item.startLine}-${item.line}` : `${item.line}`;
        const sideLabel =
          item.startLine && item.startSide && item.startSide !== item.side
            ? `${item.startSide}→${item.side}`
            : item.side || 'RIGHT';
        return `${item.path || item.file}:${range} (${sideLabel})`;
      };
      openExternalBtn.addEventListener('click', () => {
        if (data?.pr?.url && /^https:\/\//i.test(data.pr.url)) openExternal(data.pr.url);
      });
      modal.querySelector('#pr-send-context')?.addEventListener('click', () => {
        if (!data?.pr) {
          showToast({ tone: 'info', title: 'PR 详情仍在加载中，请稍候' });
          return;
        }
        const pr = data.pr;
        const labels = Array.isArray(pr.labels) ? pr.labels.map((l) => l.name || l).filter(Boolean) : [];
        const metaLines = [
          `状态：${pr.state || '未知'}${pr.isDraft || pr.draft ? '（草稿）' : ''}${pr.reviewDecision ? ` · 审阅结论 ${pr.reviewDecision}` : ''}`,
          pr.author ? `作者：${typeof pr.author === 'string' ? pr.author : pr.author.login || ''}` : '',
          pr.headBranch ? `分支：${pr.headBranch}${pr.baseBranch || pr.base ? ` → ${pr.baseBranch || pr.base}` : ''}` : '',
          labels.length ? `标签：${labels.join('、')}` : '',
        ].filter(Boolean);
        const items = [
          {
            kind: 'pr',
            title: `PR #${pr.number || number} ${pr.title || ''}`,
            url: pr.url || '',
            meta: metaLines,
            content: pr.body || '（无描述正文）',
          },
        ];
        const reviewThreads = Array.isArray(data.reviewThreads)
          ? data.reviewThreads.filter((t) => !t.resolved)
          : [];
        const threadLines = reviewThreads.map((t) => {
          const first = (t.comments || [])[0] || {};
          const loc = t.path ? `${t.path}${t.line ? `:${t.line}` : ''}` : '常规评论';
          return `- [${loc}] @${first.author || '未知'}: ${sanitizeContextText(first.body || '').replace(/\n+/g, ' ').slice(0, 600)}`;
        });
        const plainComments = [
          ...(Array.isArray(pr.reviews) ? pr.reviews : []),
          ...(Array.isArray(pr.comments) ? pr.comments : []),
        ].slice(0, 20).map((c) => `- @${c.author || '未知'}: ${sanitizeContextText(c.body || '').slice(0, 600)}`);
        if (threadLines.length || plainComments.length) {
          items.push({
            kind: 'comment',
            title: `PR #${pr.number || number} 未解决审阅意见与评论`,
            content: [...threadLines, ...plainComments].join('\n'),
          });
        }
        if (data.diff) {
          items.push({
            kind: 'diff',
            title: `PR #${pr.number || number} Diff`,
            content: data.diff,
          });
        }
        openContextBridgeModal(items, {
          instruction: '请重点处理上面未解决的 PR 审阅意见和评论；先读取相关代码确认问题，再给出或实施修复方案。',
          title: '发送 PR 上下文到 Agent',
        });
      });
      const setFolded = (block, folded) => {
        block.querySelector('.pr-diff').hidden = folded;
        const button = block.querySelector('[data-pr-fold]');
        button.textContent = folded ? '展开' : '收起';
        button.setAttribute('aria-expanded', String(!folded));
      };
      const updateFiles = () => {
        const container = bodyEl.querySelector('#pr-diff-container');
        if (!container) return;
        let viewed = 0;
        let total = 0;
        let visible = 0;
        for (const block of container.children) {
          const path = block.dataset.prDiffFile;
          const done = viewedFiles.has(path);
          if (path) total++;
          if (done) viewed++;
          block.hidden = (onlyUnviewed && done) || Boolean(diffFileFilter && path !== diffFileFilter);
          if (!block.hidden) visible++;
        }
        bodyEl.querySelector('#pr-viewed-progress').textContent = `已审阅 ${viewed}/${total}`;
        bodyEl.querySelector('#pr-filter-empty').hidden = visible > 0;
        container.hidden = visible === 0;
        container.classList.toggle('wrap-lines', wrapLines);
      };
      bodyEl.addEventListener('change', (event) => {
        const field = event.target;
        if (field.id === 'pr-diff-file-filter') diffFileFilter = field.value;
        else if (field.id === 'pr-unviewed') onlyUnviewed = field.checked;
        else if (field.id === 'pr-wrap') wrapLines = field.checked;
        else if (field.matches('input[data-pr-file-viewed]')) {
          const path = field.dataset.prFileViewed;
          if (field.checked) viewedFiles.add(path);
          else viewedFiles.delete(path);
          persistViewedStorage();
          const block = field.closest('.pr-diff-block');
          block.classList.toggle('is-viewed', field.checked);
          setFolded(block, field.checked);
        } else return;
        updateFiles();
        if (field.closest('.pr-diff-block')?.hidden) {
          (bodyEl.querySelector('.pr-diff-block:not([hidden]) [data-pr-file-viewed]') || bodyEl.querySelector('#pr-unviewed')).focus();
        }
      });
      const selectLine = (lastInline, extend) => {
        const blockEl = lastInline.closest('.pr-diff-block');
        let rows = [lastInline];
        if (extend && inlineAnchor && inlineAnchor !== lastInline) {
          if (!blockEl.contains(inlineAnchor) || inlineAnchor.dataset.prHunk !== lastInline.dataset.prHunk) {
            showToast({ tone: 'warning', title: '多行评论只能选择同一文件的同一段变更' });
            return;
          }
          const lines = Array.from(blockEl.querySelectorAll('.pr-diff-line.is-commentable'));
          const a = lines.indexOf(inlineAnchor);
          const b = lines.indexOf(lastInline);
          rows = lines.slice(Math.min(a, b), Math.max(a, b) + 1);
          if (Number(rows[0].dataset.prDiffLine) >= Number(rows.at(-1).dataset.prDiffLine)) {
            showToast({ tone: 'warning', title: '该范围的起止行号无法提交，请在同一侧选行' });
            return;
          }
        } else inlineAnchor = lastInline;
        bodyEl.querySelectorAll('.pr-diff-line.is-selected').forEach((el) => el.classList.remove('is-selected'));
        rows.forEach((row) => row.classList.add('is-selected'));
        const last = rows.at(-1).dataset;
        inlineTarget = {
          revision,
          file: last.prDiffFile,
          line: Number(last.prDiffLine),
          side: last.prDiffSide,
          startLine: rows.length > 1 ? Number(rows[0].dataset.prDiffLine) : null,
          startSide: rows.length > 1 ? rows[0].dataset.prDiffSide : null,
          codeLines: rows.every((row) => row.dataset.prDiffSide === 'RIGHT') ? rows.map((row) => row.dataset.prDiffRaw) : null,
        };
        if (draft.inline) draft.target = inlineTarget;
        bodyEl.querySelector('#pr-inline-hint').textContent = '';
        bodyEl.querySelector('#pr-inline-error').hidden = true;
        bodyEl.querySelector('#pr-inline-target').textContent = formatInlineLocation(inlineTarget);
        bodyEl.querySelector('#pr-inline-suggest').disabled = !inlineTarget.codeLines;
        bodyEl.querySelector('#pr-inline-body').focus();
      };
      bodyEl.addEventListener('keydown', (event) => {
        const row = event.target.closest('.pr-diff-line.is-commentable');
        if (!row) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          selectLine(row, event.shiftKey);
          return;
        }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        const direction = event.key === 'ArrowDown' ? 'nextElementSibling' : 'previousElementSibling';
        let next = row[direction];
        while (next && !next.classList.contains('is-commentable')) next = next[direction];
        if (next) {
          row.tabIndex = -1;
          next.tabIndex = 0;
          next.focus();
        }
      });
      bodyEl.addEventListener('click', async (event) => {
        const pr = data?.pr;
        if (!pr) return;
        const line = event.target.closest('.pr-diff-line.is-commentable');
        if (line) {
          selectLine(line, event.shiftKey);
          return;
        }
        const fold = event.target.closest('[data-pr-fold]');
        if (fold) {
          setFolded(fold.closest('.pr-diff-block'), fold.getAttribute('aria-expanded') === 'true');
          return;
        }
        const externalRow = event.target.closest('[data-open-url]');
        if (externalRow) {
          const target = externalRow.dataset.openUrl;
          if (target && /^https:\/\//i.test(target)) openExternal(target);
          return;
        }
        const jumpBtn = event.target.closest('[data-pr-jump-file]');
        if (jumpBtn) {
          const jumpFile = jumpBtn.dataset.prJumpFile;
          const jumpLine = Number(jumpBtn.dataset.prJumpLine);
          const jumpSide = jumpBtn.dataset.prJumpSide || 'RIGHT';
          const block = bodyEl.querySelector(`.pr-diff-block[data-pr-diff-file="${CSS.escape(jumpFile)}"]`);
          if (!block) {
            showToast({ tone: 'info', title: '当前 Diff 未包含此文件', text: jumpFile });
            return;
          }
          if (diffFileFilter && diffFileFilter !== jumpFile) {
            diffFileFilter = '';
            bodyEl.querySelector('#pr-diff-file-filter').value = '';
          }
          if (onlyUnviewed && viewedFiles.has(jumpFile)) {
            onlyUnviewed = false;
            bodyEl.querySelector('#pr-unviewed').checked = false;
          }
          updateFiles();
          setFolded(block, false);
          const row = jumpLine && block.querySelector(`[data-pr-diff-line="${jumpLine}"][data-pr-diff-side="${jumpSide}"]`);
          bodyEl.querySelector('.pr-diff-line.is-jump')?.classList.remove('is-jump');
          if (row) row.classList.add('is-jump');
          else if (jumpLine) showToast({ tone: 'info', title: '当前 Diff 无对应行，已定位到文件' });
          const dest = row || block.querySelector('[data-pr-fold]');
          dest.focus({ preventScroll: true });
          dest.scrollIntoView({ block: 'center', inline: 'nearest' });
          return;
        }
        const filterTab = event.target.closest('[data-pr-thread-filter]');
        if (filterTab) {
          threadFilter = filterTab.dataset.prThreadFilter;
          updateThreadFilter();
          return;
        }
        const removePendingBtn = event.target.closest('[data-pr-remove-pending]');
        if (removePendingBtn) {
          const idx = Number(removePendingBtn.dataset.prRemovePending);
          if (Number.isInteger(idx) && idx >= 0 && idx < pendingComments.length) {
            pendingComments.splice(idx, 1);
            updateQueue();
            const buttons = bodyEl.querySelectorAll('[data-pr-remove-pending]');
            (buttons[idx] || buttons[idx - 1] || bodyEl.querySelector('#pr-review-body')).focus();
          }
          return;
        }
        if (event.target.closest('#pr-clear-pending')) {
          pendingComments.length = 0;
          updateQueue();
          bodyEl.querySelector('#pr-review-body').focus();
          return;
        }
        const resolveBtn = event.target.closest('[data-pr-thread-resolve]');
        if (resolveBtn) {
          const threadId = resolveBtn.dataset.prThreadResolve;
          const nextResolved = resolveBtn.dataset.prNextResolved === '1';
          resolveBtn.disabled = true;
          try {
            await runMutation('/api/github/pr/thread/resolve', {
              method: 'POST',
              body: { path: projectPath, threadId, resolved: nextResolved },
            });
            showToast({
              tone: 'success',
              title: nextResolved ? '审查线程已标记为已解决' : '审查线程已重新打开',
              timeout: 2400,
            });
            await load();
          } catch (err) {
            resolveBtn.disabled = false;
            showToast({
              tone: 'error',
              title: nextResolved ? '解决线程失败' : '重新打开线程失败',
              text: err?.message || '未知错误',
            });
          }
          return;
        }
        const replyToggleBtn = event.target.closest('[data-pr-reply-toggle]');
        if (replyToggleBtn) {
          const commentId = replyToggleBtn.dataset.prReplyToggle;
          const box = bodyEl.querySelector(`[data-pr-reply-box="${CSS.escape(commentId)}"]`);
          if (box) {
            box.hidden = !box.hidden;
            if (!box.hidden) box.querySelector('textarea')?.focus();
          }
          return;
        }
        const replySubmitBtn = event.target.closest('[data-pr-reply-submit]');
        if (replySubmitBtn) {
          const commentId = Number(replySubmitBtn.dataset.prReplySubmit);
          const box = replySubmitBtn.closest('[data-pr-reply-box]');
          const textarea = box?.querySelector('textarea');
          const errEl = box?.querySelector('.pr-reply-error');
          const replyText = String(textarea?.value || '').trim();
          if (!replyText) {
            if (errEl) {
              errEl.textContent = '请填写回复内容';
              errEl.hidden = false;
            }
            textarea?.focus();
            return;
          }
          if (errEl) errEl.hidden = true;
          replySubmitBtn.disabled = true;
          try {
            await runMutation('/api/github/pr/comment/reply', {
              method: 'POST',
              body: { path: projectPath, number, commentId, body: replyText },
            });
            draft.replies.delete(String(commentId));
            syncDraft();
            showToast({ tone: 'success', title: '回复已发表', text: `#${number}`, timeout: 2400 });
            await load();
          } catch (err) {
            replySubmitBtn.disabled = false;
            if (errEl) {
              errEl.textContent = err?.message || '回复失败';
              errEl.hidden = false;
            }
          }
          return;
        }
        const metaHint = bodyEl.querySelector('#pr-meta-hint');
        const metaError = bodyEl.querySelector('#pr-meta-error');
        const setMetaError = (message = '') => {
          if (!metaError) return;
          metaError.textContent = message;
          metaError.hidden = !message;
        };
        const stateBtn = event.target.closest('#pr-state-toggle');
        if (stateBtn) {
          const action = stateBtn.dataset.nextState === 'close' ? 'close' : 'reopen';
          if (action === 'close' && stateBtn.dataset.armed !== '1') {
            stateBtn.dataset.armed = '1';
            stateBtn.textContent = '确认关闭 PR';
            stateBtn.classList.add('is-danger');
            if (metaHint) metaHint.textContent = '再次点击确认关闭 Pull Request';
            return;
          }
          stateBtn.disabled = true;
          if (metaHint) metaHint.textContent = action === 'close' ? '正在关闭 PR…' : '正在重新打开 PR…';
          setMetaError('');
          try {
            await runMutation('/api/github/pr/state', {
              method: 'POST',
              body: { path: projectPath, number, state: action },
            });
            showToast({
              tone: 'success',
              title: action === 'close' ? 'Pull Request 已关闭' : 'Pull Request 已重新打开',
              text: `#${number}`,
              timeout: 2800,
            });
            await load();
          } catch (err) {
            stateBtn.disabled = false;
            stateBtn.dataset.armed = '';
            stateBtn.textContent = action === 'close' ? '关闭 PR' : '重新打开 PR';
            stateBtn.classList.remove('is-danger');
            if (metaHint) metaHint.textContent = '';
            setMetaError(err?.message || '更新 PR 状态失败');
          }
          return;
        }
        const draftBtn = event.target.closest('#pr-draft-toggle');
        if (draftBtn) {
          const nextDraft = draftBtn.dataset.nextDraft === '1';
          draftBtn.disabled = true;
          if (metaHint) metaHint.textContent = '正在切换草稿状态…';
          setMetaError('');
          try {
            await runMutation('/api/github/pr/draft', {
              method: 'POST',
              body: { path: projectPath, number, draft: nextDraft },
            });
            showToast({
              tone: 'success',
              title: nextDraft ? '已转为草稿' : '已标记为可审查',
              text: `#${number}`,
              timeout: 2600,
            });
            await load();
          } catch (err) {
            draftBtn.disabled = false;
            if (metaHint) metaHint.textContent = '';
            setMetaError(err?.message || '切换草稿状态失败');
          }
          return;
        }
        const labelBtn = event.target.closest('#pr-add-label-btn');
        const reviewerBtn = event.target.closest('#pr-add-reviewer-btn');
        const removeLabelBtn = event.target.closest('[data-pr-remove-label]');
        const removeReviewerBtn = event.target.closest('[data-pr-remove-reviewer]');
        if (!labelBtn && !reviewerBtn && !removeLabelBtn && !removeReviewerBtn) return;
        const payload = { path: projectPath, number };
        let successText = '';
        if (labelBtn) {
          const input = bodyEl.querySelector('#pr-add-label');
          const text = String(input?.value || '').trim();
          if (!text) {
            setMetaError('请输入标签名称');
            input?.focus();
            return;
          }
          payload.addLabels = text;
          successText = `已添加标签：${text}`;
        } else if (reviewerBtn) {
          const input = bodyEl.querySelector('#pr-add-reviewer');
          const text = String(input?.value || '').trim();
          if (!text) {
            setMetaError('请输入审查人 GitHub 登录名');
            input?.focus();
            return;
          }
          payload.addReviewers = text;
          successText = `已请求审查：${text}`;
        } else if (removeLabelBtn) {
          payload.removeLabels = [removeLabelBtn.dataset.prRemoveLabel];
          successText = `已移除标签：${removeLabelBtn.dataset.prRemoveLabel}`;
        } else if (removeReviewerBtn) {
          payload.removeReviewers = [removeReviewerBtn.dataset.prRemoveReviewer];
          successText = `已移除审查请求：${removeReviewerBtn.dataset.prRemoveReviewer}`;
        }
        setMetaError('');
        if (metaHint) metaHint.textContent = '正在更新 PR…';
        try {
          await runMutation('/api/github/pr/edit', { method: 'POST', body: payload });
          showToast({ tone: 'success', title: 'Pull Request 已更新', text: successText, timeout: 2800 });
          await load();
        } catch (err) {
          if (metaHint) metaHint.textContent = '';
          setMetaError(err?.message || '更新标签 / 审查人失败');
        }
      });
      const updateThreadFilter = () => {
        const section = bodyEl.querySelector('.pr-threads-section');
        if (!section) return;
        for (const button of section.querySelectorAll('[data-pr-thread-filter]')) {
          const active = button.dataset.prThreadFilter === threadFilter;
          button.classList.toggle('is-active', active);
          button.setAttribute('aria-pressed', String(active));
        }
        let visible = 0;
        for (const card of section.querySelectorAll('.pr-thread-card')) {
          card.hidden = threadFilter !== 'all' && card.classList.contains('is-resolved') !== (threadFilter === 'resolved');
          if (!card.hidden) visible++;
        }
        section.querySelector('.project-empty').hidden = visible > 0;
      };
      const updateQueue = () => {
        const count = pendingComments.length;
        const stale = staleQueue();
        const list = bodyEl.querySelector('#pr-queue');
        list.hidden = !count;
        list.innerHTML = pendingComments.map((item, index) => {
          const loc = esc(formatInlineLocation(item));
          return `<div class="pr-comment pr-pending-item">
            <div class="pr-thread-head">
              ${stale ? `<code>${loc}</code>` : `<button class="link-btn pr-thread-jump" type="button" data-pr-jump-file="${esc(item.path)}" data-pr-jump-line="${item.line}" data-pr-jump-side="${item.side}">${loc}</button>`}
              <button class="link-btn is-danger" type="button" data-pr-remove-pending="${index}">移除</button>
            </div>
            <div class="pr-comment-body">${esc(item.body)}</div>
          </div>`;
        }).join('');
        bodyEl.querySelector('#pr-clear-pending').hidden = !count;
        bodyEl.querySelector('#pr-queue-warning').hidden = !stale;
        bodyEl.querySelector('#pr-review-required').textContent = count ? '已包含行内评论，总评可选' : '批准时可选，评论 / 请求修改必填';
        const submit = bodyEl.querySelector('#pr-review-submit');
        submit.textContent = count ? `提交审查（含 ${count} 条行内评论）` : '提交审查';
        submit.disabled = stale;
        const queue = bodyEl.querySelector('#pr-inline-queue');
        queue.disabled = stale;
        queue.textContent = count ? `加入待提交审查（${count}）` : '加入待提交审查';
        nav.querySelector('[data-pr-section="pr-review-section"]').textContent = count ? `提交审查 · ${count}` : '提交审查';
        bodyEl.querySelectorAll('.pr-inline-marker.is-pending').forEach((badge) => badge.remove());
        if (!stale && count) {
          const counts = new Map();
          for (const item of pendingComments) {
            const key = `[data-pr-diff-file="${CSS.escape(item.path)}"][data-pr-diff-side="${item.side}"][data-pr-diff-line="${item.line}"]`;
            counts.set(key, (counts.get(key) || 0) + 1);
          }
          for (const [selector, total] of counts) {
            const row = bodyEl.querySelector(selector);
            if (!row) continue;
            const badge = document.createElement('span');
            badge.className = 'pr-inline-marker is-pending';
            badge.textContent = `待提 ${total}`;
            row.appendChild(badge);
          }
        }
        syncDraft();
      };
      const render = () => {
        const pr = data.pr || {};
        syncViewedStorage(pr.headSha);
        openExternalBtn.hidden = !pr.url;
        const badges = [pr.state, pr.draft ? '草稿' : '', pr.reviewDecision].filter(Boolean);
        const labels = Array.isArray(pr.labels) ? pr.labels : [];
        const reviewRequests = Array.isArray(pr.reviewRequests) ? pr.reviewRequests : [];
        const inlineComments = Array.isArray(data.inlineComments) ? data.inlineComments : [];
        const reviewThreads = Array.isArray(data.reviewThreads)
          ? data.reviewThreads
          : inlineComments.map((item, idx) => ({
              key: `comment-${item.id || idx}`,
              threadId: null,
              rootCommentId: item.id || null,
              path: item.path,
              line: item.line,
              side: item.side || 'RIGHT',
              startLine: item.startLine || null,
              startSide: item.startSide || null,
              outdated: Boolean(item.outdated),
              resolved: false,
              canResolve: false,
              comments: [item],
            }));
        const unresolvedCount = reviewThreads.filter((item) => !item.resolved).length;
        const resolvedCount = reviewThreads.length - unresolvedCount;
        const threadNav = nav.querySelector('[data-pr-section="pr-threads-section"]');
        threadNav.hidden = !reviewThreads.length;
        threadNav.textContent = `线程 · ${unresolvedCount} 未解决`;
        const repoLabels = Array.isArray(data.repoLabels) ? data.repoLabels : [];
        const partialErrors = (Array.isArray(data.apiErrors) ? data.apiErrors : []).filter(
          (item) => item && item.area !== 'diff',
        );
        const partialNoticeHtml = partialErrors.length
          ? `<div class="gh-notice is-error">部分 GitHub 数据读取失败：${partialErrors
              .map((item) => esc(`${item.label || item.area || 'GitHub 数据'}: ${item.message || '未知错误'}`))
              .join('；')}</div>`
          : data.inlineCommentsTruncated || data.repoLabelsTruncated || data.reviewThreadsTruncated
            ? '<div class="gh-notice">部分评论、标签或审阅线程超过分页上限，列表可能不完整</div>'
            : '';
        const checks = Array.isArray(pr.checks) ? pr.checks : [];
        const commits = Array.isArray(pr.commits) ? pr.commits : [];
        const isOpen = String(pr.state || '').toUpperCase() === 'OPEN';
        const parsedBlocks = data.diff && !data.diffError ? parsePullRequestDiff(data.diff) : [];
        const diffFiles = new Set(parsedBlocks.map((block) => block.file).filter(Boolean));
        if (!diffFiles.has(diffFileFilter)) diffFileFilter = '';
        nav.querySelector('[data-pr-section="pr-changes"]').textContent = `文件变更 · ${diffFiles.size}`;
        const discussion = [
          ...(Array.isArray(pr.reviews) ? pr.reviews.map((item) => ({ ...item, kind: 'review' })) : []),
          ...(Array.isArray(pr.comments) ? pr.comments.map((item) => ({ ...item, kind: 'comment' })) : []),
        ]
          .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
          .slice(-20);
        const filesHtml =
          Array.isArray(pr.files) && pr.files.length
            ? `<details class="pr-files"><summary>变更文件（${pr.files.length}）</summary><ul>${pr.files.map((file) => {
                const path = esc(file.path);
                const link = diffFiles.has(file.path)
                  ? `<button class="link-btn pr-thread-jump" type="button" data-pr-jump-file="${path}"><code>${path}</code></button>`
                  : `<code>${path}</code> <span class="gh-meta-sub">无可用 Diff</span>`;
                return `<li>${link} <span class="gh-meta-sub">+${file.additions} −${file.deletions}</span></li>`;
              }).join('')}</ul></details>`
            : '';
        const commitsHtml = commits.length
          ? `<details class="pr-commits" open><summary>提交（${commits.length}）</summary><div class="gh-list">${commits
              .map((commit) => {
                const url = /^https:\/\//i.test(String(commit.url || '')) ? String(commit.url) : '';
                const tag = url ? 'button' : 'div';
                const attrs = url ? ` type="button" data-open-url="${esc(url)}" title="${esc(url)}"` : '';
                return `<${tag} class="gh-row"${attrs}>
                  <span class="gh-row-dot is-commit">●</span>
                  <span class="gh-row-main">
                    <span class="gh-row-title">${esc(commit.title || commit.shortSha || '')}</span>
                    <span class="gh-row-sub">${esc(commit.shortSha || '')}${commit.author ? ` · ${esc(commit.author)}` : ''}${commit.date ? ` · ${esc(formatRelativeTime(commit.date))}` : ''}</span>
                  </span>
                  ${url ? '<span class="gh-row-arrow">↗</span>' : ''}
                </${tag}>`;
              })
              .join('')}</div></details>`
          : '';
        const checksHtml = checks.length
          ? `<div class="gh-section">
              <div class="gh-section-head"><span>Checks</span><span class="gh-count">${checks.length}</span></div>
              <div class="gh-list">${checks
                .map((check) => {
                  const tone = githubCheckTone(check);
                  const mark = tone === 'running' ? '…' : tone === 'failure' ? '✗' : '●';
                  const url = /^https:\/\//i.test(String(check.url || '')) ? String(check.url) : '';
                  const tag = url ? 'button' : 'div';
                  const attrs = url ? ` type="button" data-open-url="${esc(url)}" title="${esc(url)}"` : '';
                  return `<${tag} class="gh-row"${attrs}>
                    <span class="gh-row-dot is-${tone}">${mark}</span>
                    <span class="gh-row-main">
                      <span class="gh-row-title">${esc(check.name)}${check.workflow ? `<span class="gh-label">${esc(check.workflow)}</span>` : ''}</span>
                      <span class="gh-row-sub">${esc(githubCheckLabel(check))}</span>
                    </span>
                    ${url ? '<span class="gh-row-arrow">↗</span>' : ''}
                  </${tag}>`;
                })
                .join('')}</div>
            </div>`
          : '';
        bodyEl.innerHTML = `
          <div class="pr-detail-head">
            <div class="pr-detail-title">${esc(pr.title || `PR #${number}`)}</div>
            <div class="pr-badges">${badges.map((badge) => `<span class="magpie-badge">${esc(badge)}</span>`).join('')}<span class="gh-meta-sub">${esc(pr.author || '')}${pr.createdAt ? ` · ${esc(formatRelativeTime(pr.createdAt))}` : ''}</span></div>
            <div class="gh-meta-sub">${esc(pr.baseBranch || '?')} ← ${esc(pr.headBranch || '?')} · +${pr.additions || 0} -${pr.deletions || 0} · ${pr.changedFiles || 0} 个文件${pr.mergeable ? ` · 可合并：${esc(pr.mergeable)}` : ''}${pr.mergeStateStatus ? ` · 合并状态：${esc(pr.mergeStateStatus)}` : ''}</div>
          </div>
          ${pr.body ? `<pre class="pr-body">${esc(pr.body)}</pre>` : ''}
          ${commitsHtml}
          ${checksHtml}
          ${filesHtml}
          ${partialNoticeHtml}
          <div class="gh-section pr-manage-section">
            <div class="gh-section-head">
              <span>标签、审查人与状态</span>
              <span class="gh-section-actions">
                <button class="link-btn" type="button" id="pr-draft-toggle" data-next-draft="${pr.draft ? '0' : '1'}" ${isOpen ? '' : 'disabled'}>${pr.draft ? '标记为可审查' : '转为草稿'}</button>
                ${pr.state === 'MERGED' ? '' : `<button class="link-btn" type="button" id="pr-state-toggle" data-next-state="${isOpen ? 'close' : 'reopen'}">${isOpen ? '关闭 PR' : '重新打开 PR'}</button>`}
              </span>
            </div>
            <div class="pr-meta-line">
              <span class="pr-meta-label">标签</span>
              <span class="pr-meta-chips">${
                labels.length
                  ? labels
                      .map(
                        (label) =>
                          `<span class="gh-label pr-meta-chip">${esc(label)}<button class="pr-chip-remove" type="button" data-pr-remove-label="${esc(label)}" title="移除标签" aria-label="移除标签 ${esc(label)}">×</button></span>`,
                      )
                      .join('')
                  : '<span class="gh-meta-sub">暂无标签</span>'
              }</span>
            </div>
            <div class="cwd-row pr-meta-add-row">
              <input class="text-input" id="pr-add-label" type="text" list="pr-label-options" placeholder="添加标签（逗号分隔，例如 bug, ui）" autocomplete="off" />
              <datalist id="pr-label-options">${repoLabels.map((name) => `<option value="${esc(name)}"></option>`).join('')}</datalist>
              <button class="btn btn-mini" type="button" id="pr-add-label-btn">添加标签</button>
            </div>
            <div class="pr-meta-line">
              <span class="pr-meta-label">请求审查人</span>
              <span class="pr-meta-chips">${
                reviewRequests.length
                  ? reviewRequests
                      .map(
                        (reviewer) =>
                          `<span class="gh-label pr-meta-chip">${esc(reviewer)}<button class="pr-chip-remove" type="button" data-pr-remove-reviewer="${esc(reviewer)}" title="移除审查请求" aria-label="移除审查请求 ${esc(reviewer)}">×</button></span>`,
                      )
                      .join('')
                  : '<span class="gh-meta-sub">暂无审查请求</span>'
              }</span>
            </div>
            <div class="cwd-row pr-meta-add-row">
              <input class="text-input" id="pr-add-reviewer" type="text" placeholder="添加审查人 GitHub 登录名（逗号分隔）" autocomplete="off" />
              <button class="btn btn-mini" type="button" id="pr-add-reviewer-btn">请求审查</button>
            </div>
            <div class="window-hint" id="pr-meta-hint"></div>
            <div class="form-error" id="pr-meta-error" hidden></div>
          </div>
          <div class="gh-section pr-changes">
            <div class="gh-section-head">
              <span>Diff ${data.truncated ? '· 已截断' : ''}</span>
              ${parsedBlocks.length ? `<div class="gh-diff-head-tools">
                <span class="gh-meta-sub" id="pr-viewed-progress" role="status"></span>
                <label class="pr-file-viewed"><input type="checkbox" id="pr-unviewed" ${onlyUnviewed ? 'checked' : ''}>只看未审</label>
                <label class="pr-file-viewed"><input type="checkbox" id="pr-wrap" ${wrapLines ? 'checked' : ''}>自动换行</label>
                ${diffFiles.size > 1 ? `<select class="text-input pr-diff-filter" id="pr-diff-file-filter" aria-label="按文件过滤 Diff"><option value="">全部文件（${diffFiles.size}）</option>${[...diffFiles].map((file) => `<option value="${esc(file)}" ${diffFileFilter === file ? 'selected' : ''}>${esc(file)}</option>`).join('')}</select>` : ''}
              </div>` : ''}
            </div>
            <div class="project-empty" id="pr-filter-empty" role="status" hidden>当前范围已全部审阅，取消「只看未审」可重新查看。</div>
            ${
              data.diffError
                ? `<div class="gh-notice is-error">读取 Diff 失败：${esc(data.diffError)}</div>`
                : data.diff
                  ? `<div id="pr-diff-container" class="pr-diff-blocks" tabindex="0" aria-label="代码变更">${renderPullRequestDiff(parsedBlocks, inlineComments, viewedFiles)}</div>`
                  : '<div class="project-empty">没有可显示的 Diff</div>'
            }
            <div class="pr-inline-composer">
              <label class="form-label" for="pr-inline-body">
                <span>行内评论</span>
                <span class="hint" id="pr-inline-target">点击或 ↑↓ + Enter 选行 · 按住 Shift 选多行</span>
              </label>
              <textarea class="text-input pr-textarea" id="pr-inline-body" rows="3" placeholder="针对所选行的审查评论，或插入代码修改建议…"></textarea>
              <div class="config-actions">
                <button class="btn btn-primary btn-mini" type="button" id="pr-inline-submit">立即发表</button>
                <button class="btn btn-mini" type="button" id="pr-inline-queue">加入待提交审查</button>
                <button class="btn btn-mini" type="button" id="pr-inline-suggest" disabled title="将所选新代码行插入 GitHub suggestion 块">插入代码建议</button>
                <span class="window-hint" id="pr-inline-hint"></span>
              </div>
              <div class="form-error" id="pr-inline-error" hidden></div>
            </div>
          </div>
          ${
            reviewThreads.length
              ? `<div class="gh-section pr-threads-section">
                  <div class="gh-section-head">
                    <span>审查线程</span>
                    <span class="gh-section-actions">
                      <button class="link-btn ${threadFilter === 'all' ? 'is-active' : ''}" type="button" data-pr-thread-filter="all">全部（${reviewThreads.length}）</button>
                      <button class="link-btn ${threadFilter === 'unresolved' ? 'is-active' : ''}" type="button" data-pr-thread-filter="unresolved">未解决（${unresolvedCount}）</button>
                      <button class="link-btn ${threadFilter === 'resolved' ? 'is-active' : ''}" type="button" data-pr-thread-filter="resolved">已解决（${resolvedCount}）</button>
                    </span>
                  </div>
                  <div class="gh-list">${reviewThreads
                          .map((thread) => {
                            const loc = formatInlineLocation(thread);
                            const commentsList = (thread.comments || [])
                              .map(
                                (item) => `
                              <div class="pr-thread-comment">
                                <div class="pr-comment-head">${esc(item.author || '未知')}${item.createdAt ? ` · ${esc(formatRelativeTime(item.createdAt))}` : ''}</div>
                                <div class="pr-comment-body">${esc(item.body || '')}</div>
                              </div>`,
                              )
                              .join('');
                            const replyId = thread.rootCommentId;
                            return `
                            <div class="pr-comment pr-thread-card ${thread.resolved ? 'is-resolved' : ''}">
                              <div class="pr-thread-head">
                                <span class="pr-thread-loc">
                                  <button class="link-btn pr-thread-jump" type="button" data-pr-jump-file="${esc(thread.path)}" data-pr-jump-line="${thread.outdated ? '' : thread.line}" data-pr-jump-side="${esc(thread.side || 'RIGHT')}" title="${thread.outdated ? '已过期，仅定位文件' : '跳转到 Diff 对应位置'}"><code>${esc(loc)}</code></button>
                                  ${thread.resolved ? '<span class="gh-label is-resolved">已解决</span>' : '<span class="gh-label is-unresolved">未解决</span>'}
                                  ${thread.outdated ? '<span class="gh-draft">已过期</span>' : ''}
                                </span>
                                <span class="pr-thread-actions">
                                  ${replyId ? `<button class="link-btn" type="button" data-pr-reply-toggle="${replyId}">回复</button>` : ''}
                                  ${
                                    thread.canResolve
                                      ? `<button class="link-btn" type="button" data-pr-thread-resolve="${esc(thread.threadId)}" data-pr-next-resolved="${thread.resolved ? '0' : '1'}">${thread.resolved ? '重新打开' : '标记解决'}</button>`
                                      : ''
                                  }
                                </span>
                              </div>
                              <div class="pr-thread-comments">${commentsList}</div>
                              ${
                                replyId
                                  ? `<div class="pr-reply-box" data-pr-reply-box="${replyId}" hidden>
                                      <textarea class="text-input pr-textarea" rows="2" aria-label="回复 ${esc(loc)}" placeholder="回复此审查线程…"></textarea>
                                      <div class="config-actions">
                                        <button class="btn btn-primary btn-mini" type="button" data-pr-reply-submit="${replyId}">发送回复</button>
                                      </div>
                                      <div class="form-error pr-reply-error" hidden></div>
                                    </div>`
                                  : ''
                              }
                            </div>`;
                          })
                          .join('')}</div>
                  <div class="project-empty" role="status" hidden>当前筛选条件下没有审查线程</div>
                </div>`
              : ''
          }
          ${
            discussion.length
              ? `<div class="gh-section"><div class="gh-section-head"><span>评论与审查</span><span class="gh-count">${discussion.length}</span></div><div class="gh-list">${discussion
                  .map(
                    (item) => `
                <div class="pr-comment">
                  <div class="pr-comment-head">${esc(item.author || '未知')}${item.kind === 'review' && item.state ? ` · ${esc(item.state)}` : ''}${item.createdAt ? ` · ${esc(formatRelativeTime(item.createdAt))}` : ''}</div>
                  <div class="pr-comment-body">${esc(item.body || '')}</div>
                </div>`,
                  )
                  .join('')}</div></div>`
              : ''
          }
          <div class="gh-section pr-review-section">
            <div class="gh-section-head">
              <span>提交审查</span>
              <button class="link-btn is-danger" type="button" id="pr-clear-pending" hidden>清空队列</button>
            </div>
            <div class="gh-notice" role="alert" id="pr-queue-warning" hidden>PR 版本已变化，旧版评论不会提交到新代码。请复制需要保留的内容，移除旧评论后重新选行。</div>
            <div class="gh-list pr-pending-list" id="pr-queue"></div>
            <div class="settings-grid">
              <div>
                <label class="form-label" for="pr-review-action"><span>操作</span></label>
                <select class="text-input" id="pr-review-action">
                  <option value="comment">评论（Comment）</option>
                  <option value="approve">批准（Approve）</option>
                  <option value="request-changes">请求修改（Request changes）</option>
                </select>
              </div>
            </div>
            <label class="form-label" for="pr-review-body"><span>审查总评</span><span class="hint" id="pr-review-required"></span></label>
            <textarea class="text-input pr-textarea" id="pr-review-body" rows="3" placeholder="写下审查总评…"></textarea>
            <div class="config-actions">
              <button class="btn btn-primary btn-mini" type="button" id="pr-review-submit">提交审查</button>
              <span class="window-hint" id="pr-review-hint"></span>
            </div>
            <div class="form-error" id="pr-review-error" hidden></div>
          </div>
          <div class="gh-section pr-merge-section">
            <div class="gh-section-head"><span>合并 Pull Request</span><span class="magpie-badge">${esc(pr.state || 'OPEN')}</span></div>
            <div class="settings-grid">
              <div>
                <label class="form-label" for="pr-merge-method"><span>合并方式</span></label>
                <select class="text-input" id="pr-merge-method" ${String(pr.state || '').toUpperCase() !== 'OPEN' ? 'disabled' : ''}>
                  <option value="merge">Merge commit</option>
                  <option value="squash">Squash and merge</option>
                  <option value="rebase">Rebase and merge</option>
                </select>
              </div>
              <div class="pr-draft-row">
                <label class="settings-check"><input type="checkbox" id="pr-merge-delete-branch" ${String(pr.state || '').toUpperCase() !== 'OPEN' ? 'disabled' : ''} /><span>合并后删除本地及远程分支</span></label>
              </div>
            </div>
            <div class="config-actions">
              <button class="btn btn-primary btn-mini" type="button" id="pr-merge-submit" ${String(pr.state || '').toUpperCase() !== 'OPEN' ? 'disabled' : ''}>合并 PR</button>
              <button class="btn btn-mini" type="button" id="pr-checkout-btn">Checkout 到本地</button>
              <span class="window-hint" id="pr-merge-hint"></span>
            </div>
            <div class="form-error" id="pr-merge-error" hidden></div>
          </div>`;
        revision = pr.headSha || Symbol('unverified PR revision');
        inlineTarget = draft.target?.revision === revision ? draft.target : null;
        inlineAnchor = null;
        nav.hidden = false;
        updateFiles();
        updateThreadFilter();
        updateQueue();
        for (const box of bodyEl.querySelectorAll('[data-pr-reply-box]')) {
          const reply = draft.replies.get(box.dataset.prReplyBox);
          if (!reply) continue;
          box.hidden = false;
          box.querySelector('textarea').value = reply;
        }
        const inlineBodyEl = bodyEl.querySelector('#pr-inline-body');
        inlineBodyEl.value = draft.inline;
        const inlineSubmitBtn = bodyEl.querySelector('#pr-inline-submit');
        const inlineQueueBtn = bodyEl.querySelector('#pr-inline-queue');
        const inlineSuggestBtn = bodyEl.querySelector('#pr-inline-suggest');
        const inlineHintEl = bodyEl.querySelector('#pr-inline-hint');
        const inlineErrorEl = bodyEl.querySelector('#pr-inline-error');
        if (inlineTarget) {
          bodyEl.querySelector('#pr-inline-target').textContent = formatInlineLocation(inlineTarget);
          inlineSuggestBtn.disabled = !inlineTarget.codeLines;
        } else if (draft.inline) {
          inlineHintEl.textContent = '已恢复草稿，请重新选择要评论的行';
        }
        inlineSuggestBtn?.addEventListener('click', () => {
          inlineErrorEl.hidden = true;
          if (!inlineTarget?.codeLines) {
            inlineErrorEl.textContent = '请先选择右侧（新代码）Diff 行以生成代码修改建议';
            inlineErrorEl.hidden = false;
            return;
          }
          const blockText = buildCodeSuggestionFence(inlineTarget.codeLines);
          const current = inlineBodyEl.value;
          const prefix = current && !current.endsWith('\n') ? `${current}\n` : current;
          inlineBodyEl.value = `${prefix}${blockText}\n`;
          inlineBodyEl.dispatchEvent(new Event('input', { bubbles: true }));
          inlineBodyEl.focus();
        });
        inlineQueueBtn?.addEventListener('click', () => {
          inlineErrorEl.hidden = true;
          if (!inlineTarget) {
            inlineErrorEl.textContent = '请先点击上方 Diff 行选择文件与行号';
            inlineErrorEl.hidden = false;
            return;
          }
          const bodyText = inlineBodyEl.value.trim();
          if (!bodyText) {
            inlineErrorEl.textContent = '请填写行内评论内容';
            inlineErrorEl.hidden = false;
            inlineBodyEl.focus();
            return;
          }
          if (pendingComments.length >= 50) {
            inlineErrorEl.textContent = '单次审查最多暂存 50 条行内评论';
            inlineErrorEl.hidden = false;
            return;
          }
          draft.queueRevision = revision;
          pendingComments.push({
            path: inlineTarget.file,
            line: inlineTarget.line,
            side: inlineTarget.side,
            ...(inlineTarget.startLine && inlineTarget.startLine < inlineTarget.line
              ? { startLine: inlineTarget.startLine, startSide: inlineTarget.startSide || inlineTarget.side }
              : {}),
            body: bodyText,
          });
          showToast({
            tone: 'info',
            title: '已加入待提交审查',
            text: formatInlineLocation(inlineTarget),
            timeout: 2200,
          });
          draft.inline = '';
          inlineBodyEl.value = '';
          draft.target = null;
          updateQueue();
        });
        inlineSubmitBtn.addEventListener('click', async () => {
          inlineErrorEl.hidden = true;
          if (!inlineTarget) {
            inlineErrorEl.textContent = '请先点击上方 Diff 行选择文件与行号';
            inlineErrorEl.hidden = false;
            return;
          }
          const bodyText = inlineBodyEl.value.trim();
          if (!bodyText) {
            inlineErrorEl.textContent = '请填写行内评论内容';
            inlineErrorEl.hidden = false;
            inlineBodyEl.focus();
            return;
          }
          inlineSubmitBtn.disabled = true;
          if (inlineQueueBtn) inlineQueueBtn.disabled = true;
          inlineHintEl.textContent = '正在发表行内评论…';
          try {
            await runMutation('/api/github/pr/comment', {
              method: 'POST',
              body: {
                path: projectPath,
                number,
                file: inlineTarget.file,
                line: inlineTarget.line,
                side: inlineTarget.side,
                ...(inlineTarget.startLine && inlineTarget.startLine < inlineTarget.line
                  ? { startLine: inlineTarget.startLine, startSide: inlineTarget.startSide || inlineTarget.side }
                  : {}),
                body: bodyText,
                commitId: pr.headSha || '',
              },
            });
            showToast({
              tone: 'success',
              title: '行内评论已发表',
              text: formatInlineLocation(inlineTarget),
              timeout: 2800,
            });
            draft.inline = '';
            draft.target = null;
            syncDraft();
            await load();
          } catch (err) {
            inlineSubmitBtn.disabled = false;
            if (inlineQueueBtn) inlineQueueBtn.disabled = staleQueue();
            inlineHintEl.textContent = '';
            inlineErrorEl.textContent = err?.message || '发表行内评论失败';
            inlineErrorEl.hidden = false;
          }
        });
        const actionEl = bodyEl.querySelector('#pr-review-action');
        const reviewBodyEl = bodyEl.querySelector('#pr-review-body');
        reviewBodyEl.value = draft.summary;
        const submitBtn = bodyEl.querySelector('#pr-review-submit');
        const reviewErrorEl = bodyEl.querySelector('#pr-review-error');
        submitBtn.addEventListener('click', async () => {
          reviewErrorEl.hidden = true;
          const action = actionEl.value;
          const body = reviewBodyEl.value.trim();
          if (!pendingComments.length && (action === 'comment' || action === 'request-changes') && !body) {
            reviewErrorEl.textContent = '评论或请求修改时必须填写审查总评，或先添加待提交行内评论';
            reviewErrorEl.hidden = false;
            reviewBodyEl.focus();
            return;
          }
          submitBtn.disabled = true;
          submitBtn.textContent = '提交中…';
          const queuedCount = pendingComments.length;
          try {
            await runMutation('/api/github/pr/review', {
              method: 'POST',
              body: {
                path: projectPath,
                number,
                action,
                body,
                ...(queuedCount ? { comments: pendingComments, commitId: pr.headSha || '' } : {}),
              },
            });
            pendingComments.length = 0;
            draft.summary = '';
            syncDraft();
            showToast({
              tone: 'success',
              title: '审查已提交',
              text: `#${number} · ${action}${queuedCount ? ` · ${queuedCount} 条行内评论` : ''}`,
              timeout: 3200,
            });
            await load();
          } catch (err) {
            submitBtn.disabled = false;
            submitBtn.textContent = queuedCount ? `提交审查（含 ${queuedCount} 条行内评论）` : '提交审查';
            reviewErrorEl.textContent = err?.message || '提交审查失败';
            reviewErrorEl.hidden = false;
          }
        });
        const mergeMethodEl = bodyEl.querySelector('#pr-merge-method');
        const mergeDeleteEl = bodyEl.querySelector('#pr-merge-delete-branch');
        const mergeBtn = bodyEl.querySelector('#pr-merge-submit');
        const checkoutBtn = bodyEl.querySelector('#pr-checkout-btn');
        const mergeErrorEl = bodyEl.querySelector('#pr-merge-error');
        const mergeHintEl = bodyEl.querySelector('#pr-merge-hint');
        let mergeArmed = false;
        const disarmMerge = () => {
          mergeArmed = false;
          mergeBtn.classList.remove('btn-danger', 'is-armed');
          mergeBtn.textContent = '合并 PR';
          mergeHintEl.textContent = '';
        };
        mergeMethodEl.addEventListener('change', disarmMerge);
        mergeDeleteEl.addEventListener('change', disarmMerge);
        const setMergeError = (message = '') => {
          mergeErrorEl.textContent = message;
          mergeErrorEl.hidden = !message;
        };
        mergeBtn.addEventListener('click', async () => {
          setMergeError('');
          if (String(pr.state || '').toUpperCase() !== 'OPEN') return;
          if (!mergeArmed) {
            mergeArmed = true;
            mergeBtn.textContent = `确认合并（${mergeMethodEl.value}）`;
            mergeBtn.classList.add('btn-danger', 'is-armed');
            mergeHintEl.textContent = mergeDeleteEl.checked ? '再次点击确认合并并删除本地及远程分支' : '再次点击确认合并';
            return;
          }
          mergeBtn.disabled = true;
          mergeHintEl.textContent = '正在合并…';
          try {
            await runMutation('/api/github/pr/merge', {
              method: 'POST',
              body: {
                path: projectPath,
                number,
                method: mergeMethodEl.value,
                deleteBranch: mergeDeleteEl.checked,
              },
            });
            showToast({ tone: 'success', title: 'Pull Request 已合并', text: `#${number} · ${mergeMethodEl.value}`, timeout: 3200 });
            await load();
          } catch (err) {
            mergeBtn.disabled = false;
            disarmMerge();
            setMergeError(err?.message || '合并 PR 失败');
          }
        });
        checkoutBtn.addEventListener('click', async () => {
          setMergeError('');
          mergeHintEl.textContent = '正在 Checkout PR 分支…';
          checkoutBtn.disabled = true;
          try {
            const result = await runMutation('/api/github/pr/checkout', {
              method: 'POST',
              body: { path: projectPath, number },
            });
            showToast({
              tone: 'success',
              title: '已 Checkout PR 分支',
              text: result?.output ? String(result.output).replace(/\s+/g, ' ').slice(0, 120) : `#${number}`,
              timeout: 3600,
            });
            mergeHintEl.textContent = '已 Checkout 到本地';
            scheduleSessionsRefresh(300);
          } catch (err) {
            mergeHintEl.textContent = '';
            setMergeError(err?.message || 'Checkout PR 失败');
          } finally {
            checkoutBtn.disabled = false;
          }
        });
      };
      const load = async () => {
        if (!modal.isConnected) return;
        const seq = ++loadSeq;
        bodyEl.innerHTML = '<div class="project-empty">正在读取 Pull Request…</div>';
        nav.hidden = true;
        openExternalBtn.hidden = true;
        try {
          const nextData = await apiFetch(`/api/github/pr?path=${encodeURIComponent(projectPath)}&number=${number}`);
          if (!modal.isConnected || seq !== loadSeq) return;
          data = nextData;
          render();
        } catch (err) {
          if (!modal.isConnected || seq !== loadSeq) return;
          bodyEl.innerHTML = `<div class="form-error" role="alert">${esc(err?.message || '读取 Pull Request 失败')}</div><button class="btn btn-mini" type="button">重新加载</button>`;
          bodyEl.querySelector('button').addEventListener('click', load);
        }
      };
      load();
    },
  });
}

function runStepIcon(step) {
  if (step.conclusion === 'success') return '✓';
  if (['failure', 'timed_out', 'startup_failure'].includes(step.conclusion)) return '✗';
  if (step.conclusion === 'skipped') return '–';
  if (step.status === 'in_progress') return '…';
  return '○';
}

function openCreateIssueModal(projectPath) {
  if (!projectPath) {
    showToast({ tone: 'warning', title: '未选择工程', text: '请先选择当前工程。' });
    return;
  }
  const html = `
    ${modalHeader('新建 GitHub Issue', `仓库：${projectNameOf(projectPath)}`)}
    <form class="modal-form" id="issue-create-form" novalidate>
      <div class="modal-body">
        <label class="form-label" for="issue-create-title"><span>标题</span><span class="hint">最多 256 字符</span></label>
        <input class="text-input" id="issue-create-title" type="text" maxlength="256" placeholder="Issue 标题" autocomplete="off" autofocus />
        <label class="form-label" for="issue-create-body"><span>正文</span><span class="hint">可选，最多 20000 字符</span></label>
        <textarea class="text-input pr-textarea" id="issue-create-body" rows="8" placeholder="描述问题、复现步骤或需求…"></textarea>
        <div class="form-error" id="issue-create-error" hidden></div>
      </div>
      <div class="modal-foot">
        <button class="btn btn-ghost" type="button" data-modal-close>取消</button>
        <button class="btn btn-primary" type="submit" id="issue-create-submit">创建 Issue</button>
      </div>
    </form>`;
  openModal({
    html,
    onMount(modal, close) {
      const form = modal.querySelector('#issue-create-form');
      const titleEl = modal.querySelector('#issue-create-title');
      const bodyEl = modal.querySelector('#issue-create-body');
      const errorEl = modal.querySelector('#issue-create-error');
      const submitBtn = modal.querySelector('#issue-create-submit');
      const setError = (message = '') => {
        errorEl.textContent = message;
        errorEl.hidden = !message;
      };
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const title = titleEl.value.trim();
        if (!title) {
          setError('请填写 Issue 标题');
          titleEl.focus();
          return;
        }
        setError('');
        submitBtn.disabled = true;
        submitBtn.textContent = '创建中…';
        try {
          const result = await apiFetch('/api/github/issue/create', {
            method: 'POST',
            body: { path: projectPath, title, body: bodyEl.value },
          });
          close({ restoreFocus: false, silent: true });
          showToast({ tone: 'success', title: 'Issue 已创建', text: result.url || '', timeout: 4200 });
          if (result.number) openIssueModal(projectPath, Number(result.number));
          else if (result.url) openExternal(result.url);
        } catch (err) {
          submitBtn.disabled = false;
          submitBtn.textContent = '创建 Issue';
          setError(err?.message || '创建 Issue 失败');
        }
      });
    },
  });
}

function openIssueModal(projectPath, number) {
  const html = `
    ${modalHeader(`Issue #${number}`, `仓库：${projectNameOf(projectPath)}`)}
    <div class="modal-body" id="issue-detail-body"><div class="project-empty">正在读取 Issue…</div></div>
    <div class="modal-foot">
      <button class="btn btn-ghost" type="button" id="issue-send-context" title="将 Issue 正文与评论发送到 Agent 窗格">发给 Agent</button>
      <button class="btn btn-ghost" type="button" id="issue-open-external" hidden>在 GitHub 打开</button>
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    onMount(modal) {
      const bodyEl = modal.querySelector('#issue-detail-body');
      const openExternalBtn = modal.querySelector('#issue-open-external');
      let data = null;
      let loadSeq = 0;
      let mutationBusy = false;
      const runMutation = async (url, options) => {
        if (mutationBusy) {
          const busyError = new Error('操作进行中，请稍候');
          busyError.code = 'BUSY';
          throw busyError;
        }
        mutationBusy = true;
        try {
          return await apiFetch(url, options);
        } finally {
          mutationBusy = false;
        }
      };
      bodyEl.addEventListener(
        'click',
        (event) => {
          if (mutationBusy && event.target.closest?.('button')) {
            event.preventDefault();
            event.stopImmediatePropagation();
          }
        },
        true,
      );
      let keepEditOpen = false;
      openExternalBtn.addEventListener('click', () => {
        if (data?.issue?.url && /^https:\/\//i.test(data.issue.url)) openExternal(data.issue.url);
      });
      modal.querySelector('#issue-send-context')?.addEventListener('click', () => {
        if (!data?.issue) {
          showToast({ tone: 'info', title: 'Issue 详情仍在加载中，请稍候' });
          return;
        }
        const issue = data.issue;
        const comments = (Array.isArray(issue.comments) ? issue.comments : [])
          .slice(0, 30)
          .map((c) => `- @${c.author || '未知'}: ${sanitizeContextText(c.body || '').slice(0, 800)}`)
          .join('\n');
        openContextBridgeModal(
          [
            {
              kind: 'issue',
              title: `Issue #${issue.number || number} ${issue.title || ''}`,
              url: issue.url || '',
              meta: [`状态：${issue.state || '未知'}`, issue.author ? `作者：${issue.author}` : ''].filter(Boolean),
              content: issue.body || '（无正文）',
            },
            ...(comments
              ? [{ kind: 'comment', title: `Issue #${issue.number || number} 评论`, content: comments }]
              : []),
          ],
          {
            instruction: '请分析这个 Issue 描述的问题；如果涉及当前项目代码，请先定位相关实现并给出复现或修复方案。',
            title: '发送 Issue 到 Agent',
          },
        );
      });
      const load = async () => {
        if (!modal.isConnected) return;
        const seq = ++loadSeq;
        bodyEl.innerHTML = '<div class="project-empty">正在读取 Issue…</div>';
        try {
          const nextData = await apiFetch(`/api/github/issue?path=${encodeURIComponent(projectPath)}&number=${number}`);
          if (!modal.isConnected || seq !== loadSeq) return;
          data = nextData;
          const issue = data.issue || {};
          openExternalBtn.hidden = !issue.url;
          const repoLabels = Array.isArray(data.repoLabels) ? data.repoLabels : [];
          const labels = Array.isArray(issue.labels) ? issue.labels : [];
          const assignees = Array.isArray(issue.assignees) ? issue.assignees : [];
          const badges = [issue.state, issue.stateReason].filter(Boolean);
          const comments = Array.isArray(issue.comments) ? issue.comments : [];
          const labelsHtml = labels.map((label) => `<span class="gh-label">${esc(label)}</span>`).join('');
          const assigneesHtml = assignees.map((name) => `<span class="gh-label">@${esc(name)}</span>`).join('');
          const labelChips = labels.length
            ? labels
                .map(
                  (label) =>
                    `<span class="gh-label pr-meta-chip">${esc(label)}<button class="pr-chip-remove" type="button" data-issue-remove-label="${esc(label)}" title="移除标签" aria-label="移除标签 ${esc(label)}">×</button></span>`,
                )
                .join('')
            : '<span class="gh-meta-sub">暂无标签</span>';
          const assigneeChips = assignees.length
            ? assignees
                .map(
                  (name) =>
                    `<span class="gh-label pr-meta-chip">@${esc(name)}<button class="pr-chip-remove" type="button" data-issue-remove-assignee="${esc(name)}" title="取消指派" aria-label="取消指派 ${esc(name)}">×</button></span>`,
                )
                .join('')
            : '<span class="gh-meta-sub">暂无指派人</span>';
          bodyEl.innerHTML = `
            <div class="pr-detail-head">
              <div class="pr-detail-title">${esc(issue.title || `Issue #${number}`)}</div>
              <div class="pr-badges">${badges.map((badge) => `<span class="magpie-badge">${esc(badge)}</span>`).join('')}${labelsHtml}${assigneesHtml}<span class="gh-meta-sub">${esc(issue.author || '未知')}${issue.createdAt ? ` · ${esc(formatRelativeTime(issue.createdAt))}` : ''}</span></div>
            </div>
            ${issue.body ? `<pre class="pr-body">${esc(issue.body)}</pre>` : '<div class="project-empty">（无正文）</div>'}
            <details class="issue-edit-panel"${keepEditOpen ? ' open' : ''}>
              <summary>编辑 Issue（标题、正文、标签、指派人）</summary>
              <label class="form-label" for="issue-edit-title"><span>标题</span></label>
              <input class="text-input" id="issue-edit-title" type="text" maxlength="256" value="${esc(issue.title || '')}" autocomplete="off" />
              <label class="form-label" for="issue-edit-body"><span>正文</span><span class="hint">最多 20000 字符</span></label>
              <textarea class="text-input pr-textarea" id="issue-edit-body" rows="5">${esc(issue.body || '')}</textarea>
              <div class="config-actions">
                <button class="btn btn-primary btn-mini" type="button" id="issue-edit-save">保存标题与正文</button>
                <span class="window-hint" id="issue-edit-hint"></span>
              </div>
              <div class="pr-meta-line">
                <span class="pr-meta-label">标签</span>
                <span class="pr-meta-chips">${labelChips}</span>
              </div>
              <div class="cwd-row pr-meta-add-row">
                <input class="text-input" id="issue-edit-label" type="text" list="issue-label-options" placeholder="添加标签（逗号分隔）" autocomplete="off" />
                <datalist id="issue-label-options">${repoLabels.map((name) => `<option value="${esc(name)}"></option>`).join('')}</datalist>
                <button class="btn btn-mini" type="button" id="issue-edit-add-label">添加标签</button>
              </div>
              <div class="pr-meta-line">
                <span class="pr-meta-label">指派人</span>
                <span class="pr-meta-chips">${assigneeChips}</span>
              </div>
              <div class="cwd-row pr-meta-add-row">
                <input class="text-input" id="issue-edit-assignee" type="text" placeholder="指派人 GitHub 登录名（逗号分隔，@me 表示自己）" autocomplete="off" />
                <button class="btn btn-mini" type="button" id="issue-edit-add-assignee">指派</button>
              </div>
              <div class="form-error" id="issue-edit-error" hidden></div>
            </details>
            <div class="gh-section">
              <div class="gh-section-head"><span>评论</span><span class="gh-count">${comments.length}</span></div>
              ${
                comments.length
                  ? `<div class="gh-list">${comments
                      .map(
                        (item) => `
                  <div class="pr-comment">
                    <div class="pr-comment-head">${esc(item.author || '未知')}${item.createdAt ? ` · ${esc(formatRelativeTime(item.createdAt))}` : ''}</div>
                    <div class="pr-comment-body">${esc(item.body || '')}</div>
                  </div>`,
                      )
                      .join('')}</div>`
                  : '<div class="project-empty">暂无评论</div>'
              }
            </div>
            <div class="gh-section">
              <div class="gh-section-head"><span>添加评论</span></div>
              <textarea class="text-input pr-textarea" id="issue-comment-body" rows="3" placeholder="写下评论…"></textarea>
              <div class="config-actions">
                <button class="btn btn-primary btn-mini" type="button" id="issue-comment-submit">发表评论</button>
                <button class="btn btn-mini" type="button" id="issue-state-toggle">${String(issue.state || '').toUpperCase() === 'OPEN' ? '关闭 Issue' : '重新打开 Issue'}</button>
                <span class="window-hint" id="issue-action-hint"></span>
              </div>
              <div class="form-error" id="issue-action-error" hidden></div>
            </div>`;
          bodyEl.querySelector('.issue-edit-panel')?.addEventListener('toggle', (event) => {
            keepEditOpen = Boolean(event.currentTarget.open);
          });
          const editTitleEl = bodyEl.querySelector('#issue-edit-title');
          const editBodyEl = bodyEl.querySelector('#issue-edit-body');
          const editSaveBtn = bodyEl.querySelector('#issue-edit-save');
          const editLabelEl = bodyEl.querySelector('#issue-edit-label');
          const editAddLabelBtn = bodyEl.querySelector('#issue-edit-add-label');
          const editAssigneeEl = bodyEl.querySelector('#issue-edit-assignee');
          const editAddAssigneeBtn = bodyEl.querySelector('#issue-edit-add-assignee');
          const editErrorEl = bodyEl.querySelector('#issue-edit-error');
          const editHintEl = bodyEl.querySelector('#issue-edit-hint');
          const setEditError = (message = '') => {
            editErrorEl.textContent = message;
            editErrorEl.hidden = !message;
          };
          const requestIssueEdit = async (payload, button, successTitle, successText) => {
            setEditError('');
            if (editHintEl) editHintEl.textContent = '正在更新 Issue…';
            if (button) button.disabled = true;
            try {
              await runMutation('/api/github/issue/edit', {
                method: 'POST',
                body: { path: projectPath, number, ...payload },
              });
              showToast({
                tone: 'success',
                title: successTitle,
                text: successText || `Issue #${number}`,
                timeout: 2800,
              });
              await load();
            } catch (err) {
              if (button) button.disabled = false;
              if (editHintEl) editHintEl.textContent = '';
              setEditError(err?.message || '更新 Issue 失败');
            }
          };
          const submitLabelAdd = () => {
            const text = editLabelEl.value.trim();
            if (!text) {
              setEditError('请输入标签名称');
              editLabelEl.focus();
              return;
            }
            requestIssueEdit({ addLabels: text }, editAddLabelBtn, '已添加标签', text);
          };
          const submitAssigneeAdd = () => {
            const text = editAssigneeEl.value.trim();
            if (!text) {
              setEditError('请输入指派人 GitHub 登录名');
              editAssigneeEl.focus();
              return;
            }
            requestIssueEdit({ addAssignees: text }, editAddAssigneeBtn, '已指派 Issue', text);
          };
          editSaveBtn.addEventListener('click', () => {
            const title = editTitleEl.value.trim();
            if (!title) {
              setEditError('Issue 标题不能为空');
              editTitleEl.focus();
              return;
            }
            requestIssueEdit({ title, body: editBodyEl.value }, editSaveBtn, 'Issue 已更新', `#${number}`);
          });
          editAddLabelBtn.addEventListener('click', submitLabelAdd);
          editAddAssigneeBtn.addEventListener('click', submitAssigneeAdd);
          editLabelEl.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            submitLabelAdd();
          });
          editAssigneeEl.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            submitAssigneeAdd();
          });
          bodyEl.querySelectorAll('[data-issue-remove-label]').forEach((button) => {
            button.addEventListener('click', () =>
              requestIssueEdit(
                { removeLabels: [button.dataset.issueRemoveLabel] },
                button,
                '已移除标签',
                button.dataset.issueRemoveLabel,
              ),
            );
          });
          bodyEl.querySelectorAll('[data-issue-remove-assignee]').forEach((button) => {
            button.addEventListener('click', () =>
              requestIssueEdit(
                { removeAssignees: [button.dataset.issueRemoveAssignee] },
                button,
                '已取消指派',
                button.dataset.issueRemoveAssignee,
              ),
            );
          });
          const commentEl = bodyEl.querySelector('#issue-comment-body');
          const commentBtn = bodyEl.querySelector('#issue-comment-submit');
          const stateBtn = bodyEl.querySelector('#issue-state-toggle');
          const actionError = bodyEl.querySelector('#issue-action-error');
          const actionHint = bodyEl.querySelector('#issue-action-hint');
          const setActionError = (message = '') => {
            actionError.textContent = message;
            actionError.hidden = !message;
          };
          commentBtn.addEventListener('click', async () => {
            const comment = commentEl.value.trim();
            if (!comment) {
              setActionError('请填写评论内容');
              commentEl.focus();
              return;
            }
            setActionError('');
            actionHint.textContent = '正在发表评论…';
            commentBtn.disabled = true;
            try {
              await runMutation('/api/github/issue/comment', {
                method: 'POST',
                body: { path: projectPath, number, body: comment },
              });
              showToast({ tone: 'success', title: '评论已发表', text: `Issue #${number}`, timeout: 2600 });
              await load();
            } catch (err) {
              commentBtn.disabled = false;
              actionHint.textContent = '';
              setActionError(err?.message || '评论 Issue 失败');
            }
          });
          stateBtn.addEventListener('click', async () => {
            const nextState = String(issue.state || '').toUpperCase() === 'OPEN' ? 'close' : 'reopen';
            setActionError('');
            actionHint.textContent = nextState === 'close' ? '正在关闭 Issue…' : '正在重新打开 Issue…';
            stateBtn.disabled = true;
            try {
              await runMutation('/api/github/issue/state', {
                method: 'POST',
                body: { path: projectPath, number, state: nextState },
              });
              showToast({
                tone: 'success',
                title: nextState === 'close' ? 'Issue 已关闭' : 'Issue 已重新打开',
                text: `#${number}`,
                timeout: 2600,
              });
              await load();
            } catch (err) {
              stateBtn.disabled = false;
              actionHint.textContent = '';
              setActionError(err?.message || '更新 Issue 状态失败');
            }
          });
        } catch (err) {
          if (!modal.isConnected || seq !== loadSeq) return;
          bodyEl.innerHTML = `<div class="form-error">${esc(err?.message || '读取 Issue 失败')}</div>`;
        }
      };
      load();
    },
  });
}

function openWorkflowRunModal(projectPath, runId) {
  const html = `
    ${modalHeader(`Actions 运行 #${runId}`, `仓库：${projectNameOf(projectPath)}`)}
    <div class="modal-body" id="run-detail-body"><div class="project-empty">正在读取 Actions 运行…</div></div>
    <div class="modal-foot">
      <button class="btn btn-ghost" type="button" id="run-send-context" title="将 Actions 运行信息与失败日志发送到 Agent 窗格">发给 Agent</button>
      <button class="btn btn-ghost" type="button" id="run-open-external" hidden>在 GitHub 打开</button>
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    onMount(modal) {
      const bodyEl = modal.querySelector('#run-detail-body');
      const openExternalBtn = modal.querySelector('#run-open-external');
      let data = null;
      let loadSeq = 0;
      openExternalBtn.addEventListener('click', () => {
        if (data?.run?.url && /^https:\/\//i.test(data.run.url)) openExternal(data.run.url);
      });
      modal.querySelector('#run-send-context')?.addEventListener('click', () => {
        if (!data?.run) {
          showToast({ tone: 'info', title: 'Actions 详情仍在加载中，请稍候' });
          return;
        }
        const run = data.run;
        const jobs = Array.isArray(run.jobs) ? run.jobs : [];
        const failedJobLines = jobs
          .filter((job) => ['failure', 'timed_out', 'cancelled'].includes(job.conclusion))
          .map((job) => {
            const failedSteps = (Array.isArray(job.steps) ? job.steps : [])
              .filter((s) => ['failure', 'timed_out', 'startup_failure'].includes(s.conclusion))
              .map((s) => s.name)
              .filter(Boolean);
            return `- Job「${job.name}」(${job.conclusion})${failedSteps.length ? ` 失败步骤：${failedSteps.join('、')}` : ''}`;
          });
        openContextBridgeModal(
          [
            {
              kind: 'ci',
              title: `Actions #${run.id || runId} ${run.title || run.workflow || ''}`,
              url: run.url || '',
              meta: [
                `工作流：${run.workflow || ''}`,
                `状态：${run.status || ''} / ${run.conclusion || '运行中'}`,
                run.branch ? `分支：${run.branch}` : '',
                run.sha ? `提交：${String(run.sha).slice(0, 12)}` : '',
              ].filter(Boolean),
              content: failedJobLines.length
                ? failedJobLines.join('\n')
                : `运行状态：${run.status || ''} ${run.conclusion || ''}`,
            },
            ...(data.failedLog
              ? [{ kind: 'ci', title: `Actions #${run.id || runId} 失败步骤日志`, content: data.failedLog }]
              : []),
          ],
          {
            instruction: '请分析这次 CI 失败的原因；如需定位代码或测试问题，请结合当前项目文件排查并给出修复方案。',
            title: '发送 CI 失败上下文到 Agent',
          },
        );
      });
      const load = async () => {
        if (!modal.isConnected) return;
        const seq = ++loadSeq;
        bodyEl.innerHTML = '<div class="project-empty">正在读取 Actions 运行…</div>';
        try {
          const nextData = await apiFetch(`/api/github/run?path=${encodeURIComponent(projectPath)}&id=${encodeURIComponent(runId)}`);
          if (!modal.isConnected || seq !== loadSeq) return;
          data = nextData;
          const run = data.run || {};
          openExternalBtn.hidden = !run.url;
          const jobs = Array.isArray(run.jobs) ? run.jobs : [];
          const jobsHtml = jobs.length
            ? jobs
                .map((job) => {
                  const failed = ['failure', 'timed_out', 'cancelled'].includes(job.conclusion);
                  const steps = Array.isArray(job.steps) ? job.steps : [];
                  const stepsHtml = steps.length
                    ? steps
                        .map((step) => {
                          const stepFailed = ['failure', 'timed_out', 'startup_failure'].includes(step.conclusion);
                          return `<div class="run-step ${stepFailed ? 'is-failed' : ''}">
                            <span class="run-step-icon">${runStepIcon(step)}</span>
                            <span class="run-step-name">${esc(step.name)}</span>
                            <span class="gh-meta-sub">${esc(githubRunLabel({ status: step.status, conclusion: step.conclusion }))}</span>
                          </div>`;
                        })
                        .join('')
                    : '<div class="window-hint">无步骤信息</div>';
                  return `<details class="run-job" ${failed ? 'open' : ''}>
                    <summary class="run-job-head"><strong>${esc(job.name || 'Job')}</strong><span class="magpie-badge">${esc(githubRunLabel({ status: job.status, conclusion: job.conclusion }))}</span></summary>
                    <div class="run-steps">${stepsHtml}</div>
                  </details>`;
                })
                .join('')
            : '<div class="project-empty">没有 Job 信息</div>';
          const logSection = data.failedLog
            ? `<div class="gh-section">
                <div class="gh-section-head"><span>失败步骤日志</span>${data.logTruncated ? '<span class="gh-meta-sub">已截断</span>' : ''}</div>
                <pre class="run-log">${esc(data.failedLog)}</pre>
                ${data.logTruncated ? '<div class="gh-notice">日志过长，已截断显示。</div>' : ''}
              </div>`
            : data.logError
              ? `<div class="gh-section"><div class="gh-section-head"><span>失败步骤日志</span></div><div class="gh-notice is-error">读取失败日志失败：${esc(data.logError)}</div></div>`
              : run.conclusion && ['failure', 'timed_out', 'startup_failure', 'action_required'].includes(run.conclusion)
                ? '<div class="gh-notice">没有可显示的失败步骤日志。</div>'
                : '';
          const failedRun =
            ['failure', 'timed_out', 'startup_failure', 'action_required'].includes(run.conclusion) ||
            jobs.some((job) => ['failure', 'timed_out', 'cancelled'].includes(job.conclusion));
          const canCancel = Boolean(run.status && run.status !== 'completed');
          bodyEl.innerHTML = `
            <div class="pr-detail-head">
              <div class="pr-detail-title">${esc(run.title || run.workflow || `运行 #${runId}`)}</div>
              <div class="pr-badges"><span class="magpie-badge">${esc(githubRunLabel(run))}</span><span class="gh-meta-sub">${esc(run.workflow || '')}${run.branch ? ` · ${esc(run.branch)}` : ''}${run.sha ? ` · ${esc(String(run.sha).slice(0, 10))}` : ''}${run.event ? ` · ${esc(run.event)}` : ''}${run.createdAt ? ` · ${esc(formatRelativeTime(run.createdAt))}` : ''}</span></div>
            </div>
            <div class="gh-section">
              <div class="gh-section-head"><span>运行操作</span></div>
              <div class="config-actions">
                <button class="btn btn-primary btn-mini" type="button" id="run-rerun-btn">重新运行</button>
                ${canCancel ? '<button class="btn btn-danger btn-mini" type="button" id="run-cancel-btn">取消运行</button>' : ''}
                ${failedRun ? '<label class="settings-check"><input type="checkbox" id="run-rerun-failed" checked /><span>仅重新运行失败任务</span></label>' : ''}
                <span class="window-hint" id="run-rerun-hint"></span>
              </div>
              <div class="form-error" id="run-rerun-error" hidden></div>
            </div>
            <div class="gh-section">
              <div class="gh-section-head"><span>Jobs</span><span class="gh-count">${jobs.length}</span></div>
              <div class="run-jobs">${jobsHtml}</div>
            </div>
            ${logSection}`;
          const rerunBtn = bodyEl.querySelector('#run-rerun-btn');
          const rerunFailedEl = bodyEl.querySelector('#run-rerun-failed');
          const rerunHintEl = bodyEl.querySelector('#run-rerun-hint');
          const rerunErrorEl = bodyEl.querySelector('#run-rerun-error');
          let rerunArmed = false;
          const setRerunError = (message = '') => {
            rerunErrorEl.textContent = message;
            rerunErrorEl.hidden = !message;
          };
          rerunBtn.addEventListener('click', async () => {
            setRerunError('');
            if (!rerunArmed) {
              rerunArmed = true;
              rerunBtn.textContent = '确认重新运行';
              rerunBtn.classList.add('btn-danger', 'is-armed');
              rerunHintEl.textContent = '再次点击确认重新运行';
              return;
            }
            rerunBtn.disabled = true;
            rerunHintEl.textContent = '正在提交重新运行请求…';
            try {
              const failedOnly = Boolean(rerunFailedEl?.checked);
              await apiFetch('/api/github/run/rerun', {
                method: 'POST',
                body: { path: projectPath, id: runId, failedOnly },
              });
              rerunHintEl.textContent = failedOnly ? '已提交：仅重新运行失败任务' : '已提交：重新运行全部任务';
              rerunBtn.classList.remove('btn-danger', 'is-armed');
              rerunBtn.textContent = '重新运行';
              showToast({ tone: 'success', title: '已请求重新运行 Actions', text: `#${runId}`, timeout: 3000 });
              setTimeout(() => {
                if (modal.isConnected) load();
              }, 1200);
            } catch (err) {
              rerunBtn.disabled = false;
              rerunArmed = false;
              rerunBtn.classList.remove('btn-danger', 'is-armed');
              rerunBtn.textContent = '重新运行';
              rerunHintEl.textContent = '';
              setRerunError(err?.message || '重新运行失败');
            }
          });
          const cancelBtn = bodyEl.querySelector('#run-cancel-btn');
          if (cancelBtn) {
            let cancelArmed = false;
            cancelBtn.addEventListener('click', async () => {
              setRerunError('');
              if (!cancelArmed) {
                cancelArmed = true;
                cancelBtn.textContent = '确认取消运行';
                cancelBtn.classList.add('is-armed');
                rerunHintEl.textContent = '再次点击确认取消运行';
                return;
              }
              cancelBtn.disabled = true;
              rerunHintEl.textContent = '正在提交取消运行请求…';
              try {
                await apiFetch('/api/github/run/cancel', {
                  method: 'POST',
                  body: { path: projectPath, id: runId },
                });
                rerunHintEl.textContent = '已提交：取消运行';
                cancelBtn.classList.remove('is-armed');
                cancelBtn.textContent = '取消运行';
                showToast({ tone: 'success', title: '已请求取消 Actions 运行', text: `#${runId}`, timeout: 3000 });
                setTimeout(() => {
                  if (modal.isConnected) load();
                }, 1200);
              } catch (err) {
                cancelBtn.disabled = false;
                cancelArmed = false;
                cancelBtn.classList.remove('is-armed');
                cancelBtn.textContent = '取消运行';
                rerunHintEl.textContent = '';
                setRerunError(err?.message || '取消运行失败');
              }
            });
          }
        } catch (err) {
          if (!modal.isConnected || seq !== loadSeq) return;
          bodyEl.innerHTML = `<div class="form-error">${esc(err?.message || '读取 Actions 运行失败')}</div>`;
        }
      };
      load();
    },
  });
}

function renderAgentVersionListHtml(data) {
  const agents = Array.isArray(data?.agents) ? data.agents : [];
  const updateCheck = data?.updateCheck || {};
  const notice =
    updateCheck.enabled === false
      ? '<div class="gh-notice">已通过环境变量 AGENTSPLIT_AGENT_UPDATE_CHECK=0 关闭更新检查，仅显示本地版本。</div>'
      : '';
  if (!agents.length) return `${notice}<div class="project-empty">未发现已安装的 Agent CLI。</div>`;
  return `${notice}${agents
    .map((agent) => {
      const update = agent.update || {};
      const versionLabel = agent.version ? formatAgentVersion(agent.version) : '版本未知';
      const checked = agent.versionCheckedAt ? formatLocalTimestamp(agent.versionCheckedAt) : '—';
      const pkg = update.package ? ` · ${update.package}` : '';
      return `<div class="agent-version-row ${update.updateAvailable ? 'has-update' : ''}">
        <span class="tool-glyph" style="--agent-color:${esc(agent.color || '#94a3b8')}">${esc(agent.glyph || '•')}</span>
        <div class="agent-version-main">
          <div class="agent-version-head">
            <strong>${esc(agent.name || agent.id)}</strong>
            <span class="magpie-badge" title="${esc(agent.versionRaw || '')}">${esc(versionLabel)}</span>
            <span class="tool-card-tag">${esc(agentSourceLabel(agent.source))}</span>
            ${agentVersionUpdateTag(agent)}
          </div>
          <div class="agent-version-path" title="${esc(agent.path || '')}">${esc(agent.path || '')}</div>
          <div class="agent-version-meta">
            <span>命令 <code>${esc(agent.command || '—')}</code>${esc(pkg)}</span>
            <span>${esc(formatAgentUpdateDetail(agent))}</span>
            <span>版本检查 ${esc(checked)}</span>
          </div>
          ${agent.versionError ? `<div class="agent-version-error">版本探测失败：${esc(agent.versionError)}</div>` : ''}
        </div>
      </div>`;
    })
    .join('')}`;
}

function managedAgentResourceSummary(agent) {
  const labels = [];
  if (agent?.resourceSupport?.skills) labels.push('Skills');
  if (agent?.resourceSupport?.mcp) labels.push('MCP');
  if (agent?.resourceSupport?.plugins) labels.push('Plugins');
  return labels.join(' / ');
}

function renderManagedAgentRows(agents, busy) {
  return agents
    .map((agent) => {
      const caps = agent.capabilities || {};
      const actions = [];
      const disabled = busy ? 'disabled' : '';
      if (!agent.installed && caps.install) {
        actions.push(
          `<button class="btn btn-primary btn-mini" type="button" data-agent-action="install" data-agent-id="${esc(agent.id)}" ${disabled}>安装</button>`,
        );
      }
      if (agent.installed && caps.update) {
        actions.push(
          `<button class="btn btn-mini" type="button" data-agent-action="update" data-agent-id="${esc(agent.id)}" ${disabled}>升级</button>`,
        );
      }
      if (agent.installed && caps.uninstall) {
        actions.push(
          `<button class="btn btn-danger btn-mini" type="button" data-agent-action="uninstall" data-agent-id="${esc(agent.id)}" ${disabled}>卸载</button>`,
        );
      }
      const resources = managedAgentResourceSummary(agent);
      if (resources) {
        actions.push(
          `<button class="btn btn-mini" type="button" data-agent-manage="${esc(agent.id)}" data-agent-name="${esc(agent.name)}" ${disabled}>管理资源</button>`,
        );
      }
      const source = agent.source ? `<span>来源：${esc(agentSourceLabel(agent.source))}</span>` : '';
      const pkg = agent.package ? `<span>npm：<code>${esc(agent.package)}</code></span>` : '';
      const resourcesMeta = resources ? `<span>资源：${esc(resources)}</span>` : '';
      return `
        <div class="agent-manage-row">
          <span class="tool-glyph" style="--agent-color:${esc(agent.color || '#94a3b8')}">${esc(agent.glyph || '•')}</span>
          <div class="agent-manage-main">
            <div class="agent-manage-head">
              <strong>${esc(agent.name || agent.id)}</strong>
              <span class="agent-manage-badge ${agent.installed ? 'is-installed' : ''}">${agent.installed ? '已安装' : '未安装'}</span>
              ${agent.canUpdateBySelf ? '<span class="agent-manage-badge">自带更新命令</span>' : ''}
            </div>
            ${agent.tagline ? `<div class="agent-manage-tagline">${esc(agent.tagline)}</div>` : ''}
            ${agent.path ? `<div class="agent-manage-path" title="${esc(agent.path)}">${esc(agent.path)}</div>` : ''}
            <div class="agent-manage-meta">${source}${pkg}${resourcesMeta}${!agent.installed && !caps.install ? '<span>未提供自动安装来源</span>' : ''}</div>
          </div>
          <div class="agent-manage-actions">${actions.join('')}</div>
        </div>`;
    })
    .join('');
}

function openAgentManagerModal() {
  const html = `
    ${modalHeader('Agent 管理', '安装、升级、卸载本机 Agent，并管理 Skills / MCP / Plugins 配置。')}
    <div class="modal-body agent-manager-modal">
      <div class="gh-project-toolbar">
        <div class="gh-project-path" id="agent-manager-summary">正在读取 Agent 列表…</div>
        <div class="gh-diff-actions">
          <button class="btn btn-mini" type="button" id="agent-manager-refresh">刷新</button>
        </div>
      </div>
      <div class="window-hint">安装 / 升级优先使用 npm 或 Agent 自带更新命令；卸载前会二次确认。命令输出会截断显示在下方。</div>
      <div class="form-error" id="agent-manager-error" hidden></div>
      <pre class="agent-action-output" id="agent-manager-output" hidden></pre>
      <div id="agent-manager-list" class="agent-manager-list"><div class="project-empty">正在读取 Agent 列表…</div></div>
    </div>
    <div class="modal-foot">
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    onMount(modal) {
      const summaryEl = modal.querySelector('#agent-manager-summary');
      const refreshBtn = modal.querySelector('#agent-manager-refresh');
      const errorEl = modal.querySelector('#agent-manager-error');
      const outputEl = modal.querySelector('#agent-manager-output');
      const listEl = modal.querySelector('#agent-manager-list');
      let agents = [];
      let loading = true;
      let busy = '';
      let error = '';
      let output = '';

      const render = () => {
        if (!modal.isConnected) return;
        const installedCount = agents.filter((agent) => agent.installed).length;
        summaryEl.textContent = loading
          ? busy || '正在读取 Agent 列表…'
          : busy
            ? busy
            : `共 ${agents.length} 个 Agent · 已安装 ${installedCount} 个`;
        refreshBtn.disabled = loading || Boolean(busy);
        errorEl.textContent = error;
        errorEl.hidden = !error;
        outputEl.textContent = output;
        outputEl.hidden = !output;
        listEl.innerHTML = loading && !agents.length
          ? '<div class="project-empty">正在读取 Agent 列表…</div>'
          : agents.length
            ? renderManagedAgentRows(agents, busy)
            : '<div class="project-empty">没有可显示的 Agent。</div>';
      };

      const loadAgents = async () => {
        loading = true;
        error = '';
        render();
        try {
          const data = await apiFetch('/api/agents/catalog');
          agents = Array.isArray(data?.agents) ? data.agents : [];
        } catch (err) {
          error = err?.message || String(err);
        } finally {
          loading = false;
          render();
        }
      };

      listEl.addEventListener('click', async (event) => {
        const manageBtn = event.target.closest?.('[data-agent-manage]');
        if (manageBtn) {
          if (busy) return;
          openAgentResourcesModal(manageBtn.dataset.agentManage, manageBtn.dataset.agentName || '');
          return;
        }
        const btn = event.target.closest?.('[data-agent-action]');
        if (!btn || btn.disabled || busy) return;
        const agentId = btn.dataset.agentId;
        const action = btn.dataset.agentAction;
        const agent = agents.find((item) => item.id === agentId);
        if (!agent) return;
        const verb = action === 'install' ? '安装' : action === 'update' ? '升级' : '卸载';
        if (action !== 'install' && !window.confirm(`确定${verb} ${agent.name}？${action === 'uninstall' ? '这会从本机移除该 Agent。' : ''}`)) return;
        busy = `正在${verb} ${agent.name}…`;
        error = '';
        output = '';
        render();
        try {
          const result = await apiFetch('/api/agents/action', {
            method: 'POST',
            body: { agentId, action },
            timeoutMs: 240000,
          });
          if (Array.isArray(result?.agents)) agents = result.agents;
          if (Array.isArray(result?.adapters)) applyRuntimeAdapters(result.adapters);
          output = result?.output || `${verb}完成`;
          showToast({ tone: 'success', title: `${agent.name} 已${verb}`, text: result?.usedNpm ? '使用 npm 完成' : undefined });
          refreshAgentStatus({ refresh: true, silent: true }).catch(() => {});
        } catch (err) {
          error = err?.message || String(err);
          showToast({ tone: 'error', title: `${verb} ${agent.name} 失败`, text: error });
        } finally {
          busy = '';
          render();
        }
      });

      refreshBtn.addEventListener('click', () => {
        if (busy) return;
        output = '';
        loadAgents();
      });
      render();
      loadAgents();
    },
  });
}

function openAgentResourcesModal(agentId, initialName = '') {
  const html = `
    ${modalHeader(`${initialName || agentId} 资源管理`, '管理该 Agent 的 Skills、MCP 服务器与 Plugins。敏感环境变量和请求头只显示键名。')}
    <div class="modal-body agent-resource-modal">
      <div class="gh-project-toolbar">
        <div class="gh-project-path" id="agent-resource-summary">正在读取资源…</div>
        <div class="gh-diff-actions">
          <button class="btn btn-mini" type="button" id="agent-resource-refresh">刷新</button>
        </div>
      </div>
      <div class="form-error" id="agent-resource-error" hidden></div>
      <pre class="agent-action-output" id="agent-resource-output" hidden></pre>
      <div id="agent-resource-body"><div class="project-empty">正在读取资源…</div></div>
    </div>
    <div class="modal-foot">
      <button class="btn btn-ghost" type="button" id="agent-resource-back">返回 Agent 管理</button>
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    onMount(modal) {
      const summaryEl = modal.querySelector('#agent-resource-summary');
      const refreshBtn = modal.querySelector('#agent-resource-refresh');
      const errorEl = modal.querySelector('#agent-resource-error');
      const outputEl = modal.querySelector('#agent-resource-output');
      const bodyEl = modal.querySelector('#agent-resource-body');
      const backBtn = modal.querySelector('#agent-resource-back');
      let data = null;
      let loading = true;
      let busy = '';
      let error = '';
      let output = '';
      let editingMcp = '';
      let mcpDraft = { name: '', transport: 'stdio', command: '', args: '', url: '', env: '', headers: '', envKeys: [], headerKeys: [] };

      const setError = (message) => {
        error = message || '';
        errorEl.textContent = error;
        errorEl.hidden = !error;
      };

      const renderSkills = (skills) => {
        if (!skills?.supported) {
          return `<div class="agent-resource-note">${esc(skills?.reason || '当前 Agent 不支持 Skills 管理')}</div>`;
        }
        const items = Array.isArray(skills.items) ? skills.items : [];
        const rows = items
          .map((item) => {
            const canUpdate = Boolean(item.source);
            return `
              <div class="agent-resource-item">
                <div class="agent-resource-item-main">
                  <div class="agent-resource-item-head"><strong>${esc(item.name)}</strong>${item.hasManifest ? '' : '<span class="agent-manage-badge">缺少 SKILL.md</span>'}</div>
                  ${item.description ? `<div class="agent-resource-item-desc">${esc(item.description)}</div>` : ''}
                  <div class="agent-resource-item-meta">
                    <span title="${esc(item.path || '')}">${esc(item.path || '')}</span>
                    ${item.source ? `<span>来源：${esc(item.source)}</span>` : ''}
                  </div>
                </div>
                <div class="agent-resource-actions">
                  <button class="btn btn-mini" type="button" data-resource-action="skill-update" data-name="${esc(item.name)}" data-source="${esc(item.source || '')}" ${(!canUpdate || busy) ? 'disabled' : ''} title="${canUpdate ? '使用记录的来源重新安装' : '未记录来源，无法一键更新'}">更新</button>
                  <button class="btn btn-danger btn-mini" type="button" data-resource-action="skill-uninstall" data-name="${esc(item.name)}" ${busy ? 'disabled' : ''}>删除</button>
                </div>
              </div>`;
          })
          .join('');
        return `
          ${skills.dir ? `<div class="agent-resource-note">目录：<code>${esc(skills.dir)}</code></div>` : ''}
          ${skills.error ? `<div class="form-error">${esc(skills.error)}</div>` : ''}
          ${rows || '<div class="project-empty">尚未安装任何 Skill。</div>'}
          <form class="agent-resource-form" data-resource-form="skill">
            <input class="text-input" name="name" placeholder="名称（可选，默认读取 SKILL.md）" autocomplete="off">
            <input class="text-input" name="source" placeholder="本地目录 / SKILL.md / Git 仓库 URL / github:owner/repo" autocomplete="off">
            <button class="btn btn-primary btn-mini" type="submit" ${busy ? 'disabled' : ''}>安装 Skill</button>
          </form>`;
      };

      const renderMcp = (mcp) => {
        if (!mcp?.supported) {
          return `<div class="agent-resource-note">${esc(mcp?.reason || '当前 Agent 不支持 MCP 管理')}</div>`;
        }
        const items = Array.isArray(mcp.items) ? mcp.items : [];
        const rows = items
          .map((item) => {
            const target = item.transport === 'http'
              ? item.url || ''
              : [item.command, ...(Array.isArray(item.args) ? item.args : [])].filter((part) => part != null && part !== '').join(' ');
            const secretMeta = [];
            if (item.envKeys?.length) secretMeta.push(`环境变量：${item.envKeys.join(', ')}（值隐藏）`);
            if (item.headerKeys?.length) secretMeta.push(`请求头：${item.headerKeys.join(', ')}（值隐藏）`);
            return `
              <div class="agent-resource-item">
                <div class="agent-resource-item-main">
                  <div class="agent-resource-item-head">
                    <strong>${esc(item.name)}</strong>
                    <span class="agent-manage-badge">${esc(item.transport === 'http' ? 'HTTP' : 'stdio')}</span>
                    ${item.enabled === false ? '<span class="agent-manage-badge">已禁用</span>' : ''}
                  </div>
                  ${target ? `<div class="agent-resource-item-meta"><code>${esc(target)}</code></div>` : ''}
                  ${secretMeta.length ? `<div class="agent-resource-item-meta">${secretMeta.map((part) => `<span>${esc(part)}</span>`).join('')}</div>` : ''}
                </div>
                <div class="agent-resource-actions">
                  <button class="btn btn-mini" type="button" data-resource-action="mcp-edit" data-name="${esc(item.name)}" ${busy ? 'disabled' : ''}>编辑</button>
                  <button class="btn btn-danger btn-mini" type="button" data-resource-action="mcp-remove" data-name="${esc(item.name)}" ${busy ? 'disabled' : ''}>删除</button>
                </div>
              </div>`;
          })
          .join('');
        const isHttp = mcpDraft.transport === 'http';
        const envPlaceholder = mcpDraft.envKeys?.length ? `留空保留已有（${mcpDraft.envKeys.join(', ')}）；输入 {} 清空` : 'KEY=VALUE，每行一个';
        const headerPlaceholder = mcpDraft.headerKeys?.length ? `留空保留已有（${mcpDraft.headerKeys.join(', ')}）；输入 {} 清空` : 'NAME=VALUE，每行一个';
        return `
          ${mcp.file ? `<div class="agent-resource-note">配置：<code>${esc(mcp.file)}</code></div>` : ''}
          ${mcp.error ? `<div class="form-error">${esc(mcp.error)}</div>` : ''}
          ${rows || '<div class="project-empty">尚未配置任何 MCP 服务器。</div>'}
          <form class="agent-resource-form agent-mcp-form" data-resource-form="mcp">
            <div class="agent-form-grid">
              <label class="form-label">名称
                <input class="text-input" name="name" value="${esc(editingMcp || mcpDraft.name || '')}" placeholder="例如 filesystem" ${editingMcp ? 'readonly' : ''} autocomplete="off">
              </label>
              <label class="form-label">传输
                <select class="text-input" name="transport">
                  <option value="stdio" ${isHttp ? '' : 'selected'}>stdio</option>
                  <option value="http" ${isHttp ? 'selected' : ''}>HTTP</option>
                </select>
              </label>
            </div>
            <label class="form-label" data-mcp-field="stdio" ${isHttp ? 'hidden' : ''}>启动命令
              <input class="text-input" name="command" value="${esc(mcpDraft.command || '')}" placeholder="例如 npx" autocomplete="off">
            </label>
            <label class="form-label" data-mcp-field="stdio" ${isHttp ? 'hidden' : ''}>参数（每行一个）
              <textarea class="text-input" name="args" rows="2" placeholder="-y&#10;@modelcontextprotocol/server-filesystem">${esc(mcpDraft.args || '')}</textarea>
            </label>
            <label class="form-label" data-mcp-field="http" ${isHttp ? '' : 'hidden'}>URL
              <input class="text-input" name="url" value="${esc(mcpDraft.url || '')}" placeholder="https://example.com/mcp" autocomplete="off">
            </label>
            <label class="form-label" data-mcp-field="stdio" ${isHttp ? 'hidden' : ''}>环境变量
              <textarea class="text-input" name="env" rows="2" placeholder="${esc(envPlaceholder)}">${esc(mcpDraft.env || '')}</textarea>
            </label>
            <label class="form-label" data-mcp-field="http" ${isHttp ? '' : 'hidden'}>请求头
              <textarea class="text-input" name="headers" rows="2" placeholder="${esc(headerPlaceholder)}">${esc(mcpDraft.headers || '')}</textarea>
            </label>
            ${agentId === 'codex' ? '<div class="agent-resource-note">Codex CLI 不返回已有环境变量值；更新带环境变量的条目时请重新填写环境变量。</div>' : ''}
            <div class="agent-form-actions">
              <button class="btn btn-primary btn-mini" type="submit" ${busy ? 'disabled' : ''}>${editingMcp ? '保存修改' : '添加 MCP'}</button>
              ${editingMcp ? '<button class="btn btn-ghost btn-mini" type="button" data-resource-action="mcp-cancel">取消编辑</button>' : ''}
            </div>
          </form>`;
      };

      const renderPlugins = (plugins) => {
        if (!plugins?.supported) {
          return `<div class="agent-resource-note">${esc(plugins?.reason || '当前 Agent 不支持插件管理')}</div>`;
        }
        const items = Array.isArray(plugins.items) ? plugins.items : [];
        const rows = items
          .map((item) => {
            const label = item.name || item.id;
            return `
              <div class="agent-resource-item">
                <div class="agent-resource-item-main">
                  <div class="agent-resource-item-head">
                    <strong>${esc(label)}</strong>
                    ${item.version ? `<span class="agent-manage-badge">v${esc(item.version)}</span>` : ''}
                    ${item.enabled === false ? '<span class="agent-manage-badge">已禁用</span>' : ''}
                  </div>
                  ${item.path ? `<div class="agent-resource-item-meta"><span title="${esc(item.path)}">${esc(item.path)}</span></div>` : ''}
                </div>
                <div class="agent-resource-actions">
                  ${plugins.canUpdate ? `<button class="btn btn-mini" type="button" data-resource-action="plugin-update" data-name="${esc(label)}" ${busy ? 'disabled' : ''}>更新</button>` : ''}
                  ${plugins.canUninstall ? `<button class="btn btn-danger btn-mini" type="button" data-resource-action="plugin-uninstall" data-name="${esc(label)}" ${busy ? 'disabled' : ''}>卸载</button>` : ''}
                </div>
              </div>`;
          })
          .join('');
        return `
          ${plugins.error ? `<div class="form-error">${esc(plugins.error)}</div>` : ''}
          ${rows || '<div class="project-empty">未检测到已安装插件。</div>'}
          ${plugins.canInstall ? `
            <form class="agent-resource-form" data-resource-form="plugin">
              <input class="text-input" name="spec" placeholder="插件包名 / 仓库 / 本地路径" autocomplete="off">
              <button class="btn btn-primary btn-mini" type="submit" ${busy ? 'disabled' : ''}>安装 Plugin</button>
            </form>` : '<div class="agent-resource-note">该 Agent 的插件 CLI 暂不支持从此界面安装。</div>'}`;
      };

      const render = () => {
        if (!modal.isConnected) return;
        const installed = Boolean(data?.installed);
        summaryEl.textContent = busy
          ? busy
          : data
            ? `${data.name || agentId} · ${installed ? '已安装' : '未安装'}${data.path ? ` · ${data.path}` : ''}`
            : loading
              ? '正在读取资源…'
              : '资源未加载';
        refreshBtn.disabled = loading || Boolean(busy);
        errorEl.textContent = error;
        errorEl.hidden = !error;
        outputEl.textContent = output;
        outputEl.hidden = !output;
        if (!data) {
          bodyEl.innerHTML = loading ? '<div class="project-empty">正在读取资源…</div>' : '<div class="project-empty">无法读取资源，请点击刷新重试。</div>';
          return;
        }
        bodyEl.innerHTML = `
          <section class="agent-resource-section">
            <div class="agent-resource-head"><h3>Skills</h3><span class="agent-manage-badge">${data.skills?.supported ? `${data.skills.items?.length || 0} 项` : '不支持'}</span></div>
            ${renderSkills(data.skills)}
          </section>
          <section class="agent-resource-section">
            <div class="agent-resource-head"><h3>MCP 服务器</h3><span class="agent-manage-badge">${data.mcp?.supported ? `${data.mcp.items?.length || 0} 项` : '不支持'}</span></div>
            ${renderMcp(data.mcp)}
          </section>
          <section class="agent-resource-section">
            <div class="agent-resource-head"><h3>Plugins</h3><span class="agent-manage-badge">${data.plugins?.supported ? `${data.plugins.items?.length || 0} 项` : '不支持'}</span></div>
            ${renderPlugins(data.plugins)}
          </section>`;
      };

      const loadResources = async () => {
        loading = true;
        render();
        try {
          data = await apiFetch(`/api/agents/resources?agentId=${encodeURIComponent(agentId)}`);
          error = '';
        } catch (err) {
          error = err?.message || String(err);
        } finally {
          loading = false;
          render();
        }
      };

      const runResourceAction = async (payload, label, successTitle) => {
        if (busy) return;
        busy = label;
        error = '';
        output = '';
        render();
        try {
          const result = await apiFetch('/api/agents/resources/action', {
            method: 'POST',
            body: payload,
            timeoutMs: 240000,
          });
          output = result?.output ? `${successTitle || `${label}完成`}：\n${result.output}` : `${successTitle || `${label}完成`}`;
          showToast({ tone: 'success', title: successTitle || `${label}完成` });
          if (payload.kind === 'mcp') {
            editingMcp = '';
            mcpDraft = { name: '', transport: 'stdio', command: '', args: '', url: '', env: '', headers: '', envKeys: [], headerKeys: [] };
          }
          await loadResources();
        } catch (err) {
          error = err?.message || String(err);
          showToast({ tone: 'error', title: `${label}失败`, text: error });
        } finally {
          busy = '';
          render();
        }
      };

      const submitResourceForm = (form) => {
        if (busy) return;
        const kind = form.dataset.resourceForm;
        const fields = form.elements;
        if (kind === 'skill') {
          const source = String(fields.source?.value || '').trim();
          const name = String(fields.name?.value || '').trim();
          if (!source) {
            setError('请填写 Skill 来源');
            fields.source?.focus();
            return;
          }
          runResourceAction({ agentId, kind: 'skills', action: 'install', name: name || undefined, source }, '安装 Skill', 'Skill 已安装');
          return;
        }
        if (kind === 'mcp') {
          const transport = String(fields.transport?.value || 'stdio');
          const name = editingMcp || String(fields.name?.value || '').trim();
          if (!name) {
            setError('请填写 MCP 名称');
            fields.name?.focus();
            return;
          }
          const payload = { agentId, kind: 'mcp', action: 'save', name, transport };
          if (transport === 'http') {
            payload.url = String(fields.url?.value || '').trim();
            const headers = String(fields.headers?.value || '').trim();
            if (headers) payload.headers = headers;
          } else {
            payload.command = String(fields.command?.value || '').trim();
            payload.args = String(fields.args?.value || '');
            const env = String(fields.env?.value || '').trim();
            if (env) payload.env = env;
          }
          runResourceAction(payload, editingMcp ? '保存 MCP' : '添加 MCP', editingMcp ? 'MCP 已更新' : 'MCP 已添加');
          return;
        }
        if (kind === 'plugin') {
          const spec = String(fields.spec?.value || '').trim();
          if (!spec) {
            setError('请填写插件标识');
            fields.spec?.focus();
            return;
          }
          runResourceAction({ agentId, kind: 'plugins', action: 'install', spec }, '安装 Plugin', 'Plugin 已安装');
        }
      };

      bodyEl.addEventListener('submit', (event) => {
        const form = event.target.closest?.('form[data-resource-form]');
        if (!form) return;
        event.preventDefault();
        submitResourceForm(form);
      });

      bodyEl.addEventListener('change', (event) => {
        const target = event.target;
        if (!target?.matches?.('select[name="transport"]')) return;
        const form = target.closest('form');
        const isHttp = target.value === 'http';
        for (const field of form.querySelectorAll('[data-mcp-field]')) {
          field.hidden = field.dataset.mcpField !== (isHttp ? 'http' : 'stdio');
        }
      });

      bodyEl.addEventListener('click', (event) => {
        const btn = event.target.closest?.('[data-resource-action]');
        if (!btn || btn.disabled || busy) return;
        const action = btn.dataset.resourceAction;
        const name = btn.dataset.name || '';
        if (action === 'mcp-cancel') {
          editingMcp = '';
          mcpDraft = { name: '', transport: 'stdio', command: '', args: '', url: '', env: '', headers: '', envKeys: [], headerKeys: [] };
          setError('');
          render();
          return;
        }
        if (action === 'skill-update') {
          const source = btn.dataset.source || '';
          if (!source) return;
          runResourceAction({ agentId, kind: 'skills', action: 'update', name, source }, '更新 Skill', 'Skill 已更新');
          return;
        }
        if (action === 'skill-uninstall') {
          if (!window.confirm(`确定删除 Skill「${name}」？`)) return;
          runResourceAction({ agentId, kind: 'skills', action: 'uninstall', name }, '删除 Skill', 'Skill 已删除');
          return;
        }
        if (action === 'mcp-edit') {
          const item = (data?.mcp?.items || []).find((entry) => entry.name === name);
          if (!item) return;
          editingMcp = item.name;
          mcpDraft = {
            name: item.name,
            transport: item.transport === 'http' ? 'http' : 'stdio',
            command: item.command || '',
            args: (item.args || []).join('\n'),
            url: item.url || '',
            env: '',
            headers: '',
            envKeys: item.envKeys || [],
            headerKeys: item.headerKeys || [],
          };
          setError('');
          render();
          return;
        }
        if (action === 'mcp-remove') {
          if (!window.confirm(`确定删除 MCP 服务器「${name}」？`)) return;
          runResourceAction({ agentId, kind: 'mcp', action: 'remove', name }, '删除 MCP', 'MCP 已删除');
          return;
        }
        if (action === 'plugin-update') {
          runResourceAction({ agentId, kind: 'plugins', action: 'update', name }, '更新 Plugin', 'Plugin 已更新');
          return;
        }
        if (action === 'plugin-uninstall') {
          if (!window.confirm(`确定卸载 Plugin「${name}」？`)) return;
          runResourceAction({ agentId, kind: 'plugins', action: 'uninstall', name }, '卸载 Plugin', 'Plugin 已卸载');
        }
      });

      refreshBtn.addEventListener('click', () => {
        if (busy) return;
        setError('');
        output = '';
        loadResources();
      });
      backBtn.addEventListener('click', () => openAgentManagerModal());
      render();
      loadResources();
    },
  });
}

function openAgentVersionsModal(options = {}) {
  const html = `
    ${modalHeader('本机 Agent 版本与更新', '查看已安装 Agent 的路径、安装来源、当前版本与最新版本；仅检查更新，不自动安装。')}
    <div class="modal-body">
      <div class="gh-project-toolbar">
        <div class="gh-project-path" id="agent-versions-summary">正在读取 Agent 版本…</div>
        <div class="gh-diff-actions">
          <button class="btn btn-mini" type="button" id="agent-versions-refresh">刷新版本</button>
          <button class="btn btn-primary btn-mini" type="button" id="agent-versions-check">检查更新</button>
        </div>
      </div>
      <div class="window-hint" id="agent-versions-hint">版本探测只读取本地可执行文件；检查更新会查询 npm registry 或调用工具自带的只读检查命令，并缓存 12 小时。</div>
      <div class="form-error" id="agent-versions-error" hidden></div>
      <div id="agent-versions-list" class="agent-version-list"><div class="project-empty">正在读取 Agent 版本…</div></div>
    </div>
    <div class="modal-foot">
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    onClose: () => {
      modalAgentStatusSync = null;
    },
    onMount(modal, close) {
      const summaryEl = modal.querySelector('#agent-versions-summary');
      const hintEl = modal.querySelector('#agent-versions-hint');
      const errorEl = modal.querySelector('#agent-versions-error');
      const listEl = modal.querySelector('#agent-versions-list');
      const refreshBtn = modal.querySelector('#agent-versions-refresh');
      const checkBtn = modal.querySelector('#agent-versions-check');
      let localBusy = '';
      const render = () => {
        if (!modal.isConnected) return;
        const data = state.agentStatus;
        const agents = Array.isArray(data?.agents) ? data.agents : [];
        const updates = agentUpdatesAvailableCount();
        const updateCheck = data?.updateCheck || {};
        const parts = [];
        if (data) parts.push(`已安装 ${agents.length} 个`);
        if (updates) parts.push(`${updates} 个可更新`);
        if (data) {
          parts.push(
            updateCheck.enabled === false
              ? '更新检查已关闭（AGENTSPLIT_AGENT_UPDATE_CHECK=0）'
              : `更新检查已开启 · 缓存 ${Math.max(1, Math.round((Number(updateCheck.ttlMs) || 43200000) / 3600000))} 小时`,
          );
        }
        if (updateCheck.checkedAt) parts.push(`上次检查 ${formatLocalTimestamp(updateCheck.checkedAt)}`);
        summaryEl.textContent = [localBusy, ...parts].filter(Boolean).join(' · ') || '正在读取 Agent 版本…';
        errorEl.textContent = state.agentStatusError || '';
        errorEl.hidden = !state.agentStatusError;
        hintEl.hidden = updateCheck.enabled === false;
        listEl.innerHTML = data
          ? renderAgentVersionListHtml(data)
          : '<div class="project-empty">正在读取 Agent 版本…</div>';
        refreshBtn.disabled = Boolean(localBusy) || state.agentStatusLoading;
        checkBtn.disabled = Boolean(localBusy) || state.agentStatusLoading || updateCheck.enabled === false;
      };
      const runAction = async (label, action) => {
        if (localBusy) return;
        localBusy = label;
        render();
        try {
          await action();
        } finally {
          localBusy = '';
          render();
        }
      };
      refreshBtn.addEventListener('click', () =>
        runAction('正在刷新版本…', () => refreshAgentStatus({ refresh: true, silent: false })),
      );
      checkBtn.addEventListener('click', () =>
        runAction('正在检查更新…', () => refreshAgentStatus({ refresh: true, checkUpdates: true, silent: false })),
      );
      modalAgentStatusSync = render;
      render();
      if (options.checkUpdates) {
        runAction('正在检查更新…', () => refreshAgentStatus({ refresh: true, checkUpdates: true, silent: false }));
      } else {
        runAction('正在读取版本…', async () => {
          const first = await refreshAgentStatus({ refresh: false, silent: true });
          if (first && first.updateCheck?.enabled !== false) {
            await refreshAgentStatus({ checkUpdates: true, silent: true });
          }
        });
      }
    },
  });
}

const WEBHOOK_FORMAT_VALUES = ['auto', 'json', 'feishu', 'dingtalk', 'slack', 'ntfy'];

function normalizeWebhookFormatValue(value) {
  return WEBHOOK_FORMAT_VALUES.includes(value) ? value : 'auto';
}

function openSettingsModal(options = {}) {
  const projectPath = state.projectPath || state.defaultCwd || '';
  const uiThemeValue = normalizeUiTheme(state.settings.uiTheme);
  const settingsNavIcon = (name) => {
    const icons = {
      appearance: '<circle cx="12" cy="12" r="4"></circle><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"></path>',
      notify: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"></path><path d="M13.7 21a2 2 0 0 1-3.4 0"></path>',
      update: '<polyline points="23 4 23 10 17 10"></polyline><polyline points="1 20 1 14 7 14"></polyline><path d="M3.5 9a9 9 0 0 1 14.9-3.4L23 10M1 14l4.6 4.4A9 9 0 0 0 20.5 15"></path>',
      agent: '<rect x="4" y="4" width="16" height="16" rx="3"></rect><rect x="9" y="9" width="6" height="6"></rect><path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3"></path>',
      keyboard: '<rect x="2" y="5" width="20" height="14" rx="2.5"></rect><path d="M6 9h1M10 9h1M14 9h1M18 9h1M6 13h1M18 13h1M9 13h6"></path>',
      terminal: '<polyline points="4 17 10 11 4 5"></polyline><line x1="12" y1="19" x2="20" y2="19"></line>',
      chip: '<rect x="7" y="7" width="10" height="10" rx="2"></rect><path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 15h3M1 9h3M1 15h3"></path>',
      swap: '<path d="M7 4 3 8l4 4"></path><path d="M3 8h18"></path><path d="M17 20l4-4-4-4"></path><path d="M21 16H3"></path>',
      shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path><path d="M9 12l2 2 4-4"></path>',
      remote: '<rect x="3" y="4" width="18" height="12" rx="2"></rect><path d="M8 20h8M12 16v4"></path>',
      backup: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line>',
    };
    return `<svg class="settings-nav-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${icons[name] || ''}</svg>`;
  };
  const settingsNavGroups = [
    {
      label: '常规',
      items: [
        ['settings-section-appearance', '外观', 'appearance'],
        ['settings-section-notify', '通知', 'notify'],
        ['settings-section-update', '更新', 'update'],
      ],
    },
    {
      label: '工具与终端',
      items: [
        ['settings-section-agents', 'Agent 版本', 'agent'],
        ['settings-section-shortcuts', '快捷键', 'keyboard'],
        ['settings-section-terminal', '终端', 'terminal'],
        ['settings-section-remote', '远程终端', 'remote'],
      ],
    },
    {
      label: '集成',
      items: [
        ['settings-section-embit', 'Embit', 'chip'],
        ['settings-section-ccs', 'CCS', 'swap'],
      ],
    },
    {
      label: '系统',
      items: [
        ['settings-section-backup', '配置备份', 'backup'],
        ['settings-section-daemon', '守护', 'shield'],
      ],
    },
  ];
  const settingsNavHtml = settingsNavGroups
    .map(
      (group) =>
        `<div class="settings-nav-group"><span class="settings-nav-group-label">${group.label}</span>${group.items
          .map(
            ([target, label, icon]) =>
              `<button class="settings-nav-btn" type="button" data-settings-target="${target}">${settingsNavIcon(icon)}<span>${label}</span></button>`,
          )
          .join('')}</div>`,
    )
    .join('');
  const uiThemeCard = (value, title, description) => {
    const active = uiThemeValue === value;
    return `<button type="button" class="settings-theme-card${active ? ' is-active' : ''}" role="radio" aria-checked="${active ? 'true' : 'false'}" data-ui-theme-choice="${value}" tabindex="${active ? '0' : '-1'}">
      <span class="settings-theme-preview" aria-hidden="true"><span class="tp-rail"></span><span class="tp-side"></span><span class="tp-main"><span class="tp-line"></span><span class="tp-line"></span><span class="tp-line short"></span></span></span>
      <span class="settings-theme-meta"><strong>${title}</strong><small>${description}</small></span>
      <span class="settings-theme-check" aria-hidden="true">✓</span>
    </button>`;
  };
  const uiThemeLabel = uiThemeValue === 'light' ? '浅色' : uiThemeValue === 'dark' ? '深色' : '跟随系统';
  const html = `
    ${modalHeader('设置', '外观、终端、通知与集成')}
    <nav class="settings-nav" aria-label="设置分区">
      ${settingsNavHtml}
    </nav>
    <div class="modal-body">
      <section class="settings-section" id="settings-section-appearance">
        <div class="settings-title-row">
          <h3 class="settings-title">外观</h3>
          <span class="magpie-badge" id="settings-ui-theme-badge">${uiThemeLabel}</span>
        </div>
        <div class="window-hint">界面外观立即生效并保存，可用方向键在选项间切换；终端配色默认跟随界面外观，可在「终端」分区关闭并单独选择。</div>
        <div class="settings-theme-picker" role="radiogroup" aria-label="界面外观">
          ${uiThemeCard('light', '浅色', '明亮清透，适合日间')}
          ${uiThemeCard('dark', '深色', '低亮度深色界面')}
          ${uiThemeCard('system', '跟随系统', '自动匹配系统外观')}
        </div>
        <select class="text-input" id="settings-ui-theme" hidden aria-label="界面外观">
          <option value="light" ${uiThemeValue === 'light' ? 'selected' : ''}>浅色</option>
          <option value="dark" ${uiThemeValue === 'dark' ? 'selected' : ''}>深色</option>
          <option value="system" ${uiThemeValue === 'system' ? 'selected' : ''}>跟随系统</option>
        </select>
      </section>
      <section class="settings-section" id="settings-section-notify">
        <h3 class="settings-title">系统通知</h3>
        <label class="settings-check"><input type="checkbox" id="settings-notifications" ${state.settings.notificationsEnabled ? 'checked' : ''} /><span>启用系统通知（等待输入 / 任务完成 / 长命令）</span></label>
        <label class="settings-check"><input type="checkbox" id="settings-notify-bg" ${state.settings.notifyOnlyWhenUnfocused ? 'checked' : ''} /><span>仅在窗口不在前台时通知</span></label>
        <label class="settings-check"><input type="checkbox" id="settings-notification-sound" ${state.settings.notificationSound ? 'checked' : ''} /><span>通知播放系统提示音</span></label>
        <label class="settings-check"><input type="checkbox" id="settings-command-notify" ${state.settings.commandNotifyEnabled !== false ? 'checked' : ''} /><span>Shell 命令完成 / 失败时发送系统通知（失败命令不受耗时阈值限制）</span></label>
        <div class="settings-grid settings-grid-two">
          <div>
            <label class="form-label" for="settings-command-notify-threshold"><span>长命令通知阈值</span><span class="hint">1–3600 秒；耗时达到该值才通知成功命令</span></label>
            <input class="text-input settings-input-narrow" id="settings-command-notify-threshold" type="number" min="1" max="3600" step="1" value="${esc(Math.round(clampCommandNotifyThresholdMs(state.settings.commandNotifyThresholdMs) / 1000))}" />
          </div>
        </div>
        <div class="window-hint">点击系统通知会显示窗口并聚焦对应窗格；需要 Shell 启用 OSC 133 集成才能记录命令状态；系统免打扰 / 专注助手可能抑制通知或提示音。</div>
        <div class="config-actions">
          <button class="btn btn-mini" type="button" id="settings-test-notify">发送测试通知</button>
          <span class="window-hint" id="settings-notify-hint"></span>
        </div>
        <div class="settings-subpanel" id="settings-webhook-panel">
          <label class="form-label" for="settings-webhook-url"><span>Webhook 推送</span><span class="hint">等待输入 / 任务完成 / 窗格退出时推送；仅支持 https（本机回环可用 http），不支持内嵌凭据</span></label>
          <label class="settings-check"><input type="checkbox" id="settings-webhook-enabled" ${state.settings.webhookEnabled ? 'checked' : ''} /><span>启用 Webhook 推送</span></label>
          <div class="settings-grid settings-grid-two">
            <div>
              <label class="form-label" for="settings-webhook-url"><span>Webhook URL</span><span class="hint">Slack / 飞书 / 钉钉 / ntfy 或通用 JSON</span></label>
              <input class="text-input" id="settings-webhook-url" type="url" value="${esc(state.settings.webhookUrl || '')}" placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..." spellcheck="false" autocomplete="off" />
            </div>
            <div>
              <label class="form-label" for="settings-webhook-format"><span>消息格式</span><span class="hint">默认按域名自动识别</span></label>
              <select class="text-input" id="settings-webhook-format">
                <option value="auto" ${normalizeWebhookFormatValue(state.settings.webhookFormat) === 'auto' ? 'selected' : ''}>自动识别</option>
                <option value="json" ${normalizeWebhookFormatValue(state.settings.webhookFormat) === 'json' ? 'selected' : ''}>通用 JSON</option>
                <option value="feishu" ${normalizeWebhookFormatValue(state.settings.webhookFormat) === 'feishu' ? 'selected' : ''}>飞书</option>
                <option value="dingtalk" ${normalizeWebhookFormatValue(state.settings.webhookFormat) === 'dingtalk' ? 'selected' : ''}>钉钉</option>
                <option value="slack" ${normalizeWebhookFormatValue(state.settings.webhookFormat) === 'slack' ? 'selected' : ''}>Slack</option>
                <option value="ntfy" ${normalizeWebhookFormatValue(state.settings.webhookFormat) === 'ntfy' ? 'selected' : ''}>ntfy</option>
              </select>
            </div>
          </div>
          <div class="config-actions">
            <button class="btn btn-mini" type="button" id="settings-webhook-test">发送测试 Webhook</button>
            <span class="window-hint" id="settings-webhook-hint">Webhook URL 常含访问令牌，导出配置时会自动剔除。</span>
          </div>
        </div>
      </section>
      <section class="settings-section" id="settings-section-update">
        <div class="settings-title-row">
          <h3 class="settings-title">自动更新</h3>
          <span class="magpie-badge" id="settings-update-version">v${esc(state.version || '—')}</span>
        </div>
        <div id="settings-update-body" class="window-hint">正在读取更新状态…</div>
        <div class="config-actions">
          <button class="btn btn-primary btn-mini" type="button" id="settings-update-check">检查更新</button>
          <button class="btn btn-primary btn-mini" type="button" id="settings-update-download" hidden>下载更新</button>
          <button class="btn btn-primary btn-mini" type="button" id="settings-update-install" hidden>重启并安装</button>
          <span class="window-hint" id="settings-update-hint"></span>
        </div>
      </section>
      <section class="settings-section" id="settings-section-agents">
        <div class="settings-title-row">
          <h3 class="settings-title">本机 Agent 版本</h3>
          <button class="link-btn" type="button" id="settings-agents-refresh">刷新</button>
        </div>
        <div id="settings-agents-body" class="window-hint">正在读取本机 Agent 版本…</div>
        <div class="config-actions">
          <button class="btn btn-mini" type="button" id="settings-agents-manage">版本与更新详情…</button>
          <button class="btn btn-mini" type="button" id="settings-agents-check">检查更新</button>
          <span class="window-hint" id="settings-agents-hint"></span>
        </div>
      </section>
      <section class="settings-section" id="settings-section-shortcuts">
        <div class="settings-title-row">
          <h3 class="settings-title">快捷键</h3>
          <span class="magpie-badge">${SHORTCUT_DEFS.length} 项</span>
        </div>
        <div class="window-hint">至少包含一个修饰键（Ctrl / Alt / Shift / Meta），例如 ${esc(shortcutDisplayLabel('commandPalette'))}；修改后立即生效并保存。</div>
        <div class="settings-grid">
          ${SHORTCUT_DEFS.map(
            (def) => `
          <div>
            <label class="form-label" for="shortcut-${def.id}"><span>${esc(def.label)}</span><span class="hint">${esc(def.hint)}</span></label>
            <input class="text-input shortcut-input" id="shortcut-${def.id}" data-shortcut="${esc(def.id)}" type="text" value="${esc(state.settings.shortcuts?.[def.id] || DEFAULT_SHORTCUTS[def.id])}" spellcheck="false" autocomplete="off" />
          </div>`,
          ).join('')}
        </div>
        <div class="config-actions">
          <button class="btn btn-mini" type="button" id="shortcuts-reset">恢复默认</button>
          <span class="window-hint" id="shortcuts-hint"></span>
        </div>
      </section>
      <section class="settings-section" id="settings-section-terminal">
        <div class="settings-title-row">
          <h3 class="settings-title">终端与 Magpie</h3>
          <span class="magpie-badge">实时生效</span>
        </div>
        <div class="settings-subpanel settings-font-panel">
          <label class="form-label" for="settings-font-family"><span>终端字体</span><span class="hint">留空使用内置 Nerd Font 字体栈；未安装字体会自动回退</span></label>
          <input class="text-input" id="settings-font-family" type="text" list="settings-font-family-presets" value="${esc(state.settings.terminalFontFamily || '')}" placeholder="例如：JetBrains Mono, Cascadia Code, monospace" spellcheck="false" autocomplete="off" />
          <datalist id="settings-font-family-presets">
            <option value="'JetBrains Mono', 'Cascadia Code', Consolas, monospace"></option>
            <option value="'Cascadia Mono', 'Cascadia Code', Consolas, monospace"></option>
            <option value="'CaskaydiaCove Nerd Font Mono', 'JetBrainsMono Nerd Font', monospace"></option>
            <option value="'Fira Code', Consolas, monospace"></option>
          </datalist>
          <div class="font-preview" id="settings-font-preview">AgentSplit 终端字体预览 — The quick brown fox 0123456789</div>
        </div>
        <div class="settings-grid settings-grid-three settings-metric-grid">
          <div>
            <label class="form-label" for="settings-font-size"><span>终端字号</span><span class="hint">10–22 px</span></label>
            <input class="text-input settings-input-narrow" id="settings-font-size" type="number" min="10" max="22" step="1" value="${esc(state.settings.terminalFontSize)}" />
          </div>
          <div>
            <label class="form-label" for="settings-line-height"><span>行高</span><span class="hint">1.00–2.00</span></label>
            <input class="text-input settings-input-narrow" id="settings-line-height" type="number" min="1" max="2" step="0.05" value="${esc(clampTerminalLineHeight(state.settings.terminalLineHeight))}" />
          </div>
          <div>
            <label class="form-label" for="settings-scrollback"><span>回滚行数</span><span class="hint">1000–50000</span></label>
            <input class="text-input" id="settings-scrollback" type="number" min="1000" max="50000" step="500" value="${esc(clampTerminalScrollback(state.settings.terminalScrollback))}" />
          </div>
        </div>
        <div class="settings-grid settings-grid-two settings-theme-grid">
          <div>
            <label class="form-label" for="settings-theme"><span>配色主题</span></label>
            <select class="text-input" id="settings-theme">
              ${Object.entries(TERMINAL_THEMES)
                .map(
                  ([id, config]) =>
                    `<option value="${esc(id)}" ${normalizeTerminalTheme(state.settings.terminalTheme) === id ? 'selected' : ''}>${esc(config.label)}</option>`,
                )
                .join('')}
              <option value="custom" ${normalizeTerminalTheme(state.settings.terminalTheme) === 'custom' ? 'selected' : ''}>自定义主题…</option>
            </select>
          </div>
          <div>
            <label class="form-label" for="settings-cursor-style"><span>光标样式</span></label>
            <select class="text-input" id="settings-cursor-style">
              <option value="bar" ${normalizeTerminalCursorStyle(state.settings.terminalCursorStyle) === 'bar' ? 'selected' : ''}>竖线（|）</option>
              <option value="block" ${normalizeTerminalCursorStyle(state.settings.terminalCursorStyle) === 'block' ? 'selected' : ''}>方块（█）</option>
              <option value="underline" ${normalizeTerminalCursorStyle(state.settings.terminalCursorStyle) === 'underline' ? 'selected' : ''}>下划线（_）</option>
            </select>
          </div>
        </div>
        <label class="settings-check settings-check-card" for="settings-terminal-follow-ui">
          <input type="checkbox" id="settings-terminal-follow-ui" ${state.settings.terminalThemeFollowUi === true ? 'checked' : ''} />
          <span class="settings-check-copy"><strong>终端配色跟随界面外观（默认开启）</strong><small>终端默认与浅色 / 深色界面保持一致；关闭后可单独选择终端主题</small></span>
        </label>
        <div class="settings-subpanel settings-theme-editor">
          <label class="form-label" for="settings-theme-json"><span>自定义主题 JSON</span><span class="hint">颜色键与可选 label；未填写的键沿用对应深浅基础主题</span></label>
          <textarea class="text-input settings-theme-json" id="settings-theme-json" rows="5" spellcheck="false"></textarea>
          <div class="config-actions">
            <button class="btn btn-mini" type="button" id="settings-theme-load">从当前主题填充</button>
            <button class="btn btn-primary btn-mini" type="button" id="settings-theme-apply">应用自定义主题</button>
            <button class="btn btn-mini" type="button" id="settings-theme-export">导出当前主题</button>
            <span class="window-hint" id="settings-theme-hint"></span>
          </div>
        </div>
        <div class="settings-checks-grid">
          <label class="settings-check"><input type="checkbox" id="settings-cursor-blink" ${state.settings.terminalCursorBlink !== false ? 'checked' : ''} /><span>光标闪烁（仅聚焦窗格）</span></label>
          <label class="settings-check"><input type="checkbox" id="settings-screen-reader-mode" ${state.settings.terminalScreenReaderMode ? 'checked' : ''} /><span>屏幕阅读器模式（启用 xterm 无障碍文本层，便于辅助技术读取终端内容）</span></label>
          <label class="settings-check"><input type="checkbox" id="settings-terminal-bell" ${state.settings.terminalBell !== false ? 'checked' : ''} /><span>终端响铃（BEL）时闪烁窗格</span></label>
          <label class="settings-check"><input type="checkbox" id="settings-terminal-bell-notify" ${state.settings.terminalBellNotify === true ? 'checked' : ''} /><span>窗口失焦时发送终端响铃系统通知（3 秒内最多一次）</span></label>
          <label class="settings-check"><input type="checkbox" id="settings-copy-on-select" ${state.settings.copyOnSelect === true ? 'checked' : ''} /><span>选中文本后自动复制到剪贴板</span></label>
          <label class="settings-check"><input type="checkbox" id="settings-confirm-paste" ${state.settings.confirmMultilinePaste !== false ? 'checked' : ''} /><span>粘贴多行内容前确认（防止误执行多条命令）</span></label>
          <label class="settings-check"><input type="checkbox" id="settings-magpie-autostart" ${state.settings.magpieAutoStart ? 'checked' : ''} /><span>启动 AgentSplit 时自动启动内置 Magpie 网关</span></label>
          <label class="settings-check"><input type="checkbox" id="settings-shell-auto-integration" ${state.settings.shellAutoIntegration ? 'checked' : ''} /><span>自动加载 Shell 集成：OSC 133 命令标记 + OSC 7 目录跟踪（PowerShell / Bash / Zsh / Fish / Git Bash，新开窗格生效）</span></label>
          <label class="settings-check"><input type="checkbox" id="settings-auto-restart-panes" ${state.settings.autoRestartPanes ? 'checked' : ''} /><span>窗格异常退出时自动重启（仅非零退出码；连续失败 3 次后停止自动重启）</span></label>
          <label class="settings-check"><input type="checkbox" id="settings-restore-pane-history" ${state.settings.restorePaneHistory === true ? 'checked' : ''} /><span>重启 / 自动更新后恢复窗格最近输出（保存最近输出快照到本机，默认关闭）</span></label>
        </div>
        <div class="window-hint">浅色主题会同步调整窗格标题栏与搜索栏；自定义主题可粘贴 JSON 后点击应用。Shell 自动集成仅对随后新建的匹配 Shell 窗格生效（不改写用户 profile；Bash 使用临时 --rcfile，Zsh 使用临时 ZDOTDIR，Fish 使用临时 --init-command）；cmd/Clink 优先通过已安装的 Clink 启动并写入独立的 <code>agentsplit-osc133.lua</code>（不覆盖用户脚本）；OSC 7 跟踪 <code>cd</code> 后的当前工作目录，用于相对文件链接、新分屏目录与持久化。</div>
        <div class="config-actions settings-terminal-reset-row">
          <button class="btn btn-mini" type="button" id="settings-terminal-reset">恢复默认外观</button>
          <span class="window-hint">重置字体、字号、行高、光标样式与主题，不影响 Shell 类型与快捷键。</span>
        </div>
      </section>
      <section class="settings-section" id="settings-section-embit">
        <h3 class="settings-title">Embit 配置（当前工程）</h3>
        <div id="settings-embit-body"><div class="window-hint">正在读取 Embit 配置…</div></div>
      </section>
      <section class="settings-section" id="settings-section-ccs">
        <div class="settings-title-row"><h3 class="settings-title">CCS 迁移助手</h3><button class="link-btn" type="button" id="settings-ccs-refresh">刷新</button></div>
        <div id="settings-ccs-body"><div class="window-hint">正在检测 CC Switch…</div></div>
      </section>
      <section class="settings-section" id="settings-section-remote">
        <h3 class="settings-title">远程终端</h3>
        <div class="window-hint">直接以原生终端窗格启动 SSH 会话或进入 Docker 容器；参数逐项校验后以参数数组传给 ssh / docker，不经过 shell 拼接。</div>
        <div class="settings-subpanel">
          <div class="settings-title-row">
            <strong>SSH 主机</strong>
            <span class="magpie-badge" id="settings-ssh-count">0 个</span>
          </div>
          <div id="settings-ssh-list" class="settings-remote-list"></div>
          <div class="settings-grid settings-grid-two">
            <div>
              <label class="form-label" for="settings-ssh-name"><span>名称（可选）</span></label>
              <input class="text-input" id="settings-ssh-name" type="text" placeholder="开发机" spellcheck="false" autocomplete="off" />
            </div>
            <div>
              <label class="form-label" for="settings-ssh-user"><span>用户名</span></label>
              <input class="text-input" id="settings-ssh-user" type="text" placeholder="root" spellcheck="false" autocomplete="off" />
            </div>
            <div>
              <label class="form-label" for="settings-ssh-host"><span>主机</span><span class="hint">域名或 IP</span></label>
              <input class="text-input" id="settings-ssh-host" type="text" placeholder="example.com" spellcheck="false" autocomplete="off" />
            </div>
            <div>
              <label class="form-label" for="settings-ssh-port"><span>端口</span><span class="hint">默认 22</span></label>
              <input class="text-input" id="settings-ssh-port" type="number" min="1" max="65535" step="1" placeholder="22" />
            </div>
            <div>
              <label class="form-label" for="settings-ssh-identity"><span>私钥文件（可选）</span><span class="hint">绝对路径，例如 C:\\Users\\you\\.ssh\\id_ed25519</span></label>
              <input class="text-input" id="settings-ssh-identity" type="text" placeholder="/home/you/.ssh/id_ed25519" spellcheck="false" autocomplete="off" />
            </div>
            <div>
              <label class="form-label" for="settings-ssh-cwd"><span>远程目录（可选）</span><span class="hint">绝对路径，例如 /srv/app</span></label>
              <input class="text-input" id="settings-ssh-cwd" type="text" placeholder="/srv/app" spellcheck="false" autocomplete="off" />
            </div>
          </div>
          <div class="config-actions">
            <button class="btn btn-mini" type="button" id="settings-ssh-add">添加 SSH 主机</button>
            <span class="window-hint" id="settings-ssh-hint"></span>
          </div>
        </div>
        <div class="settings-subpanel">
          <div class="settings-title-row"><strong>Docker 容器</strong></div>
          <div class="settings-grid settings-grid-two">
            <div>
              <label class="form-label" for="settings-docker-container"><span>容器名 / ID</span></label>
              <input class="text-input" id="settings-docker-container" type="text" placeholder="my-dev-container" spellcheck="false" autocomplete="off" />
            </div>
            <div>
              <label class="form-label" for="settings-docker-shell"><span>Shell（可选）</span><span class="hint">默认 /bin/bash</span></label>
              <input class="text-input" id="settings-docker-shell" type="text" placeholder="/bin/bash" spellcheck="false" autocomplete="off" />
            </div>
            <div>
              <label class="form-label" for="settings-docker-user"><span>用户（可选）</span></label>
              <input class="text-input" id="settings-docker-user" type="text" placeholder="root" spellcheck="false" autocomplete="off" />
            </div>
            <div>
              <label class="form-label" for="settings-docker-workdir"><span>工作目录（可选）</span></label>
              <input class="text-input" id="settings-docker-workdir" type="text" placeholder="/workspace" spellcheck="false" autocomplete="off" />
            </div>
          </div>
          <div class="config-actions">
            <button class="btn btn-primary btn-mini" type="button" id="settings-docker-open">打开 Docker 窗格</button>
            <span class="window-hint" id="settings-docker-hint"></span>
          </div>
        </div>
        <div class="settings-subpanel">
          <div class="settings-title-row">
            <strong>远程开发工作区</strong>
            <span class="magpie-badge" id="settings-remote-ws-count">0 个</span>
          </div>
          <div id="settings-remote-ws-list" class="settings-remote-list"></div>
          <div class="window-hint">保存上方 SSH（含远程目录）或 Docker（含容器工作目录）为工作区，打开时直接进入对应环境。</div>
          <div class="config-actions">
            <button class="btn btn-mini" type="button" id="settings-remote-ws-save-ssh">保存当前 SSH 为工作区</button>
            <button class="btn btn-mini" type="button" id="settings-remote-ws-save-docker">保存当前 Docker 为工作区</button>
            <span class="window-hint" id="settings-remote-ws-hint"></span>
          </div>
        </div>
      </section>
      <section class="settings-section" id="settings-section-backup">
        <h3 class="settings-title">配置备份</h3>
        <div class="window-hint">导出设置、代码片段与布局模板为 JSON（Webhook URL 等令牌会自动剔除）；导入时可选择合并或替换现有配置。</div>
        <div class="config-actions">
          <button class="btn btn-mini" type="button" id="settings-config-export">导出配置…</button>
          <label class="btn btn-mini" for="settings-config-import-file">导入配置…</label>
          <input type="file" id="settings-config-import-file" accept="application/json,.json" hidden />
          <select class="text-input settings-input-narrow" id="settings-config-import-mode" aria-label="导入方式">
            <option value="merge">合并（保留现有）</option>
            <option value="replace">替换（覆盖现有）</option>
          </select>
          <span class="window-hint" id="settings-config-hint"></span>
        </div>
      </section>
      <section class="settings-section" id="settings-section-daemon">
        <h3 class="settings-title">后台会话守护</h3>
        <div class="window-hint">桌面版由后台守护进程托管窗格与内置 Magpie；关闭窗口/退出应用后终端进程继续运行，重新打开自动恢复，直到手动停止守护。</div>
        <div class="config-actions">
          <button class="btn btn-danger btn-mini" type="button" id="settings-stop-daemon" hidden>停止后台守护并退出应用</button>
          <span class="window-hint" id="settings-daemon-hint"></span>
        </div>
      </section>
    </div>
    <div class="modal-foot">
      <span class="window-hint settings-foot-note">更改自动保存到本机配置</span>
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  let settingsNavObserver = null;
  openModal({
    html,
    onClose: () => {
      updateStatusSync = null;
      modalAgentStatusSync = null;
      settingsNavObserver?.disconnect();
      settingsNavObserver = null;
    },
    onMount(modal) {
      const settingsBodyEl = modal.querySelector('.modal-body');
      const settingsNavEl = modal.querySelector('.settings-nav');
      const settingsNavButtons = Array.from(modal.querySelectorAll('[data-settings-target]'));
      const syncSettingsNavCue = () => {
        if (!settingsNavEl) return;
        const hasOverflow = settingsNavEl.scrollWidth > settingsNavEl.clientWidth + 1;
        settingsNavEl.classList.toggle('is-scrollable', hasOverflow);
        settingsNavEl.classList.toggle('is-at-start', settingsNavEl.scrollLeft <= 1);
        settingsNavEl.classList.toggle(
          'is-at-end',
          settingsNavEl.scrollLeft + settingsNavEl.clientWidth >= settingsNavEl.scrollWidth - 1,
        );
      };
      for (const button of settingsNavButtons) {
        if (button.dataset.settingsTarget) button.setAttribute('aria-controls', button.dataset.settingsTarget);
      }
      const setActiveSettingsNav = (targetId) => {
        let activeButton = null;
        for (const button of settingsNavButtons) {
          const active = button.dataset.settingsTarget === targetId;
          button.classList.toggle('is-active', active);
          if (active) {
            activeButton = button;
            button.setAttribute('aria-current', 'true');
          } else {
            button.removeAttribute('aria-current');
          }
        }
        if (activeButton && settingsNavEl && settingsNavEl.scrollWidth > settingsNavEl.clientWidth + 1) {
          try {
            activeButton.scrollIntoView({ inline: 'nearest', block: 'nearest' });
          } catch {
            // ignore scroll failures
          }
          requestAnimationFrame(syncSettingsNavCue);
        }
      };
      const jumpToSettingsSection = (targetId) => {
        const section = targetId ? modal.querySelector(`#${targetId}`) : null;
        if (!section) return;
        setActiveSettingsNav(targetId);
        section.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
      };
      for (const button of settingsNavButtons) {
        button.addEventListener('click', () => jumpToSettingsSection(button.dataset.settingsTarget));
      }
      settingsNavEl?.addEventListener('scroll', syncSettingsNavCue, { passive: true });
      if (settingsNavEl && typeof ResizeObserver === 'function') {
        settingsNavObserver = new ResizeObserver(() => syncSettingsNavCue());
        settingsNavObserver.observe(settingsNavEl);
      }
      requestAnimationFrame(syncSettingsNavCue);
      if (settingsNavButtons[0]) setActiveSettingsNav(settingsNavButtons[0].dataset.settingsTarget);
      if (settingsBodyEl) {
        let navRaf = 0;
        settingsBodyEl.addEventListener('scroll', () => {
          if (navRaf) return;
          navRaf = requestAnimationFrame(() => {
            navRaf = 0;
            const atBottom =
              settingsBodyEl.scrollHeight > settingsBodyEl.clientHeight + 2 &&
              settingsBodyEl.scrollTop + settingsBodyEl.clientHeight >= settingsBodyEl.scrollHeight - 2;
            let current = settingsNavButtons[0]?.dataset.settingsTarget || '';
            if (atBottom) {
              current = settingsNavButtons[settingsNavButtons.length - 1]?.dataset.settingsTarget || current;
            } else {
              const threshold = settingsBodyEl.getBoundingClientRect().top + 28;
              for (const button of settingsNavButtons) {
                const section = modal.querySelector(`#${button.dataset.settingsTarget}`);
                if (section && section.getBoundingClientRect().top <= threshold) current = button.dataset.settingsTarget;
              }
            }
            if (current) setActiveSettingsNav(current);
          });
        });
      }
      if (options.section) {
        setTimeout(() => jumpToSettingsSection(options.section), 80);
      }
      const notificationsEl = modal.querySelector('#settings-notifications');
      const shortcutInputs = Array.from(modal.querySelectorAll('[data-shortcut]'));
      const shortcutHintEl = modal.querySelector('#shortcuts-hint');
      const shortcutsResetBtn = modal.querySelector('#shortcuts-reset');
      const updateVersionEl = modal.querySelector('#settings-update-version');
      const updateBodyEl = modal.querySelector('#settings-update-body');
      const updateHintEl = modal.querySelector('#settings-update-hint');
      const updateCheckBtn = modal.querySelector('#settings-update-check');
      const updateDownloadBtn = modal.querySelector('#settings-update-download');
      const updateInstallBtn = modal.querySelector('#settings-update-install');
      const notifyBgEl = modal.querySelector('#settings-notify-bg');
      const notifySoundEl = modal.querySelector('#settings-notification-sound');
      const commandNotifyEl = modal.querySelector('#settings-command-notify');
      const commandNotifyThresholdEl = modal.querySelector('#settings-command-notify-threshold');
      const notifyHint = modal.querySelector('#settings-notify-hint');
      const testNotifyBtn = modal.querySelector('#settings-test-notify');
      const uiThemeEl = modal.querySelector('#settings-ui-theme');
      const terminalFollowUiEl = modal.querySelector('#settings-terminal-follow-ui');
      const fontSizeEl = modal.querySelector('#settings-font-size');
      const fontFamilyEl = modal.querySelector('#settings-font-family');
      const fontPreviewEl = modal.querySelector('#settings-font-preview');
      const fontPresetsEl = modal.querySelector('#settings-font-family-presets');
      const lineHeightEl = modal.querySelector('#settings-line-height');
      const themeEl = modal.querySelector('#settings-theme');
      const themeJsonEl = modal.querySelector('#settings-theme-json');
      const themeLoadBtn = modal.querySelector('#settings-theme-load');
      const themeApplyBtn = modal.querySelector('#settings-theme-apply');
      const themeExportBtn = modal.querySelector('#settings-theme-export');
      const themeHintEl = modal.querySelector('#settings-theme-hint');
      const terminalResetBtn = modal.querySelector('#settings-terminal-reset');
      const cursorStyleEl = modal.querySelector('#settings-cursor-style');
      const cursorBlinkEl = modal.querySelector('#settings-cursor-blink');
      const screenReaderModeEl = modal.querySelector('#settings-screen-reader-mode');
      const terminalBellEl = modal.querySelector('#settings-terminal-bell');
      const terminalBellNotifyEl = modal.querySelector('#settings-terminal-bell-notify');
      const scrollbackEl = modal.querySelector('#settings-scrollback');
      const copyOnSelectEl = modal.querySelector('#settings-copy-on-select');
      const confirmPasteEl = modal.querySelector('#settings-confirm-paste');
      const magpieAutoEl = modal.querySelector('#settings-magpie-autostart');
      const shellAutoIntegrationEl = modal.querySelector('#settings-shell-auto-integration');
      const autoRestartPanesEl = modal.querySelector('#settings-auto-restart-panes');
      const restorePaneHistoryEl = modal.querySelector('#settings-restore-pane-history');
      const embitBody = modal.querySelector('#settings-embit-body');
      const ccsBody = modal.querySelector('#settings-ccs-body');
      const agentsBodyEl = modal.querySelector('#settings-agents-body');
      const agentsRefreshBtn = modal.querySelector('#settings-agents-refresh');
      const agentsManageBtn = modal.querySelector('#settings-agents-manage');
      const agentsCheckBtn = modal.querySelector('#settings-agents-check');
      const agentsHintEl = modal.querySelector('#settings-agents-hint');
      const ccsRefreshBtn = modal.querySelector('#settings-ccs-refresh');
      const stopDaemonBtn = modal.querySelector('#settings-stop-daemon');
      const daemonHint = modal.querySelector('#settings-daemon-hint');
      const webhookEnabledEl = modal.querySelector('#settings-webhook-enabled');
      const webhookUrlEl = modal.querySelector('#settings-webhook-url');
      const webhookFormatEl = modal.querySelector('#settings-webhook-format');
      const webhookTestBtn = modal.querySelector('#settings-webhook-test');
      const webhookHintEl = modal.querySelector('#settings-webhook-hint');
      const sshListEl = modal.querySelector('#settings-ssh-list');
      const sshCountEl = modal.querySelector('#settings-ssh-count');
      const sshNameEl = modal.querySelector('#settings-ssh-name');
      const sshUserEl = modal.querySelector('#settings-ssh-user');
      const sshHostEl = modal.querySelector('#settings-ssh-host');
      const sshPortEl = modal.querySelector('#settings-ssh-port');
      const sshIdentityEl = modal.querySelector('#settings-ssh-identity');
      const sshCwdEl = modal.querySelector('#settings-ssh-cwd');
      const sshAddBtn = modal.querySelector('#settings-ssh-add');
      const sshHintEl = modal.querySelector('#settings-ssh-hint');
      const dockerContainerEl = modal.querySelector('#settings-docker-container');
      const dockerShellEl = modal.querySelector('#settings-docker-shell');
      const dockerUserEl = modal.querySelector('#settings-docker-user');
      const dockerWorkdirEl = modal.querySelector('#settings-docker-workdir');
      const dockerOpenBtn = modal.querySelector('#settings-docker-open');
      const dockerHintEl = modal.querySelector('#settings-docker-hint');
      const remoteWsListEl = modal.querySelector('#settings-remote-ws-list');
      const remoteWsCountEl = modal.querySelector('#settings-remote-ws-count');
      const remoteWsSaveSshBtn = modal.querySelector('#settings-remote-ws-save-ssh');
      const remoteWsSaveDockerBtn = modal.querySelector('#settings-remote-ws-save-docker');
      const remoteWsHintEl = modal.querySelector('#settings-remote-ws-hint');
      const configExportBtn = modal.querySelector('#settings-config-export');
      const configImportInput = modal.querySelector('#settings-config-import-file');
      const configImportModeEl = modal.querySelector('#settings-config-import-mode');
      const configHintEl = modal.querySelector('#settings-config-hint');
      const persist = async (patch, message = '已保存') => {
        try {
          const next = await saveSettings(patch);
          showToast({ tone: 'success', title: message, timeout: 2200 });
          return next;
        } catch (err) {
          showToast({ tone: 'error', title: '保存设置失败', text: err?.message || '未知错误' });
          return null;
        }
      };
      const syncFontPreview = () => {
        if (!fontPreviewEl) return;
        fontPreviewEl.style.fontFamily = normalizeTerminalFontFamily(fontFamilyEl.value) || FONT_FAMILY;
      };
      const syncTerminalThemeControl = () => {
        if (themeEl && terminalFollowUiEl) themeEl.disabled = Boolean(terminalFollowUiEl.checked);
      };
      uiThemeEl?.addEventListener('change', () =>
        persist({ uiTheme: normalizeUiTheme(uiThemeEl.value) }, '界面外观已更新'),
      );
      const uiThemeBadgeEl = modal.querySelector('#settings-ui-theme-badge');
      const uiThemeChoices = Array.from(modal.querySelectorAll('[data-ui-theme-choice]'));
      const uiThemeLabels = { light: '浅色', dark: '深色', system: '跟随系统' };
      const syncUiThemeChoices = () => {
        const value = normalizeUiTheme(uiThemeEl?.value);
        for (const choice of uiThemeChoices) {
          const active = choice.dataset.uiThemeChoice === value;
          choice.classList.toggle('is-active', active);
          choice.setAttribute('aria-checked', active ? 'true' : 'false');
          choice.tabIndex = active ? 0 : -1;
        }
        if (uiThemeBadgeEl) uiThemeBadgeEl.textContent = uiThemeLabels[value] || '浅色';
      };
      for (const choice of uiThemeChoices) {
        choice.addEventListener('click', () => {
          const value = normalizeUiTheme(choice.dataset.uiThemeChoice);
          if (uiThemeEl && uiThemeEl.value !== value) {
            uiThemeEl.value = value;
            uiThemeEl.dispatchEvent(new Event('change', { bubbles: true }));
          }
          syncUiThemeChoices();
        });
        choice.addEventListener('keydown', (event) => {
          const step =
            event.key === 'ArrowRight' || event.key === 'ArrowDown'
              ? 1
              : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
                ? -1
                : 0;
          if (!step) return;
          event.preventDefault();
          const index = uiThemeChoices.indexOf(choice);
          const next = uiThemeChoices[(index + step + uiThemeChoices.length) % uiThemeChoices.length];
          next?.focus();
          next?.click();
        });
      }
      uiThemeEl?.addEventListener('change', syncUiThemeChoices);
      syncUiThemeChoices();
      terminalFollowUiEl?.addEventListener('change', () => {
        syncTerminalThemeControl();
        persist(
          { terminalThemeFollowUi: Boolean(terminalFollowUiEl.checked) },
          terminalFollowUiEl.checked ? '终端配色将跟随界面外观' : '终端配色已恢复独立设置',
        );
      });
      syncTerminalThemeControl();
      if (fontPresetsEl) {
        const candidates = [
          'JetBrains Mono',
          'Cascadia Code',
          'Cascadia Mono',
          'Fira Code',
          'CaskaydiaCove Nerd Font Mono',
          'MesloLGS NF',
          'Consolas',
          'Courier New',
          'Victor Mono',
          'Hack',
          'Source Code Pro',
          'Ubuntu Mono',
        ];
        for (const name of detectInstalledFontNames(candidates)) {
          const option = document.createElement('option');
          option.value = `'${name}', monospace`;
          fontPresetsEl.appendChild(option);
        }
      }
      if (themeJsonEl) {
        const selected = normalizeTerminalTheme(themeEl.value);
        themeJsonEl.value =
          selected === 'custom' && state.settings.terminalCustomTheme
            ? JSON.stringify(state.settings.terminalCustomTheme, null, 2)
            : themeConfigToJson(terminalThemeConfig(selected));
      }
      syncFontPreview();
      notificationsEl.addEventListener('change', async () => {
        if (
          notificationsEl.checked &&
          !window.agentsplitDesktop?.notify &&
          typeof Notification !== 'undefined' &&
          Notification.permission === 'default'
        ) {
          try {
            await Notification.requestPermission();
          } catch {
            // ignore
          }
        }
        persist({ notificationsEnabled: notificationsEl.checked });
      });
      notifyBgEl.addEventListener('change', () => persist({ notifyOnlyWhenUnfocused: notifyBgEl.checked }));
      notifySoundEl.addEventListener('change', () => persist({ notificationSound: notifySoundEl.checked }));
      commandNotifyEl?.addEventListener('change', () =>
        persist({ commandNotifyEnabled: commandNotifyEl.checked }, '命令通知设置已更新'),
      );
      commandNotifyThresholdEl?.addEventListener('change', () => {
        const ms = clampCommandNotifyThresholdMs((Number(commandNotifyThresholdEl.value) || 10) * 1000);
        commandNotifyThresholdEl.value = String(Math.round(ms / 1000));
        persist({ commandNotifyThresholdMs: ms }, '长命令通知阈值已更新');
      });
      testNotifyBtn.addEventListener('click', () => {
        notifySystem('AgentSplit 测试通知', '系统通知已启用：等待输入或任务完成时会提醒你。', { force: true });
        notifyHint.textContent = '已发送（点击通知可聚焦窗格；若未显示请检查系统通知权限）';
      });
      webhookEnabledEl?.addEventListener('change', () =>
        persist(
          { webhookEnabled: webhookEnabledEl.checked },
          webhookEnabledEl.checked ? '已启用 Webhook 推送' : '已关闭 Webhook 推送',
        ),
      );
      webhookFormatEl?.addEventListener('change', () =>
        persist({ webhookFormat: normalizeWebhookFormatValue(webhookFormatEl.value) }, 'Webhook 格式已更新'),
      );
      webhookUrlEl?.addEventListener('change', async () => {
        const value = webhookUrlEl.value.trim();
        const saved = await persist({ webhookUrl: value }, value ? 'Webhook URL 已保存' : 'Webhook URL 已清空');
        if (!saved) {
          webhookUrlEl.value = state.settings.webhookUrl || '';
          if (webhookHintEl) {
            webhookHintEl.textContent = 'Webhook URL 无效：仅支持 https（本机回环可用 http），且不能包含用户名密码。';
          }
        } else if (webhookHintEl) {
          webhookHintEl.textContent = value
            ? 'Webhook URL 已保存，可点击左侧按钮发送测试。'
            : 'Webhook URL 常含访问令牌，导出配置时会自动剔除。';
        }
      });
      webhookTestBtn?.addEventListener('click', async () => {
        webhookTestBtn.disabled = true;
        if (webhookHintEl) webhookHintEl.textContent = '正在发送测试 Webhook…';
        try {
          const result = await apiFetch('/api/webhook/test', {
            method: 'POST',
            body: {
              url: webhookUrlEl?.value.trim() || '',
              format: normalizeWebhookFormatValue(webhookFormatEl?.value),
            },
          });
          if (webhookHintEl) {
            webhookHintEl.textContent = `测试已发送（格式：${result.format || 'json'}，HTTP ${result.status ?? 200}）`;
          }
          showToast({ tone: 'success', title: '测试 Webhook 已发送' });
        } catch (err) {
          if (webhookHintEl) webhookHintEl.textContent = `发送失败：${err?.message || '未知错误'}`;
          showToast({ tone: 'error', title: '测试 Webhook 发送失败', text: err?.message || '未知错误' });
        } finally {
          webhookTestBtn.disabled = false;
        }
      });
      const readSshForm = (hintEl) => {
        const host = (sshHostEl?.value || '').trim();
        const user = (sshUserEl?.value || '').trim();
        const portRaw = (sshPortEl?.value || '').trim();
        const port = portRaw ? Number(portRaw) : 22;
        const identityFile = (sshIdentityEl?.value || '').trim();
        const cwd = (sshCwdEl?.value || '').trim();
        if (!host) {
          if (hintEl) hintEl.textContent = '请填写主机地址。';
          sshHostEl?.focus();
          return null;
        }
        if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/.test(host)) {
          if (hintEl) hintEl.textContent = '主机格式不合法（仅支持域名、IPv4 或 IPv6）。';
          sshHostEl?.focus();
          return null;
        }
        if (user && !/^[A-Za-z0-9._-]{1,64}$/.test(user)) {
          if (hintEl) hintEl.textContent = '用户名格式不合法。';
          sshUserEl?.focus();
          return null;
        }
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          if (hintEl) hintEl.textContent = '端口必须是 1–65535 的整数。';
          sshPortEl?.focus();
          return null;
        }
        if (identityFile && !/^(\/|[A-Za-z]:[\\/])/.test(identityFile)) {
          if (hintEl) hintEl.textContent = '私钥文件必须是绝对路径。';
          sshIdentityEl?.focus();
          return null;
        }
        if (cwd && (cwd.length > 1024 || /[\x00-\x1f\x7f]/.test(cwd) || !cwd.startsWith('/'))) {
          if (hintEl) hintEl.textContent = '远程目录必须是绝对路径（以 / 开头，例如 /srv/app）。';
          sshCwdEl?.focus();
          return null;
        }
        return { kind: 'ssh', host, user, port, identityFile, ...(cwd ? { cwd } : {}) };
      };
      const readDockerForm = (hintEl) => {
        const container = (dockerContainerEl?.value || '').trim();
        if (!container) {
          if (hintEl) hintEl.textContent = '请填写容器名或 ID。';
          dockerContainerEl?.focus();
          return null;
        }
        if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(container)) {
          if (hintEl) hintEl.textContent = '容器名格式不合法（仅支持字母、数字、_ . -）。';
          dockerContainerEl?.focus();
          return null;
        }
        return {
          kind: 'docker',
          container,
          shell: (dockerShellEl?.value || '').trim() || undefined,
          user: (dockerUserEl?.value || '').trim() || undefined,
          workdir: (dockerWorkdirEl?.value || '').trim() || undefined,
        };
      };
      let remoteWorkspaces = [];
      const renderRemoteWorkspaces = () => {
        if (!remoteWsListEl) return;
        if (remoteWsCountEl) remoteWsCountEl.textContent = `${remoteWorkspaces.length} 个`;
        if (!remoteWorkspaces.length) {
          remoteWsListEl.innerHTML =
            '<div class="window-hint">还没有保存的远程开发工作区，填写上方 SSH 或 Docker 表单后点击“保存当前…为工作区”。</div>';
          return;
        }
        remoteWsListEl.innerHTML = remoteWorkspaces
          .map((workspace) => {
            const r = workspace.remote || {};
            const target = r.kind === 'ssh'
              ? `${r.user ? `${r.user}@` : ''}${r.host || ''}${r.port ? `:${r.port}` : ''}${r.cwd ? ` · ${r.cwd}` : ''}`
              : `docker:${r.container || ''}${r.workdir ? ` · ${r.workdir}` : ''}`;
            return `<div class="settings-remote-item">
              <span class="settings-remote-meta"><strong>${esc(workspace.name || target)}</strong><small>${esc(target)}</small></span>
              <span class="settings-remote-actions">
                <button class="btn btn-primary btn-mini" type="button" data-remote-ws-open="${esc(workspace.id)}">打开窗格</button>
                <button class="btn btn-mini" type="button" data-remote-ws-remove="${esc(workspace.id)}">删除</button>
              </span>
            </div>`;
          })
          .join('');
      };
      const loadRemoteWorkspaces = async () => {
        try {
          const data = await apiFetch('/api/remote-workspaces');
          remoteWorkspaces = Array.isArray(data.workspaces) ? data.workspaces : [];
          renderRemoteWorkspaces();
        } catch (error) {
          if (remoteWsHintEl) remoteWsHintEl.textContent = `读取远程工作区失败：${error?.message || '未知错误'}`;
        }
      };
      const saveRemoteWorkspace = async (name, remote) => {
        try {
          const data = await apiFetch('/api/remote-workspaces', {
            method: 'POST',
            body: { ...(name ? { name } : {}), remote },
          });
          remoteWorkspaces = Array.isArray(data.workspaces) ? data.workspaces : remoteWorkspaces;
          renderRemoteWorkspaces();
          if (remoteWsHintEl) remoteWsHintEl.textContent = data.workspace?.name ? `已保存工作区：${data.workspace.name}` : '已保存远程工作区';
        } catch (error) {
          if (remoteWsHintEl) remoteWsHintEl.textContent = `保存远程工作区失败：${error?.message || '未知错误'}`;
          showToast({ tone: 'error', title: '保存远程工作区失败', text: error?.message || '未知错误' });
        }
      };
      const renderSshHosts = () => {
        if (!sshListEl) return;
        const hosts = Array.isArray(state.settings.sshHosts) ? state.settings.sshHosts : [];
        if (sshCountEl) sshCountEl.textContent = `${hosts.length} 个`;
        if (!hosts.length) {
          sshListEl.innerHTML =
            '<div class="window-hint">还没有保存的 SSH 主机，填写下方表单后点击“添加 SSH 主机”。</div>';
          return;
        }
        sshListEl.innerHTML = hosts
          .map((host) => {
            const target = `${host.user ? `${host.user}@` : ''}${host.host}${host.port ? `:${host.port}` : ''}`;
            return `<div class="settings-remote-item">
              <span class="settings-remote-meta"><strong>${esc(host.name || target)}</strong><small>${esc(target)}${host.cwd ? ` · 目录 ${esc(host.cwd)}` : ''}${host.identityFile ? ` · 私钥 ${esc(host.identityFile)}` : ''}</small></span>
              <span class="settings-remote-actions">
                <button class="btn btn-primary btn-mini" type="button" data-ssh-open="${esc(host.id)}">打开窗格</button>
                <button class="btn btn-mini" type="button" data-ssh-remove="${esc(host.id)}">删除</button>
              </span>
            </div>`;
          })
          .join('');
      };
      renderSshHosts();
      renderRemoteWorkspaces();
      loadRemoteWorkspaces();
      sshListEl?.addEventListener('click', async (event) => {
        const openBtn = event.target.closest('[data-ssh-open]');
        if (openBtn) {
          const host = (state.settings.sshHosts || []).find((item) => item.id === openBtn.dataset.sshOpen);
          if (!host) return;
          const pane = await spawnRemotePane(
            {
              kind: 'ssh',
              host: host.host,
              user: host.user,
              port: host.port,
              identityFile: host.identityFile,
              ...(host.cwd ? { cwd: host.cwd } : {}),
            },
            { title: host.name && host.name !== host.id ? host.name : undefined },
          );
          if (pane) closeModal({ restoreFocus: false });
          return;
        }
        const removeBtn = event.target.closest('[data-ssh-remove]');
        if (removeBtn) {
          const next = (state.settings.sshHosts || []).filter((item) => item.id !== removeBtn.dataset.sshRemove);
          const saved = await persist({ sshHosts: next }, '已删除 SSH 主机');
          if (saved) {
            if (sshHintEl) sshHintEl.textContent = '';
            renderSshHosts();
          }
        }
      });
      sshAddBtn?.addEventListener('click', async () => {
        const remote = readSshForm(sshHintEl);
        if (!remote) return;
        const existing = Array.isArray(state.settings.sshHosts) ? state.settings.sshHosts : [];
        const saved = await persist(
          {
            sshHosts: [
              ...existing,
              {
                name: (sshNameEl?.value || '').trim(),
                user: remote.user,
                host: remote.host,
                port: remote.port,
                identityFile: remote.identityFile,
                ...(remote.cwd ? { cwd: remote.cwd } : {}),
              },
            ],
          },
          '已添加 SSH 主机',
        );
        if (saved) {
          for (const el of [sshNameEl, sshUserEl, sshHostEl, sshPortEl, sshIdentityEl, sshCwdEl]) {
            if (el) el.value = '';
          }
          if (sshHintEl) sshHintEl.textContent = '';
          renderSshHosts();
        }
      });
      dockerOpenBtn?.addEventListener('click', async () => {
        const remote = readDockerForm(dockerHintEl);
        if (!remote) return;
        const pane = await spawnRemotePane(remote, { title: `docker:${remote.container}` });
        if (pane) closeModal({ restoreFocus: false });
        else if (dockerHintEl) dockerHintEl.textContent = '打开失败，请检查容器名与本机 Docker 是否可用。';
      });
      remoteWsListEl?.addEventListener('click', async (event) => {
        const openBtn = event.target.closest('[data-remote-ws-open]');
        if (openBtn) {
          const workspace = remoteWorkspaces.find((item) => item.id === openBtn.dataset.remoteWsOpen);
          if (!workspace) return;
          const pane = await spawnRemotePane(workspace.remote, { title: workspace.name });
          if (pane) closeModal({ restoreFocus: false });
          return;
        }
        const removeBtn = event.target.closest('[data-remote-ws-remove]');
        if (removeBtn) {
          try {
            const data = await apiFetch(`/api/remote-workspaces?id=${encodeURIComponent(removeBtn.dataset.remoteWsRemove)}`, { method: 'DELETE' });
            remoteWorkspaces = Array.isArray(data.workspaces) ? data.workspaces : remoteWorkspaces;
            renderRemoteWorkspaces();
            if (remoteWsHintEl) remoteWsHintEl.textContent = '已删除远程工作区。';
          } catch (error) {
            if (remoteWsHintEl) remoteWsHintEl.textContent = `删除失败：${error?.message || '未知错误'}`;
          }
        }
      });
      remoteWsSaveSshBtn?.addEventListener('click', async () => {
        const remote = readSshForm(remoteWsHintEl);
        if (!remote) return;
        await saveRemoteWorkspace((sshNameEl?.value || '').trim(), remote);
      });
      remoteWsSaveDockerBtn?.addEventListener('click', async () => {
        const remote = readDockerForm(remoteWsHintEl);
        if (!remote) return;
        await saveRemoteWorkspace('', remote);
      });
      configExportBtn?.addEventListener('click', async () => {
        if (configHintEl) configHintEl.textContent = '正在导出…';
        try {
          const data = await apiFetch('/api/config/export');
          const result = await saveTextFile({
            title: '导出 AgentSplit 配置',
            defaultName: sanitizeExportFilename(`agentsplit-config-${exportTimestamp()}`, '.json'),
            content: JSON.stringify(data, null, 2),
          });
          if (result?.canceled) {
            if (configHintEl) configHintEl.textContent = '已取消导出。';
            return;
          }
          if (configHintEl) {
            configHintEl.textContent = `已导出设置、${(data.snippets || []).length} 个代码片段与 ${(data.templates || []).length} 个布局模板${data.redacted?.length ? '（已剔除 Webhook URL）' : ''}。`;
          }
        } catch (err) {
          if (configHintEl) configHintEl.textContent = `导出失败：${err?.message || '未知错误'}`;
          showToast({ tone: 'error', title: '导出配置失败', text: err?.message || '未知错误' });
        }
      });
      configImportInput?.addEventListener('change', async () => {
        const file = configImportInput.files?.[0];
        configImportInput.value = '';
        if (!file) return;
        if (configHintEl) configHintEl.textContent = `正在读取 ${file.name}…`;
        let parsed;
        try {
          parsed = JSON.parse(await file.text());
        } catch {
          if (configHintEl) configHintEl.textContent = '导入失败：文件不是合法的 JSON。';
          showToast({ tone: 'error', title: '导入配置失败', text: '文件不是合法的 JSON' });
          return;
        }
        try {
          const mode = configImportModeEl?.value === 'replace' ? 'replace' : 'merge';
          const result = await apiFetch('/api/config/import', {
            method: 'POST',
            body: { config: parsed, mode },
          });
          const parts = [];
          if (result.settingsUpdated) parts.push('设置已导入');
          if (result.snippets) parts.push(`代码片段 +${result.snippets.added} / 更新 ${result.snippets.updated}`);
          if (result.templates) parts.push(`模板 +${result.templates.added} / 更新 ${result.templates.updated}`);
          const invalid = (result.invalidSnippets || 0) + (result.invalidTemplates || 0);
          const summary = `${parts.join('，') || '没有变更'}${invalid ? `；忽略 ${invalid} 项无效条目` : ''}`;
          showToast({ tone: 'success', title: '配置导入完成', text: summary });
          await loadSettings();
          closeModal({ restoreFocus: false });
          openSettingsModal({ section: 'settings-section-backup' });
          const nextHint = document.querySelector('#settings-config-hint');
          if (nextHint) nextHint.textContent = `导入完成：${summary}`;
        } catch (err) {
          if (configHintEl) configHintEl.textContent = `导入失败：${err?.message || '未知错误'}`;
          showToast({ tone: 'error', title: '导入配置失败', text: err?.message || '未知错误' });
        }
      });
      fontSizeEl.addEventListener('change', () => {
        const value = Math.max(10, Math.min(22, Math.round(Number(fontSizeEl.value) || 13)));
        fontSizeEl.value = String(value);
        persist({ terminalFontSize: value });
      });
      fontFamilyEl.addEventListener('input', syncFontPreview);
      fontFamilyEl.addEventListener('change', () => {
        const value = normalizeTerminalFontFamily(fontFamilyEl.value);
        fontFamilyEl.value = value;
        syncFontPreview();
        persist({ terminalFontFamily: value });
      });
      lineHeightEl.addEventListener('change', () => {
        const value = clampTerminalLineHeight(lineHeightEl.value);
        lineHeightEl.value = String(value);
        persist({ terminalLineHeight: value });
      });
      themeEl.addEventListener('change', async () => {
        const value = normalizeTerminalTheme(themeEl.value);
        if (value === 'custom') {
          const parsed = parseCustomThemeJson(themeJsonEl?.value || '');
          if (!parsed) {
            if (themeHintEl) themeHintEl.textContent = 'JSON 无效：至少包含一个合法颜色键（如 background、foreground、red）。';
            const previous = normalizeTerminalTheme(state.settings.terminalTheme);
            themeEl.value = previous === 'custom' ? 'dark' : previous;
            return;
          }
          if (themeHintEl) themeHintEl.textContent = '';
          const next = await persist({ terminalTheme: 'custom', terminalCustomTheme: parsed }, '已应用自定义主题');
          if (next && themeJsonEl) themeJsonEl.value = JSON.stringify(parsed, null, 2);
          return;
        }
        if (themeHintEl) themeHintEl.textContent = '';
        const next = await persist({ terminalTheme: value });
        if (next && themeJsonEl) themeJsonEl.value = themeConfigToJson(terminalThemeConfig(value));
      });
      themeLoadBtn?.addEventListener('click', () => {
        const value = normalizeTerminalTheme(themeEl.value);
        if (!themeJsonEl) return;
        themeJsonEl.value = themeConfigToJson(terminalThemeConfig(value));
        if (themeHintEl) themeHintEl.textContent = '已填充当前主题 JSON；可修改颜色后点击“应用自定义主题”。';
      });
      themeApplyBtn?.addEventListener('click', async () => {
        const parsed = parseCustomThemeJson(themeJsonEl?.value || '');
        if (!parsed) {
          if (themeHintEl) themeHintEl.textContent = 'JSON 无效或没有任何合法颜色键。';
          showToast({ tone: 'error', title: '无法应用自定义主题', text: '请检查 JSON 与颜色值格式，例如 "#0b0f16" 或 "rgba(56, 189, 248, 0.28)"' });
          return;
        }
        themeEl.value = 'custom';
        const next = await persist({ terminalTheme: 'custom', terminalCustomTheme: parsed }, '已应用自定义主题');
        if (next) {
          if (themeJsonEl) themeJsonEl.value = JSON.stringify(parsed, null, 2);
          if (themeHintEl) themeHintEl.textContent = `已应用自定义主题「${parsed.label}」`;
        }
      });
      themeExportBtn?.addEventListener('click', async () => {
        const content = String(themeJsonEl?.value || '').trim() || themeConfigToJson(terminalThemeConfig(themeEl.value));
        const parsed = parseCustomThemeJson(content);
        const label = parsed?.label || normalizeTerminalTheme(themeEl.value);
        const defaultName = sanitizeExportFilename(`agentsplit-theme-${label}`, '.json');
        try {
          const result = await saveTextFile({ title: '导出终端主题', defaultName, content });
          if (result?.canceled) return;
          showToast({
            tone: 'success',
            title: '已导出终端主题',
            text: result?.downloaded ? `${result.path}（已下载）` : result?.path || defaultName,
            timeout: 3400,
          });
        } catch (err) {
          showToast({ tone: 'error', title: '导出主题失败', text: err?.message || '未知错误' });
        }
      });
      terminalResetBtn?.addEventListener('click', async () => {
        const next = await persist(
          {
            terminalFontFamily: '',
            terminalFontSize: 13,
            terminalLineHeight: 1.2,
            terminalCursorStyle: 'bar',
            terminalTheme: 'dark',
            terminalThemeFollowUi: false,
            terminalCustomTheme: null,
          },
          '已恢复默认终端外观',
        );
        if (!next) return;
        fontFamilyEl.value = '';
        fontSizeEl.value = '13';
        lineHeightEl.value = '1.2';
        cursorStyleEl.value = 'bar';
        themeEl.value = 'dark';
        if (terminalFollowUiEl) terminalFollowUiEl.checked = false;
        syncTerminalThemeControl();
        if (themeJsonEl) themeJsonEl.value = themeConfigToJson(terminalThemeConfig('dark'));
        if (themeHintEl) themeHintEl.textContent = '';
        syncFontPreview();
      });
      cursorStyleEl.addEventListener('change', () => persist({ terminalCursorStyle: cursorStyleEl.value }));
      cursorBlinkEl.addEventListener('change', () => persist({ terminalCursorBlink: cursorBlinkEl.checked }));
      screenReaderModeEl.addEventListener('change', () =>
        persist({ terminalScreenReaderMode: screenReaderModeEl.checked }, '屏幕阅读器模式已更新'),
      );
      terminalBellEl.addEventListener('change', () =>
        persist({ terminalBell: terminalBellEl.checked }, '终端响铃设置已更新'),
      );
      terminalBellNotifyEl.addEventListener('change', () =>
        persist({ terminalBellNotify: terminalBellNotifyEl.checked }, '终端响铃通知设置已更新'),
      );
      scrollbackEl.addEventListener('change', () => {
        const value = clampTerminalScrollback(scrollbackEl.value);
        scrollbackEl.value = String(value);
        persist({ terminalScrollback: value });
      });
      copyOnSelectEl.addEventListener('change', () => persist({ copyOnSelect: copyOnSelectEl.checked }));
      confirmPasteEl.addEventListener('change', () => persist({ confirmMultilinePaste: confirmPasteEl.checked }));
      magpieAutoEl.addEventListener('change', () => persist({ magpieAutoStart: magpieAutoEl.checked }));
      shellAutoIntegrationEl.addEventListener('change', () =>
        persist({ shellAutoIntegration: shellAutoIntegrationEl.checked }, 'Shell 集成设置已保存（新窗格生效）'),
      );
      autoRestartPanesEl.addEventListener('change', () =>
        persist({ autoRestartPanes: autoRestartPanesEl.checked }, '窗格异常自动重启设置已保存'),
      );
      restorePaneHistoryEl?.addEventListener('change', () =>
        persist(
          { restorePaneHistory: restorePaneHistoryEl.checked },
          restorePaneHistoryEl.checked ? '已开启重启后输出恢复' : '已关闭重启后输出恢复',
        ),
      );
      const saveShortcuts = async (shortcuts, message = '快捷键已保存') => {
        try {
          const saved = await saveSettings({ shortcuts });
          for (const input of shortcutInputs) {
            const value = state.settings.shortcuts?.[input.dataset.shortcut];
            if (value) input.value = value;
          }
          updateShortcutHints();
          shortcutHintEl.textContent = message;
          return saved;
        } catch (err) {
          shortcutHintEl.textContent = err?.message || '保存快捷键失败';
          return null;
        }
      };
      for (const input of shortcutInputs) {
        input.addEventListener('change', async () => {
          const action = input.dataset.shortcut;
          const current = { ...(state.settings.shortcuts || DEFAULT_SHORTCUTS) };
          const normalized = normalizeShortcut(input.value);
          if (!normalized) {
            shortcutHintEl.textContent = `格式无效，示例：${formatShortcutLabel(DEFAULT_SHORTCUTS.commandPalette, currentPlatformLabel())}`;
            input.value = current[action] || DEFAULT_SHORTCUTS[action];
            return;
          }
          const conflict = Object.entries(current).find(([id, value]) => id !== action && value === normalized);
          if (conflict) {
            const label = SHORTCUT_DEFS.find((def) => def.id === conflict[0])?.label || conflict[0];
            shortcutHintEl.textContent = `与「${label}」冲突，请更换快捷键`;
            input.value = current[action] || DEFAULT_SHORTCUTS[action];
            return;
          }
          current[action] = normalized;
          const saved = await saveShortcuts(current);
          if (!saved) return;
          const persisted = saved.shortcuts?.[action];
          if (persisted !== normalized) {
            const shown = formatShortcutLabel(persisted || DEFAULT_SHORTCUTS[action] || '', currentPlatformLabel());
            shortcutHintEl.textContent = `该快捷键组合不受支持，已保持为 ${shown}`;
            if (persisted) input.value = persisted;
          }
        });
      }
      shortcutsResetBtn.addEventListener('click', () => saveShortcuts({ ...DEFAULT_SHORTCUTS }, '已恢复默认快捷键'));

      const desktopUpdate = Boolean(window.agentsplitDesktop?.getUpdateStatus);
      const renderUpdateStatus = () => {
        if (!modal.isConnected) return;
        const info = state.update || {};
        const desktop = desktopUpdate;
        updateVersionEl.textContent = `v${info.currentVersion || state.version || '—'}`;
        const setHint = (text = '') => {
          updateHintEl.textContent = text;
        };
        updateCheckBtn.hidden = false;
        updateDownloadBtn.hidden = true;
        updateInstallBtn.hidden = true;
        updateCheckBtn.disabled = !desktop;
        updateBodyEl.className = 'window-hint';
        setHint('');
        if (!desktop || info.supported === false) {
          updateCheckBtn.hidden = true;
          updateBodyEl.textContent = info.message || '当前模式不支持自动更新（仅桌面安装版支持）';
          setHint('');
          return;
        }
        if (info.status === 'checking') {
          updateCheckBtn.disabled = true;
          updateBodyEl.textContent = info.message || '正在检查更新…';
        } else if (info.status === 'available') {
          updateCheckBtn.disabled = true;
          updateDownloadBtn.hidden = false;
          updateBodyEl.textContent = `${info.message || `发现新版本 v${info.version || ''}`}${info.releaseName ? ` · ${info.releaseName}` : ''}`;
          setHint(
            info.installSupported === false
              ? '当前为免安装版，仅可检查/下载更新；自动替换安装请使用 NSIS 安装版'
              : '下载完成后会提示重启安装',
          );
        } else if (info.status === 'downloading') {
          updateCheckBtn.disabled = true;
          updateDownloadBtn.hidden = true;
          const percent = Math.max(0, Math.min(100, Number(info.percent) || 0));
          updateBodyEl.innerHTML = `<div>${esc(info.message || `正在下载更新 ${percent}%`)}</div><div class="update-progress"><span style="width:${percent}%"></span></div>`;
          setHint(`${percent}%`);
          return;
        } else if (info.status === 'downloaded') {
          updateCheckBtn.disabled = true;
          if (info.installSupported === false) {
            updateInstallBtn.hidden = true;
            updateBodyEl.className = 'window-hint is-warning';
            updateBodyEl.textContent = info.message || `新版本 v${info.version || ''} 已下载；当前为免安装版（win-unpacked），无法自动替换安装，请使用 NSIS 安装版`;
            setHint('请下载 NSIS 安装版完成更新');
          } else {
            updateInstallBtn.hidden = false;
            updateBodyEl.textContent = info.message || `新版本 v${info.version || ''} 已下载，重启后安装`;
            setHint('安装会停止后台守护并重启应用');
          }
        } else if (info.status === 'installing') {
          updateCheckBtn.disabled = true;
          updateBodyEl.textContent = info.message || '正在重启并安装更新…';
        } else if (info.status === 'not-available') {
          updateCheckBtn.disabled = false;
          updateBodyEl.textContent = info.message || `当前已是最新版本 v${info.currentVersion || ''}`;
        } else if (info.status === 'error') {
          updateCheckBtn.disabled = false;
          updateBodyEl.className = 'window-hint is-error';
          updateBodyEl.textContent = `${info.message || '自动更新失败'}${info.error ? `：${info.error}` : ''}`;
        } else {
          updateCheckBtn.disabled = false;
          updateBodyEl.textContent = `当前版本 v${info.currentVersion || state.version || '—'} · 尚未检查更新`;
        }
      };
      updateStatusSync = renderUpdateStatus;
      updateCheckBtn.addEventListener('click', async () => {
        updateCheckBtn.disabled = true;
        updateHintEl.textContent = '正在检查…';
        try {
          const result = await window.agentsplitDesktop.checkForUpdates();
          applyUpdateStatus(result || {});
        } catch (err) {
          updateBodyEl.textContent = `检查更新失败：${err?.message || err}`;
          updateBodyEl.className = 'window-hint is-error';
          updateCheckBtn.disabled = false;
        }
      });
      updateDownloadBtn.addEventListener('click', async () => {
        updateDownloadBtn.disabled = true;
        try {
          const result = await window.agentsplitDesktop.downloadUpdate();
          applyUpdateStatus(result || {});
        } catch (err) {
          updateBodyEl.textContent = `下载更新失败：${err?.message || err}`;
          updateBodyEl.className = 'window-hint is-error';
        } finally {
          updateDownloadBtn.disabled = false;
        }
      });
      updateInstallBtn.addEventListener('click', () => {
        openConfirmModal({
          title: '重启并安装更新',
          message: '将停止后台会话守护并重启 AgentSplit 以安装更新；正在运行的窗格与 Magpie 网关会结束。确定继续？',
          confirmLabel: '重启并安装',
          onConfirm: async () => {
            try {
              const result = await window.agentsplitDesktop.installUpdate();
              applyUpdateStatus(result || {});
            } catch (err) {
              showToast({ tone: 'error', title: '启动更新安装失败', text: err?.message || '未知错误' });
            }
          },
        });
      });
      renderUpdateStatus();
      refreshUpdateStatus().then(() => {
        renderUpdateStatus();
        if (options.checkUpdate && desktopUpdate && modal.isConnected) {
          setTimeout(() => {
            if (modal.isConnected && !updateCheckBtn.disabled) updateCheckBtn.click();
          }, 150);
        }
      });

      let embitStatus = null;
      let magpieStatus = null;
      let embitBusy = false;
      let embitTestResult = null;
      let embitDoctorResult = null;
      const renderEmbitSettings = ({ preserveDraft = false, clearApiKey = false } = {}) => {
        if (!modal.isConnected) return;
        const draft = preserveDraft
          ? {
              model: embitBody.querySelector('#settings-embit-model')?.value,
              baseUrl: embitBody.querySelector('#settings-embit-base-url')?.value,
              providerType: embitBody.querySelector('#settings-embit-provider')?.value,
              apiKeyEnv: embitBody.querySelector('#settings-embit-key-env')?.value,
              apiKey: embitBody.querySelector('#settings-embit-api-key')?.value,
            }
          : null;
        if (draft && clearApiKey) draft.apiKey = '';
        const info = embitStatus;
        if (!info?.installed) {
          embitBody.innerHTML =
            '<div class="magpie-line is-error">未检测到 Embit 可执行文件（可用 EMBIT_AGENT_CMD 覆盖路径）。</div>';
          return;
        }
        const preset = normalizeEmbitDefaultClient(state.settings?.embitDefault);
        const presetConfigured = Boolean(preset.model && preset.baseUrl);
        const initialized = Boolean(info.initialized);
        const formSource = initialized
          ? info
          : {
              model: preset.model || '',
              baseUrl: preset.baseUrl || '',
              providerType: preset.providerType || 'openai',
              apiKeyEnv: preset.apiKeyEnv || 'EMBIT_API_KEY',
            };
        const formValues = draft
          ? {
              model: draft.model ?? '',
              baseUrl: draft.baseUrl ?? '',
              providerType: draft.providerType ?? 'openai',
              apiKeyEnv: draft.apiKeyEnv ?? 'EMBIT_API_KEY',
            }
          : {
              model: formSource.model || '',
              baseUrl: formSource.baseUrl || '',
              providerType: formSource.providerType || 'openai',
              apiKeyEnv: formSource.apiKeyEnv || 'EMBIT_API_KEY',
            };
        const models = Array.isArray(magpieStatus?.models?.ids) ? magpieStatus.models.ids.slice(0, 500) : [];
        const listId = `embit-models-${Math.random().toString(36).slice(2, 8)}`;
        const keyEnvName = initialized
          ? info.apiKeyEnv || 'EMBIT_API_KEY'
          : formSource.apiKeyEnv || 'EMBIT_API_KEY';
        const hasLocalCredential = embitHasLocalCredential(info);
        const localCredentialLabel = embitLocalCredentialLabel(info, keyEnvName);
        const keyStatusText = info.apiKeyPresent
          ? hasLocalCredential
            ? `${localCredentialLabel || `本地凭据 ${keyEnvName}`} 已保存（留空保持不变）`
            : `环境变量 ${keyEnvName} 已设置（留空保持不变）`
          : '可选：留空则使用环境变量，或稍后填写';
        const presetSummary = presetConfigured
          ? `${preset.model} · ${preset.baseUrl} · ${preset.providerType} · ${preset.apiKeyEnv}${preset.sourceProject ? ` · 凭据来源 ${projectNameOf(preset.sourceProject)}` : ''}`
          : '未设置默认模型配置；新工程首次启动 Embit 时将自动使用这里保存的默认配置。';
        const projectChip = info.projectInfo?.manifest
          ? `<span class="magpie-badge">${info.projectInfo.profile === 'esp-idf' ? 'ESP-IDF' : 'CMake'} · ${esc(info.projectInfo.name || 'project')}${info.projectInfo.target ? ` · ${esc(info.projectInfo.target)}` : ''}</span>`
          : '';
        const gatewayChip = info.gatewayConfigured ? '<span class="magpie-badge">网关已配置</span>' : '';
        const canSecureCredential = info.apiKeySource === 'local-file' && state.platform === 'win32';
        const testResultLine = embitTestResult
          ? embitTestResult.ok
            ? `<div class="magpie-line"><span class="magpie-badge">模型测试通过</span><span class="window-hint">可用模型 ${esc(embitTestResult.modelCount)} 个 · ${esc(embitTestResult.durationMs)} ms</span></div>`
            : `<div class="magpie-line is-error">模型测试失败：${esc(embitTestResult.error?.message || '未知错误')}</div>`
          : '';
        const doctorResultLine = embitDoctorResult
          ? (() => {
              const ports = Array.isArray(embitDoctorResult.hardware?.serialPorts)
                ? embitDoctorResult.hardware.serialPorts
                : [];
              const missing = Array.isArray(embitDoctorResult.toolchain?.missing)
                ? embitDoctorResult.toolchain.missing
                : [];
              const remediation = Array.isArray(embitDoctorResult.hardware?.remediation)
                ? embitDoctorResult.hardware.remediation.map((item) => item.message).filter(Boolean)
                : [];
              const summary = [
                `运行时 ${embitDoctorResult.engineVersion || (embitDoctorResult.checks?.engine ? '就绪' : '缺失')}`,
                `模型 ${embitDoctorResult.model?.modelReady ? '就绪' : '未配置'}`,
                `工具链 ${embitDoctorResult.toolchain?.available ? `就绪${embitDoctorResult.toolchain.version ? ` ${embitDoctorResult.toolchain.version}` : ''}` : `缺少 ${missing.join('/') || '依赖'}`}`,
                `串口 ${ports.length ? ports.join(', ') : '未发现'}`,
              ].join(' · ');
              const detail = remediation.slice(0, 2).join('；');
              return `<div class="magpie-line">
                <span class="magpie-badge">${embitDoctorResult.ok ? '本地诊断通过' : '本地诊断有提示'}</span>
                <span class="window-hint" title="${esc(detail)}">${esc(summary)}${detail ? ` · ${esc(detail)}` : ''}</span>
              </div>`;
            })()
          : '';
        const statusLine = initialized
          ? `<div class="magpie-line">
               <strong>${esc(info.version || 'Embit')}</strong>
               <span class="magpie-badge">${esc(info.model || '未配置模型')}</span>
               ${info.usesMagpie ? '<span class="magpie-badge">使用 Magpie 网关</span>' : ''}
               ${projectChip}
               ${gatewayChip}
             </div>
             <div class="magpie-path" title="${esc(info.configFile || '')}">${esc(info.configFile || '')}</div>`
          : `<div class="magpie-line">
               <strong>${esc(info.version || 'Embit')}</strong>
               <span class="magpie-badge">当前工程尚未初始化</span>
               ${projectChip}
               ${gatewayChip}
             </div>
             <div class="window-hint">保存配置时会通过 <code>embit-agent init</code> 初始化当前工程并写入模型配置，首次启动无需再手动配置。</div>`;
        embitBody.innerHTML = `
          ${statusLine}
          <div class="settings-grid">
            <div>
              <label class="form-label" for="settings-embit-model"><span>模型 ID</span></label>
              <input class="text-input" id="settings-embit-model" type="text" list="${esc(listId)}" value="${esc(formValues.model)}" placeholder="例如 deepseek/deepseek-chat 或 group/daily" spellcheck="false" autocomplete="off" />
              <datalist id="${esc(listId)}">${models.map((id) => `<option value="${esc(id)}"></option>`).join('')}</datalist>
            </div>
            <div>
              <label class="form-label" for="settings-embit-base-url"><span>Base URL</span><span class="hint"><button class="link-btn" type="button" id="settings-embit-fill-magpie">填入 Magpie 网关</button></span></label>
              <input class="text-input" id="settings-embit-base-url" type="text" value="${esc(formValues.baseUrl)}" placeholder="http://127.0.0.1:3425/v1" spellcheck="false" autocomplete="off" />
            </div>
            <div>
              <label class="form-label" for="settings-embit-provider"><span>Provider 类型</span></label>
              <select class="text-input" id="settings-embit-provider">
                ${['openai', 'openai_responses', 'anthropic', 'kimi']
                  .map(
                    (type) =>
                      `<option value="${type}" ${formValues.providerType === type ? 'selected' : ''}>${type}</option>`,
                  )
                  .join('')}
              </select>
            </div>
            <div>
              <label class="form-label" for="settings-embit-key-env"><span>API Key 环境变量名</span></label>
              <input class="text-input" id="settings-embit-key-env" type="text" value="${esc(formValues.apiKeyEnv)}" spellcheck="false" autocomplete="off" />
            </div>
            <div>
              <label class="form-label" for="settings-embit-api-key"><span>API Key（保存到本地凭据）</span><span class="hint">${esc(keyStatusText)}</span></label>
              <input class="text-input" id="settings-embit-api-key" type="password" value="${esc(draft?.apiKey || '')}" placeholder="输入 API Key（不回显，不写入 config.toml）" autocomplete="new-password" spellcheck="false" />
            </div>
          </div>
          ${testResultLine}
          ${doctorResultLine}
          <div class="config-actions">
            <button class="btn btn-primary btn-mini" type="button" id="settings-embit-save">${initialized ? '保存 Embit 配置' : '初始化并保存配置'}</button>
            <button class="btn btn-mini" type="button" id="settings-embit-save-key">仅保存 API Key</button>
            <button class="btn btn-mini" type="button" id="settings-embit-test">测试模型连接</button>
            <button class="btn btn-mini" type="button" id="settings-embit-doctor">运行本地诊断</button>
            ${canSecureCredential ? '<button class="btn btn-mini" type="button" id="settings-embit-secure">加密为 Windows DPAPI</button>' : ''}
            ${hasLocalCredential ? '<button class="btn btn-danger btn-mini" type="button" id="settings-embit-clear-key">清除本地凭据</button>' : ''}
            <span class="window-hint">${info.apiKeyPresent ? esc(hasLocalCredential ? `${localCredentialLabel || `本地凭据 ${keyEnvName}`} 已保存` : `${keyEnvName} 已在环境中设置`) : '配置指向 Magpie 时，启动 Embit 会自动补 Magpie 本机 key'}</span>
          </div>
          <div class="embit-default-block">
            <div class="embit-default-head"><strong>默认模型配置</strong><span class="magpie-badge">${presetConfigured ? '已启用' : '未设置'}</span></div>
            <div class="window-hint">${esc(presetSummary)}</div>
            <div class="config-actions">
              <button class="btn btn-mini" type="button" id="settings-embit-save-default">将当前配置设为默认</button>
              <button class="btn btn-mini" type="button" id="settings-embit-apply-default" ${presetConfigured ? '' : 'disabled'}>应用默认到当前工程</button>
              <button class="btn btn-mini" type="button" id="settings-embit-clear-default" ${presetConfigured ? '' : 'disabled'}>清除默认</button>
            </div>
          </div>
          <div class="form-error" id="settings-embit-error" hidden></div>`;
        const modelInput = embitBody.querySelector('#settings-embit-model');
        const baseUrlInput = embitBody.querySelector('#settings-embit-base-url');
        const providerSelect = embitBody.querySelector('#settings-embit-provider');
        const keyEnvInput = embitBody.querySelector('#settings-embit-key-env');
        const apiKeyInput = embitBody.querySelector('#settings-embit-api-key');
        const saveBtn = embitBody.querySelector('#settings-embit-save');
        const saveKeyBtn = embitBody.querySelector('#settings-embit-save-key');
        const testBtn = embitBody.querySelector('#settings-embit-test');
        const doctorBtn = embitBody.querySelector('#settings-embit-doctor');
        const secureBtn = embitBody.querySelector('#settings-embit-secure');
        const clearKeyBtn = embitBody.querySelector('#settings-embit-clear-key');
        const saveDefaultBtn = embitBody.querySelector('#settings-embit-save-default');
        const applyDefaultBtn = embitBody.querySelector('#settings-embit-apply-default');
        const clearDefaultBtn = embitBody.querySelector('#settings-embit-clear-default');
        const errorEl = embitBody.querySelector('#settings-embit-error');
        const actionButtons = [saveBtn, saveKeyBtn, testBtn, doctorBtn, secureBtn, clearKeyBtn, saveDefaultBtn, applyDefaultBtn, clearDefaultBtn].filter(Boolean);
        const setErr = (message = '') => {
          errorEl.textContent = message;
          errorEl.hidden = !message;
        };
        const setBusy = (value) => {
          embitBusy = Boolean(value);
          for (const button of actionButtons) {
            if (button === clearKeyBtn) continue;
            if (button === applyDefaultBtn || button === clearDefaultBtn) {
              button.disabled = embitBusy || !presetConfigured;
            } else {
              button.disabled = embitBusy;
            }
          }
          if (clearKeyBtn) clearKeyBtn.disabled = embitBusy;
        };
        const formPayload = () => ({
          path: projectPath,
          model: modelInput.value.trim(),
          baseUrl: baseUrlInput.value.trim(),
          providerType: providerSelect.value,
          apiKeyEnv: keyEnvInput.value.trim() || 'EMBIT_API_KEY',
        });
        const validateForm = () => {
          if (!modelInput.value.trim()) {
            setErr('请填写模型 ID');
            modelInput.focus();
            return false;
          }
          if (!baseUrlInput.value.trim()) {
            setErr('请填写 Base URL');
            baseUrlInput.focus();
            return false;
          }
          if (!/^[A-Z_][A-Z0-9_]{1,60}$/.test(keyEnvInput.value.trim() || 'EMBIT_API_KEY')) {
            setErr('API Key 环境变量名不合法');
            keyEnvInput.focus();
            return false;
          }
          return true;
        };
        const configureCurrent = async ({
          apiKey = '',
          credentialSourceProject = '',
          successTitle = '',
          notice = true,
        } = {}) => {
          if (embitBusy) return null;
          setErr('');
          if (!validateForm()) return null;
          const payload = { ...formPayload(), apiKey };
          if (credentialSourceProject) payload.credentialSourceProject = credentialSourceProject;
          setBusy(true);
          try {
            const result = await apiFetch('/api/embit/configure', { method: 'POST', body: payload });
            if (result?.info) embitStatus = result.info;
            embitTestResult = null;
            embitDoctorResult = null;
            if (notice) {
              const title = successTitle || (result?.initializedNow ? 'Embit 工程已初始化并保存配置' : 'Embit 配置已保存');
              showToast({ tone: 'success', title, text: result?.configFile || '', timeout: 3200 });
            }
            renderEmbitSettings();
            await offerEmbitPaneRestart(projectPath);
            return result;
          } catch (err) {
            setErr(err?.message || '保存 Embit 配置失败');
            return null;
          } finally {
            setBusy(false);
          }
        };
        embitBody.querySelector('#settings-embit-fill-magpie').addEventListener('click', () => {
          baseUrlInput.value = `${magpieStatus?.url || 'http://127.0.0.1:3425'}/v1`;
          providerSelect.value = 'openai';
          modelInput.focus();
        });
        saveBtn.addEventListener('click', () => {
          configureCurrent({ apiKey: apiKeyInput.value.trim() });
        });
        testBtn.addEventListener('click', async () => {
          if (embitBusy) return;
          setErr('');
          setBusy(true);
          try {
            const result = await apiFetch('/api/embit/test', { method: 'POST', body: { path: projectPath } });
            embitTestResult = result;
            renderEmbitSettings({ preserveDraft: true });
          } catch (err) {
            setErr(err?.message || '测试模型连接失败');
          } finally {
            setBusy(false);
          }
        });
        doctorBtn.addEventListener('click', async () => {
          if (embitBusy) return;
          setErr('');
          setBusy(true);
          try {
            const result = await apiFetch('/api/embit/doctor', { method: 'POST', body: { path: projectPath } });
            embitDoctorResult = result;
            renderEmbitSettings({ preserveDraft: true });
          } catch (err) {
            setErr(err?.message || '读取 Embit 诊断失败');
          } finally {
            setBusy(false);
          }
        });
        if (secureBtn) {
          secureBtn.addEventListener('click', async () => {
            if (embitBusy) return;
            setErr('');
            setBusy(true);
            try {
              const result = await apiFetch('/api/embit/credential', {
                method: 'POST',
                body: { action: 'secure', path: projectPath, apiKeyEnv: keyEnvInput.value.trim() || 'EMBIT_API_KEY' },
              });
              if (result?.info) embitStatus = result.info;
              embitTestResult = null;
              embitDoctorResult = null;
              showToast({
                tone: result?.migrated ? 'success' : 'info',
                title: result?.migrated ? '本地凭据已加密为 Windows DPAPI' : '本地凭据已是 DPAPI 或无需迁移',
                timeout: 3000,
              });
              renderEmbitSettings({ preserveDraft: true });
            } catch (err) {
              setErr(err?.message || '加密凭据失败');
            } finally {
              setBusy(false);
            }
          });
        }
        saveKeyBtn.addEventListener('click', async () => {
          if (embitBusy) return;
          setErr('');
          const key = apiKeyInput.value.trim();
          if (!key) {
            setErr('请输入 API Key');
            apiKeyInput.focus();
            return;
          }
          const keyEnv = keyEnvInput.value.trim() || 'EMBIT_API_KEY';
          if (!/^[A-Z_][A-Z0-9_]{1,60}$/.test(keyEnv)) {
            setErr('API Key 环境变量名不合法');
            keyEnvInput.focus();
            return;
          }
          setBusy(true);
          try {
            const result = await apiFetch('/api/embit/credential', {
              method: 'POST',
              body: { action: 'save', path: projectPath, apiKeyEnv: keyEnv, apiKey: key },
            });
            if (result?.info) embitStatus = result.info;
            embitTestResult = null;
            embitDoctorResult = null;
            showToast({ tone: 'success', title: 'Embit API Key 已保存到本地凭据', text: keyEnv, timeout: 2800 });
            renderEmbitSettings({ preserveDraft: true, clearApiKey: true });
            await offerEmbitPaneRestart(projectPath);
          } catch (err) {
            setErr(err?.message || '保存 API Key 失败');
          } finally {
            setBusy(false);
          }
        });
        if (clearKeyBtn) {
          let clearArmed = false;
          clearKeyBtn.addEventListener('click', async () => {
            if (embitBusy) return;
            if (!clearArmed) {
              clearArmed = true;
              clearKeyBtn.textContent = '确认清除本地凭据';
              clearKeyBtn.classList.add('is-armed');
              return;
            }
            clearArmed = false;
            setErr('');
            setBusy(true);
            try {
              const result = await apiFetch('/api/embit/credential', {
                method: 'POST',
                body: {
                  action: 'clear',
                  path: projectPath,
                  apiKeyEnv: keyEnvInput.value.trim() || 'EMBIT_API_KEY',
                },
              });
              if (result?.info) embitStatus = result.info;
              embitTestResult = null;
              embitDoctorResult = null;
              showToast({ tone: 'success', title: '已清除本地 Embit 凭据', timeout: 2600 });
              renderEmbitSettings({ preserveDraft: true });
              await offerEmbitPaneRestart(projectPath);
            } catch (err) {
              setErr(err?.message || '清除本地凭据失败');
              clearKeyBtn.textContent = '清除本地凭据';
              clearKeyBtn.classList.remove('is-armed');
            } finally {
              setBusy(false);
            }
          });
        }
        saveDefaultBtn.addEventListener('click', async () => {
          if (embitBusy) return;
          const presetValues = formPayload();
          const result = await configureCurrent({
            apiKey: apiKeyInput.value.trim(),
            notice: false,
          });
          if (!result) return;
          try {
            await saveSettings({
              embitDefault: {
                model: presetValues.model,
                baseUrl: presetValues.baseUrl,
                providerType: presetValues.providerType,
                apiKeyEnv: presetValues.apiKeyEnv,
                sourceProject: projectPath,
              },
            });
            showToast({
              tone: 'success',
              title: '已保存并设为默认 Embit 模型配置',
              text: '新工程首次启动 Embit 时将自动套用',
              timeout: 3200,
            });
            renderEmbitSettings();
          } catch (err) {
            showToast({ tone: 'error', title: '保存默认配置失败', text: err?.message || '未知错误' });
          }
        });
        applyDefaultBtn.addEventListener('click', () => {
          if (!presetConfigured || embitBusy) return;
          modelInput.value = preset.model;
          baseUrlInput.value = preset.baseUrl;
          providerSelect.value = preset.providerType;
          keyEnvInput.value = preset.apiKeyEnv;
          configureCurrent({
            credentialSourceProject: preset.sourceProject,
            successTitle: '已应用默认 Embit 配置',
          });
        });
        clearDefaultBtn.addEventListener('click', async () => {
          if (!presetConfigured || embitBusy) return;
          setErr('');
          setBusy(true);
          try {
            await saveSettings({
              embitDefault: {
                model: '',
                baseUrl: '',
                providerType: 'openai',
                apiKeyEnv: 'EMBIT_API_KEY',
                sourceProject: '',
              },
            });
            showToast({ tone: 'success', title: '已清除默认 Embit 模型配置', timeout: 2400 });
            renderEmbitSettings({ preserveDraft: true });
          } catch (err) {
            setErr(err?.message || '清除默认配置失败');
          } finally {
            setBusy(false);
          }
        });
      };
      const renderSettingsAgents = () => {
        if (!modal.isConnected || !agentsBodyEl) return;
        const data = state.agentStatus;
        if (!data) {
          agentsBodyEl.innerHTML = `<div class="window-hint">${state.agentStatusLoading ? '正在读取本机 Agent 版本…' : '尚未读取本机 Agent 版本。'}</div>`;
          if (agentsHintEl) agentsHintEl.textContent = state.agentStatusLoading ? '正在刷新…' : '';
          if (agentsRefreshBtn) agentsRefreshBtn.disabled = state.agentStatusLoading;
          if (agentsCheckBtn) agentsCheckBtn.disabled = state.agentStatusLoading;
          return;
        }
        const agents = Array.isArray(data.agents) ? data.agents : [];
        const updates = agentUpdatesAvailableCount();
        const updateCheck = data.updateCheck || {};
        const statusText = updateCheck.enabled === false ? '更新检查已关闭' : '更新检查已开启';
        const checkedText = updateCheck.checkedAt ? ` · 上次检查 ${formatLocalTimestamp(updateCheck.checkedAt)}` : '';
        const rows = agents
          .map((agent) => {
            const title = [
              agent.path || '',
              `版本：${agent.version ? formatAgentVersion(agent.version) : '未知'}`,
              `来源：${agentSourceLabel(agent.source)}`,
              `更新：${formatAgentUpdateDetail(agent)}`,
            ]
              .filter(Boolean)
              .join('\n');
            return `<div class="agent-settings-row" title="${esc(title)}">
              <span class="tool-glyph" style="--agent-color:${esc(agent.color || '#94a3b8')}">${esc(agent.glyph || '•')}</span>
              <span class="agent-settings-name">${esc(agent.name || agent.id)}</span>
              <span class="agent-settings-version">${esc(agent.version ? formatAgentVersion(agent.version) : '未知')}</span>
              <span class="agent-settings-source">${esc(agentSourceLabel(agent.source))}</span>
              ${agentVersionUpdateTag(agent)}
            </div>`;
          })
          .join('');
        agentsBodyEl.innerHTML = `<div class="window-hint">${agents.length} 个已安装 · ${updates} 个可更新 · ${statusText}${checkedText}</div>
          <div class="agent-settings-list">${rows || '<div class="project-empty">未发现已安装的 Agent。</div>'}</div>`;
        if (agentsRefreshBtn) agentsRefreshBtn.disabled = state.agentStatusLoading;
        if (agentsCheckBtn) agentsCheckBtn.disabled = state.agentStatusLoading || updateCheck.enabled === false;
        if (agentsHintEl) {
          agentsHintEl.textContent = state.agentStatusLoading ? '正在刷新…' : state.agentStatusError || '';
        }
      };
      const loadAgentsSettings = () => {
        modalAgentStatusSync = renderSettingsAgents;
        renderSettingsAgents();
        refreshAgentStatus({ silent: true }).then((first) => {
          if (!modal.isConnected) return;
          if (first && first.updateCheck?.enabled !== false) {
            refreshAgentStatus({ checkUpdates: true, silent: true });
          }
        });
      };
      agentsRefreshBtn?.addEventListener('click', () => refreshAgentStatus({ refresh: true, silent: false }));
      agentsCheckBtn?.addEventListener('click', () => refreshAgentStatus({ refresh: true, checkUpdates: true, silent: false }));
      agentsManageBtn?.addEventListener('click', () => openAgentVersionsModal());

      const loadEmbitSettings = async () => {
        try {
          const [embitRes, magpieRes] = await Promise.allSettled([
            apiFetch(`/api/embit/status?path=${encodeURIComponent(projectPath)}`),
            apiFetch('/api/magpie/status'),
          ]);
          if (!modal.isConnected) return;
          embitStatus = embitRes.status === 'fulfilled' ? embitRes.value : null;
          magpieStatus = magpieRes.status === 'fulfilled' ? magpieRes.value : null;
          renderEmbitSettings();
        } catch (err) {
          if (modal.isConnected) {
            embitBody.innerHTML = `<div class="magpie-line is-error">${esc(err?.message || '读取 Embit 配置失败')}</div>`;
          }
        }
      };

      const renderCcs = (info) => {
        if (!modal.isConnected) return;
        const parts = [];
        if (!info?.needsMigration) {
          parts.push(
            '<div class="magpie-line"><span class="magpie-dot is-on"></span><strong>未检测到 CC Switch 数据或代理</strong></div>',
          );
        } else {
          const warning = info.proxyListening || info.affectedAgents?.length;
          parts.push(
            `<div class="magpie-line"><span class="magpie-dot ${warning ? 'is-starting' : ''}"></span><strong>${warning ? '需要迁移 / 清理' : '检测到 CCS 数据'}</strong><span class="magpie-badge">${info.found ? '已有数据' : '仅代理'}</span></div>`,
          );
          parts.push(`<div class="magpie-path" title="${esc(info.ccsHome || '')}">${esc(info.ccsHome || '')}</div>`);
          parts.push(
            `<div class="window-hint">数据目录：${info.hasDatabase ? '数据库 ✓' : '无数据库'} · ${info.hasSettings ? 'settings.json ✓' : '无 settings.json'} · 代理 127.0.0.1:15721：${info.proxyListening ? '监听中' : '未监听'}</div>`,
          );
          if (info.affectedAgents?.length) {
            parts.push(`<div class="magpie-line is-error">配置仍指向 CCS 代理：${esc(info.affectedAgents.join('、'))}</div>`);
          }
          if (info.projectEmbit) {
            parts.push(
              `<div class="window-hint">当前工程 Embit 配置：${esc(info.projectEmbit.baseUrl || '未设置 Base URL')}${info.projectEmbit.usesProxy ? '（指向 CCS 代理）' : ''}</div>`,
            );
          }
          parts.push(`<ul class="settings-steps">${(info.steps || []).map((step) => `<li>${esc(step)}</li>`).join('')}</ul>`);
        }
        parts.push(`<div class="config-actions">
          <button class="btn btn-primary btn-mini" type="button" id="settings-ccs-import" ${info?.hasDatabase ? '' : 'disabled'}>一键导入 Provider 到 Magpie…</button>
          <button class="btn btn-mini" type="button" id="settings-ccs-backup">备份 CCS 数据</button>
          <button class="btn btn-mini" type="button" id="settings-ccs-open-magpie">打开 Magpie 管理界面</button>
        </div>`);
        ccsBody.innerHTML = parts.join('');
        ccsBody.querySelector('#settings-ccs-import').addEventListener('click', () => openCcsImportModal());
        ccsBody.querySelector('#settings-ccs-backup').addEventListener('click', async (event) => {
          const btn = event.currentTarget;
          btn.disabled = true;
          try {
            const result = await apiFetch('/api/ccs/backup', { method: 'POST', body: {} });
            showToast({ tone: 'success', title: 'CCS 数据已备份', text: result.target || '', timeout: 4200 });
          } catch (err) {
            showToast({ tone: 'error', title: '备份 CCS 失败', text: err?.message || '未知错误' });
          } finally {
            btn.disabled = false;
          }
        });
        ccsBody.querySelector('#settings-ccs-open-magpie').addEventListener('click', async () => {
          try {
            const info = await apiFetch('/api/magpie/status');
            if (!info?.webUrl) {
              showToast({
                tone: 'info',
                title: 'Magpie 网关未运行',
                text: '请先在窗口面板启动内置 Magpie 网关。',
                timeout: 3200,
              });
              return;
            }
            if (window.agentsplitDesktop?.openMagpiePanel) {
              const result = await window.agentsplitDesktop.openMagpiePanel(info.webUrl);
              if (result && result.ok === false) {
                showToast({ tone: 'error', title: '无法打开 Magpie 管理界面', text: result.error || '' });
              }
            } else {
              openExternal(info.webUrl);
            }
          } catch (err) {
            showToast({ tone: 'error', title: '打开 Magpie 管理界面失败', text: err?.message || '未知错误' });
          }
        });
      };
      const loadCcs = async () => {
        ccsBody.innerHTML = '<div class="window-hint">正在检测 CC Switch…</div>';
        try {
          const info = await apiFetch(`/api/ccs/status?path=${encodeURIComponent(projectPath)}`);
          renderCcs(info);
        } catch (err) {
          if (modal.isConnected) {
            ccsBody.innerHTML = `<div class="magpie-line is-error">${esc(err?.message || '检测 CC Switch 失败')}</div>`;
          }
        }
      };
      ccsRefreshBtn.addEventListener('click', loadCcs);

      if (window.agentsplitDesktop?.stopDaemon) {
        stopDaemonBtn.hidden = false;
        stopDaemonBtn.addEventListener('click', () => {
          openConfirmModal({
            title: '停止后台守护',
            message: '将停止后台会话守护进程并退出应用；所有窗格进程（包括正在运行的 Agent）与内置 Magpie 网关都会结束。确定继续？',
            confirmLabel: '停止并退出',
            onConfirm: async () => {
              try {
                const result = await window.agentsplitDesktop.stopDaemon();
                if (result && result.ok === false) {
                  showToast({ tone: 'info', title: '后台守护', text: result.error || '未在运行' });
                }
              } catch (err) {
                showToast({ tone: 'error', title: '停止后台守护失败', text: err?.message || '未知错误' });
              }
            },
          });
        });
      } else {
        daemonHint.textContent = '浏览器模式无后台守护进程。';
      }

      loadEmbitSettings();
      loadCcs();
      loadAgentsSettings();
    },
  });
}

const CCS_PROTOCOL_LABELS = {
  chat: 'OpenAI Chat',
  anthropic: 'Anthropic',
  responses: 'Responses',
  gemini: 'Gemini',
};

function openCcsImportModal() {
  const html = `
    ${modalHeader('从 CC Switch 导入 Provider', '读取本机 CC Switch 数据库，将可用的 API Provider 写入内置 Magpie；不修改 CC Switch 数据')}
    <div class="modal-body">
      <div class="gh-project-toolbar">
        <div class="gh-project-path" id="ccs-import-summary">正在读取 CCS Provider…</div>
        <div class="gh-diff-actions">
          <button class="btn btn-mini" type="button" id="ccs-import-select-all">全选可导入</button>
          <button class="btn btn-mini" type="button" id="ccs-import-select-none">全不选</button>
          <button class="btn btn-mini" type="button" id="ccs-import-refresh">刷新</button>
        </div>
      </div>
      <div class="window-hint">默认勾选所有可导入项；API Key 只在本机由服务端读取并传给 Magpie，不会显示在界面或结果中。OAuth / 订阅类 Provider 请在 Magpie 管理界面登录。</div>
      <div class="form-error" id="ccs-import-error" hidden></div>
      <div id="ccs-import-list" class="ccs-import-list"><div class="project-empty">正在读取 CCS Provider…</div></div>
      <div id="ccs-import-result" class="ccs-import-result" hidden></div>
    </div>
    <div class="modal-foot">
      <button class="btn btn-ghost" type="button" id="ccs-import-backup">备份 CCS 数据</button>
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" id="ccs-import-submit" disabled>导入所选到 Magpie</button>
      <button class="btn btn-ghost" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    onMount(modal) {
      const summaryEl = modal.querySelector('#ccs-import-summary');
      const listEl = modal.querySelector('#ccs-import-list');
      const resultEl = modal.querySelector('#ccs-import-result');
      const errorEl = modal.querySelector('#ccs-import-error');
      const submitBtn = modal.querySelector('#ccs-import-submit');
      const refreshBtn = modal.querySelector('#ccs-import-refresh');
      const selectAllBtn = modal.querySelector('#ccs-import-select-all');
      const selectNoneBtn = modal.querySelector('#ccs-import-select-none');
      const backupBtn = modal.querySelector('#ccs-import-backup');
      let seq = 0;
      let lastResult = null;
      let rollbackArmed = false;
      const setError = (message = '') => {
        errorEl.textContent = message;
        errorEl.hidden = !message;
      };
      const checkedIds = () =>
        Array.from(listEl.querySelectorAll('.ccs-provider-check:checked'))
          .map((input) => input.dataset.ccsId)
          .filter(Boolean);
      const updateSubmit = () => {
        const count = checkedIds().length;
        submitBtn.disabled = count === 0;
        submitBtn.textContent = count > 0 ? `导入所选到 Magpie（${count}）` : '导入所选到 Magpie';
      };
      const render = (info) => {
        if (!modal.isConnected) return;
        if (!info?.found) {
          summaryEl.textContent = '未找到 CC Switch 数据库';
          listEl.innerHTML = `<div class="gh-notice">未检测到 ${esc(info?.ccsHome || '~/.cc-switch')}/cc-switch.db</div>`;
          updateSubmit();
          return;
        }
        if (info.error) {
          summaryEl.textContent = '读取 CCS 数据库出错';
          listEl.innerHTML = `<div class="gh-notice is-error">${esc(info.error)}</div>`;
          updateSubmit();
          return;
        }
        const providers = Array.isArray(info.providers) ? info.providers : [];
        const importable = Number(info.importableCount) || 0;
        const duplicates = Number(info.duplicateCount) || 0;
        summaryEl.textContent = `${info.totalCount || providers.length} 个 Provider · ${importable} 个可导入${duplicates ? ` · ${duplicates} 个重复已默认跳过` : ''}`;
        if (!providers.length) {
          listEl.innerHTML = '<div class="project-empty">CC Switch 数据库中没有 Provider</div>';
          updateSubmit();
          return;
        }
        listEl.innerHTML = providers
          .map(
            (item) => `
          <label class="ccs-provider-row ${item.importable ? '' : 'is-disabled'}" title="${esc(item.importable ? item.baseUrl : item.reason || '')}">
            <input type="checkbox" class="ccs-provider-check" data-ccs-id="${esc(item.id)}" ${item.importable && !item.duplicate ? 'checked' : ''} ${item.importable ? '' : 'disabled'} />
            <span class="ccs-provider-main">
              <span class="ccs-provider-name">${esc(item.name)}<span class="gh-label">${esc(item.appLabel)}</span>${item.importable ? `<span class="magpie-badge">${esc(CCS_PROTOCOL_LABELS[item.protocol] || item.protocol)}</span>` : ''}${item.duplicate ? `<span class="magpie-badge">重复${item.duplicateOf ? ` #${esc(item.duplicateOf)}` : ''}</span>` : ''}</span>
              <span class="ccs-provider-sub">${
                item.importable
                  ? `${esc(item.host || item.baseUrl)}${item.modelCount ? ` · ${item.modelCount} 个模型` : ''}${item.sampleModels?.length ? ` · ${esc(item.sampleModels.slice(0, 3).join(', '))}` : ''}${item.duplicate ? ' · 与已选 Provider 协议 / URL / Key 相同' : ''}`
                  : esc(item.reason || '无法导入')
              }</span>
            </span>
          </label>`,
          )
          .join('');
        updateSubmit();
      };
      const load = async () => {
        const current = ++seq;
        refreshBtn.disabled = true;
        setError('');
        listEl.innerHTML = '<div class="project-empty">正在读取 CCS Provider…</div>';
        resultEl.hidden = true;
        resultEl.innerHTML = '';
        try {
          const info = await apiFetch('/api/ccs/providers');
          if (current !== seq || !modal.isConnected) return;
          render(info);
        } catch (err) {
          if (current !== seq || !modal.isConnected) return;
          summaryEl.textContent = '读取 CCS Provider 失败';
          listEl.innerHTML = `<div class="gh-notice is-error">${esc(err?.message || '未知错误')}</div>`;
          updateSubmit();
        } finally {
          if (current === seq && modal.isConnected) refreshBtn.disabled = false;
        }
      };
      const renderResult = (result) => {
        lastResult = result || {};
        rollbackArmed = false;
        const imported = Array.isArray(result?.imported) ? result.imported : [];
        const skipped = Array.isArray(result?.skipped) ? result.skipped : [];
        const failed = Array.isArray(result?.failed) ? result.failed : [];
        const lines = [
          `<div class="magpie-line"><span class="magpie-dot ${failed.length ? 'is-starting' : 'is-on'}"></span><strong>导入完成</strong><span class="magpie-badge">成功 ${imported.length}</span><span class="magpie-badge">跳过 ${skipped.length}</span>${failed.length ? `<span class="magpie-badge">失败 ${failed.length}</span>` : ''}</div>`,
        ];
        if (imported.length) {
          lines.push(
            `<div class="window-hint">已导入：${imported.map((item) => esc(item.name)).slice(0, 12).join('、')}${imported.length > 12 ? ` 等 ${imported.length} 个` : ''}</div>`,
          );
        }
        if (skipped.length) {
          lines.push(
            `<div class="window-hint">已跳过：${skipped.map((item) => `${esc(item.name)}（${esc(item.reason || '')}）`).slice(0, 8).join('；')}${skipped.length > 8 ? ` 等 ${skipped.length} 个` : ''}</div>`,
          );
        }
        for (const item of failed.slice(0, 8)) {
          lines.push(`<div class="magpie-line is-error">${esc(item.name)}：${esc(item.error || '导入失败')}</div>`);
        }
        if (result?.batchId && imported.length) {
          lines.push(
            '<div class="config-actions"><button class="btn btn-danger btn-mini" type="button" id="ccs-import-rollback">移除本次导入</button><span class="window-hint">仅移除本次导入创建的 Magpie Provider</span></div>',
          );
        }
        resultEl.innerHTML = lines.join('');
        resultEl.hidden = false;
        showToast({
          tone: failed.length ? 'warning' : 'success',
          title: failed.length ? '部分 Provider 导入失败' : 'CCS Provider 已导入',
          text: `成功 ${imported.length} · 跳过 ${skipped.length}${failed.length ? ` · 失败 ${failed.length}` : ''}`,
          timeout: 4200,
        });
      };
      resultEl.addEventListener('click', async (event) => {
        const button = event.target.closest('#ccs-import-rollback');
        if (!button || !lastResult?.batchId) return;
        if (!rollbackArmed) {
          rollbackArmed = true;
          button.textContent = '确认移除本次导入';
          button.classList.add('is-armed');
          return;
        }
        button.disabled = true;
        button.textContent = '正在移除…';
        try {
          const rolled = await apiFetch('/api/ccs/rollback', {
            method: 'POST',
            body: { batchId: lastResult.batchId },
          });
          if (!modal.isConnected) return;
          const removed = rolled?.counts?.removed || 0;
          const failed = rolled?.failed || [];
          resultEl.innerHTML = `
            <div class="magpie-line"><span class="magpie-dot ${failed.length ? 'is-starting' : 'is-on'}"></span><strong>${failed.length ? '部分移除失败' : '已移除本次导入'}</strong><span class="magpie-badge">移除 ${removed}</span>${rolled?.counts?.skipped ? `<span class="magpie-badge">跳过 ${rolled.counts.skipped}</span>` : ''}${failed.length ? `<span class="magpie-badge">失败 ${failed.length}</span>` : ''}</div>
            ${failed.map((item) => `<div class="magpie-line is-error">${esc(item.name || item.providerId)}：${esc(item.error || '移除失败')}</div>`).join('')}`;
          showToast({
            tone: failed.length ? 'warning' : 'success',
            title: failed.length ? '部分 Provider 移除失败' : '已移除本次导入的 Provider',
            text: `移除 ${removed} 个${rolled?.counts?.skipped ? ` · 跳过 ${rolled.counts.skipped}` : ''}`,
            timeout: 3600,
          });
        } catch (err) {
          button.disabled = false;
          button.textContent = '确认移除本次导入';
          setError(err?.message || '移除本次导入失败');
        }
      });
      listEl.addEventListener('change', updateSubmit);
      selectAllBtn.addEventListener('click', () => {
        listEl.querySelectorAll('.ccs-provider-check:not(:disabled)').forEach((input) => {
          input.checked = true;
        });
        updateSubmit();
      });
      selectNoneBtn.addEventListener('click', () => {
        listEl.querySelectorAll('.ccs-provider-check').forEach((input) => {
          input.checked = false;
        });
        updateSubmit();
      });
      refreshBtn.addEventListener('click', () => load());
      backupBtn.addEventListener('click', async () => {
        backupBtn.disabled = true;
        try {
          const result = await apiFetch('/api/ccs/backup', { method: 'POST', body: {} });
          showToast({ tone: 'success', title: 'CCS 数据已备份', text: result.target || '', timeout: 4200 });
        } catch (err) {
          showToast({ tone: 'error', title: '备份 CCS 失败', text: err?.message || '未知错误' });
        } finally {
          backupBtn.disabled = false;
        }
      });
      submitBtn.addEventListener('click', async () => {
        const ids = checkedIds();
        if (!ids.length) {
          setError('请至少选择一个可导入的 Provider');
          return;
        }
        setError('');
        submitBtn.disabled = true;
        submitBtn.textContent = `正在导入 ${ids.length} 个…`;
        resultEl.hidden = true;
        try {
          const result = await apiFetch('/api/ccs/import', { method: 'POST', body: { ids } });
          if (!modal.isConnected) return;
          renderResult(result || {});
        } catch (err) {
          if (!modal.isConnected) return;
          setError(err?.message || '导入 CCS Provider 失败');
        } finally {
          if (modal.isConnected) updateSubmit();
        }
      });
      load();
    },
  });
}

function openMagpieManageModal() {
  const html = `
    ${modalHeader('Magpie 管理', '管理 API Provider、Profile 与工程绑定；API Key 只在本机写入 Magpie，不回显')}
    <div class="modal-body">
      <section class="settings-section">
        <div class="settings-title-row">
          <h3 class="settings-title">API Provider</h3>
          <div class="config-actions">
            <button class="btn btn-primary btn-mini" type="button" id="mp-add-btn">新增 Provider</button>
            <button class="btn btn-mini" type="button" id="mp-test-all-btn">全部测试</button>
            <button class="btn btn-mini" type="button" id="mp-refresh-btn">刷新</button>
          </div>
        </div>
        <div class="window-hint">仅管理 API Provider；Kiro / Cursor 等插件订阅见插件区或 Magpie 管理界面。</div>
        <div class="window-hint" id="mp-test-summary"></div>
        <div id="mp-list" class="magpie-plugins-body"><div class="magpie-hint">正在读取 Provider…</div></div>
        <form id="mp-form" class="settings-grid" hidden>
          <div>
            <label class="form-label" for="mp-form-name"><span>名称</span></label>
            <input class="text-input" id="mp-form-name" type="text" maxlength="80" placeholder="例如 My Relay" autocomplete="off" />
          </div>
          <div>
            <label class="form-label" for="mp-form-protocol"><span>协议</span><span class="hint">编辑时不可更改</span></label>
            <select class="text-input" id="mp-form-protocol">
              <option value="chat">OpenAI Chat（url）</option>
              <option value="anthropic">Anthropic（anthropic）</option>
              <option value="responses">OpenAI Responses（responses）</option>
              <option value="gemini">Gemini（gemini）</option>
            </select>
          </div>
          <div>
            <label class="form-label" for="mp-form-url"><span>Base URL</span></label>
            <input class="text-input" id="mp-form-url" type="text" placeholder="https://api.example.com/v1" spellcheck="false" autocomplete="off" />
          </div>
          <div>
            <label class="form-label" for="mp-form-models"><span>模型 ID</span><span class="hint">逗号分隔，可留空自动获取</span></label>
            <input class="text-input" id="mp-form-models" type="text" placeholder="model-a,model-b" spellcheck="false" autocomplete="off" />
          </div>
          <div>
            <label class="form-label" for="mp-form-key"><span>API Key</span><span class="hint" id="mp-form-key-hint">新增时必填</span></label>
            <input class="text-input" id="mp-form-key" type="password" placeholder="粘贴 API Key" spellcheck="false" autocomplete="new-password" />
          </div>
          <div></div>
          <div class="config-actions" style="grid-column: 1 / -1">
            <button class="btn btn-primary btn-mini" type="submit" id="mp-form-save">添加 Provider</button>
            <button class="btn btn-mini" type="button" id="mp-form-cancel">取消</button>
            <span class="form-error" id="mp-form-error" hidden></span>
          </div>
        </form>
      </section>
      <section class="settings-section">
        <div class="settings-title-row">
          <h3 class="settings-title">Profile 与工程绑定</h3>
          <button class="btn btn-mini" type="button" id="mprof-refresh">刷新</button>
        </div>
        <div class="window-hint" id="mprof-summary">正在读取 Profile…</div>
        <div class="magpie-plugin-toolbar">
          <input class="text-input" id="mprof-new-name" type="text" maxlength="60" placeholder="新 Profile 名称" autocomplete="off" />
          <button class="btn btn-primary btn-mini" type="button" id="mprof-save-btn">保存当前设置为 Profile</button>
        </div>
        <div id="mprof-list" class="magpie-plugins-body"><div class="magpie-hint">正在读取 Profile…</div></div>
        <div class="config-actions">
          <button class="btn btn-mini" type="button" id="mprof-apply-bound" disabled>应用当前工程绑定的 Profile</button>
          <span class="window-hint" id="mprof-hint"></span>
        </div>
      </section>
    </div>
    <div class="modal-foot">
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    onMount(modal) {
      const listEl = modal.querySelector('#mp-list');
      const formEl = modal.querySelector('#mp-form');
      const nameEl = modal.querySelector('#mp-form-name');
      const protocolEl = modal.querySelector('#mp-form-protocol');
      const urlEl = modal.querySelector('#mp-form-url');
      const modelsEl = modal.querySelector('#mp-form-models');
      const keyEl = modal.querySelector('#mp-form-key');
      const keyHintEl = modal.querySelector('#mp-form-key-hint');
      const formErrorEl = modal.querySelector('#mp-form-error');
      const formSaveBtn = modal.querySelector('#mp-form-save');
      const formCancelBtn = modal.querySelector('#mp-form-cancel');
      const addBtn = modal.querySelector('#mp-add-btn');
      const refreshProviderBtn = modal.querySelector('#mp-refresh-btn');
      const testAllBtn = modal.querySelector('#mp-test-all-btn');
      const testSummaryEl = modal.querySelector('#mp-test-summary');
      const profileSummaryEl = modal.querySelector('#mprof-summary');
      const profileListEl = modal.querySelector('#mprof-list');
      const profileNameEl = modal.querySelector('#mprof-new-name');
      const profileSaveBtn = modal.querySelector('#mprof-save-btn');
      const profileRefreshBtn = modal.querySelector('#mprof-refresh');
      const applyBoundBtn = modal.querySelector('#mprof-apply-bound');
      const profileHintEl = modal.querySelector('#mprof-hint');
      let providers = [];
      const providerTestResults = new Map();
      let editingId = null;
      let deleteArmed = null;
      let profileInfo = null;
      let profileDeleteArmed = null;
      const currentProject = state.projectPath || state.defaultCwd || '';
      const setFormError = (message = '') => {
        formErrorEl.textContent = message;
        formErrorEl.hidden = !message;
      };
      const renderProviders = () => {
        if (!modal.isConnected) return;
        if (!providers.length) {
          listEl.innerHTML = '<div class="magpie-hint">暂无自定义 API Provider。点击「新增 Provider」添加。</div>';
          return;
        }
        listEl.innerHTML = providers
          .map(
            (provider) => `
          <div class="magpie-plugin-row">
            <div class="magpie-plugin-main">
              <div class="magpie-plugin-name">${esc(provider.name)}<span class="magpie-badge">${esc((provider.protocols || [provider.protocol]).join(' / '))}</span></div>
              <div class="magpie-plugin-meta">${esc(provider.id)} · ${esc(provider.baseUrl || '')}${provider.modelCount ? ` · ${provider.modelCount} 个模型` : ''} · ${provider.hasKey ? '已设置 Key' : '无 Key'}${providerTestResults.has(provider.id) ? ` · 测试${providerTestResults.get(provider.id).ok ? '通过' : '失败'}` : ''}</div>
            </div>
            <div class="config-actions">
              <button class="btn btn-mini" type="button" data-mp-action="test" data-mp-id="${esc(provider.id)}">测试</button>
              <button class="btn btn-mini" type="button" data-mp-action="edit" data-mp-id="${esc(provider.id)}">编辑</button>
              <button class="btn ${deleteArmed === provider.id ? 'btn-danger is-armed' : ''} btn-mini" type="button" data-mp-action="remove" data-mp-id="${esc(provider.id)}">${deleteArmed === provider.id ? '确认删除' : '删除'}</button>
            </div>
          </div>`,
          )
          .join('');
      };
      const loadProviders = async () => {
        try {
          const data = await apiFetch('/api/magpie/providers');
          if (!modal.isConnected) return;
          providers = Array.isArray(data?.providers) ? data.providers : [];
          if (data?.error) setFormError(data.error);
          renderProviders();
        } catch (err) {
          if (!modal.isConnected) return;
          providers = [];
          listEl.innerHTML = `<div class="magpie-line is-error">${esc(err?.message || '读取 Provider 失败')}</div>`;
        }
      };
      const openProviderForm = (provider = null) => {
        editingId = provider?.id || null;
        deleteArmed = null;
        setFormError('');
        formEl.hidden = false;
        nameEl.value = provider?.name || '';
        protocolEl.value = provider?.protocol || 'chat';
        protocolEl.disabled = Boolean(provider);
        urlEl.value = provider?.baseUrl || '';
        modelsEl.value = (provider?.models || []).join(',');
        keyEl.value = '';
        keyEl.required = !provider;
        keyEl.placeholder = provider ? '留空表示不修改 Key' : '粘贴 API Key';
        keyHintEl.textContent = provider ? '留空保持不变' : '新增时必填';
        formSaveBtn.textContent = provider ? '保存修改' : '添加 Provider';
        renderProviders();
        nameEl.focus();
      };
      const closeProviderForm = () => {
        editingId = null;
        formEl.hidden = true;
        setFormError('');
        renderProviders();
      };
      listEl.addEventListener('click', async (event) => {
        const button = event.target.closest('[data-mp-action]');
        if (!button) return;
        const action = button.dataset.mpAction;
        const id = button.dataset.mpId;
        const provider = providers.find((item) => item.id === id);
        if (action === 'edit') {
          if (provider) openProviderForm(provider);
          return;
        }
        if (action === 'test') {
          button.disabled = true;
          try {
            const result = await apiFetch('/api/magpie/provider', { method: 'POST', body: { action: 'test', id } });
            providerTestResults.set(id, { ok: Boolean(result?.ok), output: String(result?.output || '') });
            renderProviders();
            showToast({
              tone: result?.ok ? 'success' : 'warning',
              title: result?.ok ? 'Provider 测试通过' : 'Provider 测试失败',
              text: String(result?.output || '').replace(/\s+/g, ' ').slice(0, 160),
              timeout: 4200,
            });
          } catch (err) {
            providerTestResults.set(id, { ok: false, output: err?.message || '测试失败' });
            renderProviders();
            showToast({ tone: 'error', title: '测试 Provider 失败', text: err?.message || '未知错误' });
          } finally {
            button.disabled = false;
          }
          return;
        }
        if (action === 'remove') {
          if (deleteArmed !== id) {
            deleteArmed = id;
            renderProviders();
            return;
          }
          button.disabled = true;
          try {
            await apiFetch('/api/magpie/provider', { method: 'POST', body: { action: 'remove', id } });
            deleteArmed = null;
            if (editingId === id) closeProviderForm();
            showToast({ tone: 'success', title: 'Provider 已删除', text: provider?.name || id, timeout: 2600 });
            await loadProviders();
          } catch (err) {
            button.disabled = false;
            setFormError(err?.message || '删除 Provider 失败');
          }
        }
      });
      formEl.addEventListener('submit', async (event) => {
        event.preventDefault();
        setFormError('');
        const payload = {
          action: editingId ? 'update' : 'add',
          name: nameEl.value.trim(),
          protocol: protocolEl.value,
          baseUrl: urlEl.value.trim(),
          models: modelsEl.value.trim(),
          apiKey: keyEl.value,
        };
        if (editingId) {
          payload.id = editingId;
          if (!payload.apiKey) delete payload.apiKey;
        }
        formSaveBtn.disabled = true;
        try {
          const result = await apiFetch('/api/magpie/provider', { method: 'POST', body: payload });
          showToast({
            tone: 'success',
            title: editingId ? 'Provider 已更新' : 'Provider 已添加',
            text: result?.provider?.name || payload.name,
            timeout: 2800,
          });
          closeProviderForm();
          await loadProviders();
        } catch (err) {
          setFormError(err?.message || '保存 Provider 失败');
        } finally {
          formSaveBtn.disabled = false;
        }
      });
      addBtn.addEventListener('click', () => openProviderForm(null));
      formCancelBtn.addEventListener('click', closeProviderForm);
      refreshProviderBtn.addEventListener('click', () => loadProviders());
      testAllBtn?.addEventListener('click', async () => {
        if (!providers.length) {
          showToast({ tone: 'info', title: '暂无 Provider 可测试', timeout: 2400 });
          return;
        }
        testAllBtn.disabled = true;
        if (testSummaryEl) testSummaryEl.textContent = `正在测试 ${providers.length} 个 Provider…`;
        try {
          const result = await apiFetch('/api/magpie/provider', { method: 'POST', body: { action: 'test-all' } });
          if (result?.error) {
            if (testSummaryEl) testSummaryEl.textContent = result.error;
            showToast({ tone: 'error', title: '批量测试 Provider 失败', text: result.error, timeout: 4200 });
            return;
          }
          for (const item of result?.results || []) {
            if (item?.id) providerTestResults.set(item.id, { ok: Boolean(item.ok), output: String(item.output || '') });
          }
          renderProviders();
          const summary = `测试完成：通过 ${result?.passed ?? 0} / ${result?.total ?? providers.length}${result?.failed ? `，失败 ${result.failed}` : ''}`;
          if (testSummaryEl) testSummaryEl.textContent = summary;
          showToast({
            tone: result?.failed ? 'warning' : 'success',
            title: result?.failed ? '部分 Provider 测试失败' : '全部 Provider 测试通过',
            text: summary,
            timeout: 4200,
          });
        } catch (err) {
          if (testSummaryEl) testSummaryEl.textContent = err?.message || '批量测试失败';
          showToast({ tone: 'error', title: '批量测试 Provider 失败', text: err?.message || '未知错误' });
        } finally {
          testAllBtn.disabled = false;
        }
      });
      const renderProfiles = () => {
        if (!modal.isConnected) return;
        const profiles = Array.isArray(profileInfo?.profiles) ? profileInfo.profiles : [];
        const bound = profileInfo?.boundProfile || null;
        profileSummaryEl.textContent = `当前工程：${projectNameOf(currentProject)} · 绑定 Profile：${bound || '未绑定'}${profileInfo?.error ? ` · ${profileInfo.error}` : ''}`;
        applyBoundBtn.disabled = !bound;
        applyBoundBtn.textContent = bound ? `应用工程绑定的 Profile（${bound}）` : '应用当前工程绑定的 Profile';
        if (!profiles.length) {
          profileListEl.innerHTML = '<div class="magpie-hint">暂无 Profile，可在上方输入名称保存当前 Agent 设置为 Profile。</div>';
          return;
        }
        profileListEl.innerHTML = profiles
          .map(
            (item) => `
          <div class="magpie-plugin-row">
            <div class="magpie-plugin-main">
              <div class="magpie-plugin-name">${esc(item.name)}${bound === item.name ? '<span class="magpie-badge">已绑定当前工程</span>' : ''}</div>
            </div>
            <div class="config-actions">
              <button class="btn btn-mini" type="button" data-mprof-action="use" data-mprof-name="${esc(item.name)}">应用</button>
              <button class="btn btn-mini" type="button" data-mprof-action="bind" data-mprof-name="${esc(item.name)}">绑定当前工程</button>
              <button class="btn btn-mini" type="button" data-mprof-action="rename" data-mprof-name="${esc(item.name)}">重命名</button>
              ${bound === item.name ? `<button class="btn btn-mini" type="button" data-mprof-action="unbind">解绑</button>` : ''}
              <button class="btn ${profileDeleteArmed === item.name ? 'btn-danger is-armed' : ''} btn-mini" type="button" data-mprof-action="rm" data-mprof-name="${esc(item.name)}">${profileDeleteArmed === item.name ? '确认删除' : '删除'}</button>
            </div>
          </div>`,
          )
          .join('');
      };
      const loadProfiles = async () => {
        try {
          const data = await apiFetch(`/api/magpie/profiles?path=${encodeURIComponent(currentProject)}`);
          if (!modal.isConnected) return;
          profileInfo = data || { profiles: [], boundProfile: null };
          renderProfiles();
        } catch (err) {
          if (!modal.isConnected) return;
          profileInfo = { profiles: [], boundProfile: null, error: err?.message || '读取 Profile 失败' };
          renderProfiles();
        }
      };
      profileSaveBtn.addEventListener('click', async () => {
        const name = profileNameEl.value.trim();
        if (!name) {
          profileHintEl.textContent = '请输入 Profile 名称';
          profileNameEl.focus();
          return;
        }
        profileSaveBtn.disabled = true;
        try {
          await apiFetch('/api/magpie/profile', { method: 'POST', body: { action: 'save', name } });
          profileNameEl.value = '';
          profileHintEl.textContent = `已保存 Profile：${name}`;
          showToast({ tone: 'success', title: 'Profile 已保存', text: name, timeout: 2800 });
          await loadProfiles();
        } catch (err) {
          profileHintEl.textContent = err?.message || '保存 Profile 失败';
        } finally {
          profileSaveBtn.disabled = false;
        }
      });
      profileListEl.addEventListener('click', async (event) => {
        const button = event.target.closest('[data-mprof-action]');
        if (!button) return;
        const action = button.dataset.mprofAction;
        const name = button.dataset.mprofName || '';
        if (action === 'rename') {
          const nextName = window.prompt('新的 Profile 名称', name)?.trim();
          if (!nextName || nextName === name) return;
          button.disabled = true;
          try {
            const boundBefore = profileInfo?.boundProfile === name;
            await apiFetch('/api/magpie/profile', {
              method: 'POST',
              body: { action: 'rename', name, newName: nextName },
            });
            if (boundBefore) state.lastProfileProjectKey = null;
            profileHintEl.textContent = `已重命名 Profile：${name} → ${nextName}`;
            showToast({ tone: 'success', title: 'Profile 已重命名', text: nextName, timeout: 2800 });
            await loadProfiles();
          } catch (err) {
            button.disabled = false;
            profileHintEl.textContent = err?.message || '重命名 Profile 失败';
          }
          return;
        }
        if (action === 'rm') {
          if (profileDeleteArmed !== name) {
            profileDeleteArmed = name;
            renderProfiles();
            return;
          }
          button.disabled = true;
          try {
            await apiFetch('/api/magpie/profile', { method: 'POST', body: { action: 'rm', name } });
            profileDeleteArmed = null;
            showToast({ tone: 'success', title: 'Profile 已删除', text: name, timeout: 2600 });
            await loadProfiles();
          } catch (err) {
            button.disabled = false;
            profileHintEl.textContent = err?.message || '删除 Profile 失败';
          }
          return;
        }
        if (action === 'unbind') {
          button.disabled = true;
          try {
            await apiFetch('/api/magpie/profile', { method: 'POST', body: { action: 'unbind', path: currentProject } });
            state.lastProfileProjectKey = null;
            showToast({ tone: 'info', title: '已解绑工程 Profile', timeout: 2400 });
            await loadProfiles();
          } catch (err) {
            button.disabled = false;
            profileHintEl.textContent = err?.message || '解绑失败';
          }
          return;
        }
        button.disabled = true;
        try {
          if (action === 'bind') {
            await apiFetch('/api/magpie/profile', {
              method: 'POST',
              body: { action: 'bind', name, path: currentProject },
            });
            state.lastProfileProjectKey = null;
            profileHintEl.textContent = `已绑定当前工程到 ${name}`;
            showToast({ tone: 'success', title: '工程已绑定 Profile', text: name, timeout: 2800 });
          } else if (action === 'use') {
            const result = await apiFetch('/api/magpie/profile', { method: 'POST', body: { action: 'use', name } });
            profileHintEl.textContent = `已应用 ${name}${result?.output ? `：${result.output.replace(/\s+/g, ' ').slice(0, 100)}` : ''}`;
            showToast({ tone: 'success', title: 'Profile 已应用', text: name, timeout: 2800 });
          }
          await loadProfiles();
        } catch (err) {
          button.disabled = false;
          profileHintEl.textContent = err?.message || 'Profile 操作失败';
        }
      });
      applyBoundBtn.addEventListener('click', async () => {
        applyBoundBtn.disabled = true;
        try {
          const result = await apiFetch('/api/magpie/profile/apply', { method: 'POST', body: { path: currentProject } });
          profileHintEl.textContent = result?.applied
            ? `已应用 ${result.profile}${result.output ? `：${result.output.replace(/\s+/g, ' ').slice(0, 100)}` : ''}`
            : '当前工程未绑定 Profile';
          showToast({
            tone: 'success',
            title: '已应用工程绑定的 Profile',
            text: result?.profile || '',
            timeout: 2800,
          });
          state.lastProfileProjectKey = null;
        } catch (err) {
          profileHintEl.textContent = err?.message || '应用 Profile 失败';
        } finally {
          await loadProfiles();
        }
      });
      profileRefreshBtn.addEventListener('click', () => loadProfiles());
      loadProviders();
      loadProfiles();
    },
  });
}

function captureTemplateLayout() {
  const visit = (node) => {
    if (!node) return null;
    if (node.type === 'leaf') {
      const meta = state.panes.get(node.paneId);
      if (!meta) return null;
      const adapterId = meta.requestedAdapterId || meta.agent?.id || 'shell';
      const leafNode = {
        type: 'leaf',
        adapterId,
        cwd: meta.cwd || '',
        title: meta.title || '',
      };
      if (adapterId === 'shell') {
        const profileId = meta.shellProfileId || meta.shell?.profileId || '';
        if (profileId && profileId !== 'default') leafNode.shellProfileId = profileId;
        const initialCommand = typeof meta.scriptCommand === 'string' ? meta.scriptCommand.trim() : '';
        if (initialCommand) leafNode.initialCommand = initialCommand.slice(0, 2000);
      }
      return leafNode;
    }
    const a = visit(node.a);
    const b = visit(node.b);
    if (!a) return b;
    if (!b) return a;
    return { type: 'split', dir: node.dir === 'col' ? 'col' : 'row', ratio: clampRatio(node.ratio), a, b };
  };
  return state.layout ? visit(state.layout) : null;
}

function collectTemplateLeaves(node, out = []) {
  if (!node) return out;
  if (node.type === 'leaf') {
    out.push(node);
  } else if (node.type === 'split') {
    collectTemplateLeaves(node.a, out);
    collectTemplateLeaves(node.b, out);
  }
  return out;
}

function buildClientLayoutFromTemplate(node, paneIds, cursor = { index: 0 }) {
  if (!node) return null;
  if (node.type === 'leaf') {
    const paneId = paneIds[cursor.index++];
    return paneId ? leaf(paneId) : null;
  }
  if (node.type !== 'split') return null;
  const a = buildClientLayoutFromTemplate(node.a, paneIds, cursor);
  const b = buildClientLayoutFromTemplate(node.b, paneIds, cursor);
  if (!a) return b;
  if (!b) return a;
  return { type: 'split', dir: node.dir === 'col' ? 'col' : 'row', ratio: clampRatio(node.ratio), a, b };
}

function templateAdapterName(adapterId) {
  if (!adapterId || adapterId === 'shell') return state.shell?.label || 'Shell';
  return state.adapterMap.get(adapterId)?.name || adapterId;
}

function summarizeTemplate(template) {
  const leaves = collectTemplateLeaves(template?.layout);
  return {
    count: leaves.length,
    adapterIds: leaves.map((item) => item.adapterId || 'shell'),
    text: leaves
      .map((item) => {
        const base = templateAdapterName(item.adapterId);
        const isShell = (item.adapterId || 'shell') === 'shell';
        let text = base;
        if (isShell && item.shellProfileId) {
          const label = shellProfileLabel(item.shellProfileId);
          if (label) text = `${base} · ${label}`;
        }
        const command = isShell && typeof item.initialCommand === 'string'
          ? item.initialCommand.replace(/\s+/g, ' ').trim()
          : '';
        if (command) text += ` · ${command.length > 24 ? `${command.slice(0, 23)}…` : command}`;
        return text;
      })
      .join(' + '),
  };
}

function validateTemplateAdapters(specs) {
  const profiles = availableShellProfiles();
  for (const spec of specs) {
    const adapterId = spec.adapterId || 'shell';
    if (adapterId === 'shell') {
      if (spec.shellProfileId && !profiles.some((profile) => profile.id === spec.shellProfileId)) {
        throw new Error(`模板中的 Shell 类型「${spec.shellProfileId}」当前不可用，无法应用模板`);
      }
      continue;
    }
    const adapter = state.adapterMap.get(adapterId);
    if (!adapter) throw new Error(`模板包含未知智能体：${adapterId}`);
    if (!adapter.installed) {
      throw new Error(`模板中的 ${adapter.name || adapterId} 当前未安装，无法应用模板`);
    }
  }
}

async function closeAllPanesForTemplate(projectPath = state.projectPath || state.defaultCwd || '') {
  for (const id of activePaneIds()) {
    requireCurrentProject(projectPath);
    await closeWorkspacePane(id);
  }
  requireCurrentProject(projectPath);
  clearPendingSpawn();
  state.layout = null;
  state.focusedPaneId = null;
  state.maximizedPaneId = null;
  renderWorkspace();
}

async function spawnTemplatePanes(specs, projectPath = state.projectPath || state.defaultCwd || '') {
  const createdIds = [];
  try {
    for (const spec of specs) {
      const candidates = uniqueStrings([spec.cwd, projectPath, state.defaultCwd].filter(Boolean));
      let pane = null;
      let lastErr = null;
      for (const cwd of candidates) {
        requireCurrentProject(projectPath);
        try {
          const body = {
            adapterId: spec.adapterId || 'shell',
            cwd,
            projectPath: projectPath || cwd,
            title: spec.title || undefined,
          };
          if ((spec.adapterId || 'shell') === 'shell' && spec.shellProfileId) {
            body.shellProfileId = spec.shellProfileId;
          }
          if ((spec.adapterId || 'shell') === 'shell' && spec.initialCommand) {
            const command = String(spec.initialCommand || '').trim();
            if (command) body.initialCommand = command.slice(0, 2000);
          }
          const res = await apiFetch('/api/panes', {
            method: 'POST',
            body,
          });
          pane = res.pane;
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!pane) throw lastErr || new Error(`无法启动窗格（${spec.adapterId || 'shell'}）`);
      createdIds.push(pane.id);
      if (!state.panes.has(pane.id)) {
        upsertPane(pane);
      }
    }
    requireCurrentProject(projectPath);
    return createdIds;
  } catch (err) {
    for (const id of createdIds) {
      try {
        await closeWorkspacePane(id);
      } catch (closeError) {
        // Keep failed cleanup panes visible so they can be closed or retried.
        throw new Error(`${err?.message || '启动模板失败'}；清理窗格失败：${closeError?.message || closeError}`);
      }
    }
    throw err;
  }
}

function finishTemplateLayout(layoutTree, createdIds) {
  state.layout = reconcileLayout(
    buildClientLayoutFromTemplate(layoutTree, createdIds),
    activePaneIds(),
  );
  state.focusedPaneId = firstLeaf(state.layout)?.paneId || null;
  state.maximizedPaneId = null;
  renderWorkspace();
  if (state.focusedPaneId) focusTerminal(state.focusedPaneId);
  scheduleSessionsRefresh(300);
}

function finishAppendedTemplateLayout(layoutTree, createdIds, existingLayout) {
  const templateTree = buildClientLayoutFromTemplate(layoutTree, createdIds);
  state.layout = reconcileLayout(appendLayout(existingLayout, templateTree, 'row'), activePaneIds());
  state.focusedPaneId =
    firstLeaf(templateTree)?.paneId || state.focusedPaneId || firstLeaf(state.layout)?.paneId || null;
  state.maximizedPaneId = null;
  renderWorkspace();
  if (state.focusedPaneId) focusTerminal(state.focusedPaneId);
  scheduleSessionsRefresh(300);
}

async function applyLayoutTemplate(template, { append = false } = {}) {
  const projectPath = state.projectPath || state.defaultCwd || '';
  const specs = collectTemplateLeaves(template?.layout);
  if (!specs.length) throw new Error('模板没有窗格');
  if (specs.length > state.maxPanes) {
    throw new Error(`模板包含 ${specs.length} 个窗格，超过上限 ${state.maxPanes}`);
  }
  const existingCount = activePanes().length;
  if (append && existingCount + specs.length > state.maxPanes) {
    throw new Error(`追加后共 ${existingCount + specs.length} 个窗格，超过上限 ${state.maxPanes}`);
  }
  validateTemplateAdapters(specs);
  if (append) {
    const existingLayout = state.layout;
    const createdIds = await spawnTemplatePanes(specs, projectPath);
    requireCurrentProject(projectPath);
    finishAppendedTemplateLayout(template.layout, createdIds, existingLayout);
    return;
  }
  const previousLayout = captureTemplateLayout();
  await closeAllPanesForTemplate(projectPath);
  try {
    const createdIds = await spawnTemplatePanes(specs, projectPath);
    requireCurrentProject(projectPath);
    finishTemplateLayout(template.layout, createdIds);
  } catch (err) {
    requireCurrentProject(projectPath);
    const previousSpecs = collectTemplateLeaves(previousLayout);
    if (!previousSpecs.length) {
      state.layout = reconcileLayout(state.layout, activePaneIds());
      renderWorkspace();
      throw err;
    }
    try {
      await closeAllPanesForTemplate(projectPath);
      const restoredIds = await spawnTemplatePanes(previousSpecs, projectPath);
      requireCurrentProject(projectPath);
      finishTemplateLayout(previousLayout, restoredIds);
    } catch (rollbackErr) {
      throw new Error(
        `${err?.message || '应用模板失败'}；恢复原布局也失败：${rollbackErr?.message || rollbackErr}`,
      );
    }
    throw new Error(`${err?.message || '应用模板失败'}；已恢复应用前的布局`);
  }
}

function openTemplatesModal() {
  const currentLayout = captureTemplateLayout();
  const currentSummary = currentLayout ? summarizeTemplate({ layout: currentLayout }) : null;
  const html = `
    ${modalHeader('布局模板', '保存当前分屏布局与每个窗格的智能体、目录、Shell 启动命令，可替换当前窗格或追加到现有布局。')}
    <div class="modal-body">
      <div class="template-save-row">
        <div class="template-save-main">
          <label class="form-label" for="template-name"><span>保存当前布局</span><span class="hint">当前 ${activePanes().length} 个窗格${currentSummary ? ` · ${esc(currentSummary.text)}` : ''}</span></label>
          <input class="text-input" id="template-name" type="text" maxlength="60" placeholder="例如：Claude + Codex 并排" spellcheck="false" autocomplete="off" />
        </div>
        <button class="btn btn-primary" type="button" id="template-save">保存为模板</button>
      </div>
      <div class="form-error" id="template-error" hidden></div>
      <div class="form-label"><span>已保存模板</span><span class="hint"><button class="link-btn" type="button" id="template-refresh">刷新</button></span></div>
      <div class="template-list" id="template-list"><div class="project-empty">正在读取模板…</div></div>
    </div>
    <div class="modal-foot">
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    onMount(modal) {
      const nameInput = modal.querySelector('#template-name');
      const saveBtn = modal.querySelector('#template-save');
      const errorEl = modal.querySelector('#template-error');
      const listEl = modal.querySelector('#template-list');
      const refreshBtn = modal.querySelector('#template-refresh');
      let templates = [];
      let loading = false;
      let applying = false;
      let pendingConfirm = null;
      const setError = (message = '') => {
        errorEl.textContent = message;
        errorEl.hidden = !message;
      };
      const renderList = () => {
        if (loading) {
          listEl.innerHTML = '<div class="project-empty">正在读取模板…</div>';
          return;
        }
        if (!templates.length) {
          listEl.innerHTML = '<div class="project-empty">还没有保存的模板。先把窗格和智能体布局摆好，再在上方输入名称保存。</div>';
          return;
        }
        listEl.innerHTML = templates
          .map((template) => {
            const summary = summarizeTemplate(template);
            const isConfirm = pendingConfirm === template.id;
            const updated = typeof template.updatedAt === 'number' && template.updatedAt > 0
              ? formatRelativeTime(new Date(template.updatedAt).toISOString())
              : '';
            return `
              <div class="template-card ${isConfirm ? 'is-confirming' : ''}" data-template-id="${esc(template.id)}">
                <div class="template-card-main">
                  <div class="template-card-name">${esc(template.name)}</div>
                  <div class="template-card-meta">${summary.count} 个窗格 · ${esc(summary.text)}${updated ? ` · 更新于 ${esc(updated)}` : ''}</div>
                </div>
                <div class="template-card-actions">
                  ${
                    isConfirm
                      ? `<span class="template-confirm-text">将关闭当前 ${activePanes().length} 个窗格</span><button class="btn btn-danger btn-mini" type="button" data-template-confirm="${esc(template.id)}">确认应用</button><button class="btn btn-ghost btn-mini" type="button" data-template-cancel>取消</button>`
                      : `${activePanes().length > 0 ? `<button class="btn btn-primary btn-mini" type="button" data-template-append="${esc(template.id)}" ${applying ? 'disabled' : ''}>追加</button>` : ''}<button class="btn ${activePanes().length > 0 ? 'btn-ghost' : 'btn-primary'} btn-mini" type="button" data-template-apply="${esc(template.id)}" ${applying ? 'disabled' : ''}>${activePanes().length > 0 ? '替换' : '应用'}</button><button class="btn btn-ghost btn-mini" type="button" data-template-delete="${esc(template.id)}" ${applying ? 'disabled' : ''}>删除</button>`
                  }
                </div>
              </div>`;
          })
          .join('');
      };
      const loadTemplates = async () => {
        if (loading) return;
        loading = true;
        renderList();
        try {
          const data = await apiFetch('/api/templates');
          if (!modal.isConnected) return;
          templates = Array.isArray(data.templates) ? data.templates : [];
        } catch (err) {
          if (!modal.isConnected) return;
          templates = [];
          setError(err?.message || '读取模板失败');
        } finally {
          loading = false;
          if (modal.isConnected) renderList();
        }
      };
      const saveCurrent = async () => {
        const name = nameInput.value.trim();
        if (!name) {
          setError('请输入模板名称');
          nameInput.focus();
          return;
        }
        const layout = captureTemplateLayout();
        if (!layout) {
          setError('当前没有窗格可保存，请先打开至少一个窗格');
          return;
        }
        setError('');
        saveBtn.disabled = true;
        saveBtn.textContent = '保存中…';
        try {
          const data = await apiFetch('/api/templates', { method: 'POST', body: { name, layout } });
          if (!modal.isConnected) return;
          nameInput.value = '';
          templates = [
            data.template,
            ...templates.filter((item) => item.id !== data.template.id && item.name !== data.template.name),
          ];
          pendingConfirm = null;
          renderList();
          showToast({
            tone: 'success',
            title: '模板已保存',
            text: `${data.template.name} · ${summarizeTemplate(data.template).count} 个窗格`,
            timeout: 3200,
          });
        } catch (err) {
          setError(err?.message || '保存模板失败');
        } finally {
          saveBtn.disabled = false;
          saveBtn.textContent = '保存为模板';
        }
      };
      const applyTemplate = async (template, options = {}) => {
        if (applying) return;
        applying = true;
        pendingConfirm = null;
        setError('');
        renderList();
        try {
          await applyLayoutTemplate(template, options);
          if (!modal.isConnected) return;
          closeModal({ restoreFocus: true });
          showToast({
            tone: 'success',
            title: options.append ? '模板已追加' : '模板已应用',
            text: `${template.name} · ${options.append ? '新增' : ''}${summarizeTemplate(template).count} 个窗格`,
            timeout: 3600,
          });
        } catch (err) {
          applying = false;
          setError(err?.message || (options.append ? '追加模板失败' : '应用模板失败'));
          if (modal.isConnected) renderList();
        }
      };
      listEl.addEventListener('click', (event) => {
        const appendBtn = event.target.closest('[data-template-append]');
        if (appendBtn) {
          const template = templates.find((item) => item.id === appendBtn.dataset.templateAppend);
          if (template) applyTemplate(template, { append: true });
          return;
        }
        const applyBtn = event.target.closest('[data-template-apply]');
        if (applyBtn) {
          const template = templates.find((item) => item.id === applyBtn.dataset.templateApply);
          if (!template) return;
          if (activePanes().length > 0) {
            pendingConfirm = template.id;
            renderList();
            return;
          }
          applyTemplate(template);
          return;
        }
        const confirmBtn = event.target.closest('[data-template-confirm]');
        if (confirmBtn) {
          const template = templates.find((item) => item.id === confirmBtn.dataset.templateConfirm);
          pendingConfirm = null;
          if (template) applyTemplate(template);
          return;
        }
        if (event.target.closest('[data-template-cancel]')) {
          pendingConfirm = null;
          renderList();
          return;
        }
        const deleteBtn = event.target.closest('[data-template-delete]');
        if (deleteBtn) {
          const id = deleteBtn.dataset.templateDelete;
          deleteBtn.disabled = true;
          apiFetch(`/api/templates/${encodeURIComponent(id)}`, { method: 'DELETE' })
            .then(() => {
              templates = templates.filter((item) => item.id !== id);
              pendingConfirm = null;
              if (modal.isConnected) renderList();
              showToast({ tone: 'info', title: '模板已删除', timeout: 2600 });
            })
            .catch((err) => {
              deleteBtn.disabled = false;
              setError(err?.message || '删除模板失败');
            });
        }
      });
      saveBtn.addEventListener('click', saveCurrent);
      nameInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          saveCurrent();
        }
      });
      refreshBtn.addEventListener('click', () => loadTemplates());
      loadTemplates();
    },
  });
}

function desktopWindowApi() {
  const desktop = window.agentsplitDesktop;
  return desktop && typeof desktop.getWindowState === 'function' ? desktop : null;
}

function normalizeBrowserZoom(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1;
  return Math.round(Math.max(0.5, Math.min(2, n)) * 100) / 100;
}

function browserWindowSnapshot() {
  return {
    zoomFactor: normalizeBrowserZoom(state.browserZoom || 1),
    fullscreen: Boolean(document.fullscreenElement),
    maximized: false,
    alwaysOnTop: false,
    globalShortcuts: false,
    bounds: null,
    displays: [],
    currentDisplayId: null,
  };
}

function applyBrowserZoom(value) {
  const next = normalizeBrowserZoom(value);
  state.browserZoom = next;
  try {
    document.documentElement.style.zoom = next === 1 ? '' : String(next);
  } catch {
    // ignore
  }
  try {
    localStorage.setItem(BROWSER_ZOOM_KEY, String(next));
  } catch {
    // ignore
  }
  for (const view of state.terminal.values()) view.fitDirty = true;
  scheduleFitAll();
  return browserWindowSnapshot();
}

async function getWindowUiSnapshot() {
  const desktop = desktopWindowApi();
  if (!desktop) return browserWindowSnapshot();
  try {
    return await desktop.getWindowState();
  } catch (err) {
    throw new Error(err?.message || '无法读取窗口状态');
  }
}

function openMagpieLogsModal() {
  const html = `
    ${modalHeader('Magpie 日志', '显示脱敏后的网关日志（最多 300 行）；持久化日志位于配置目录的 magpie.log')}
    <div class="modal-body">
      <div class="magpie-plugin-toolbar">
        <button class="btn btn-mini" type="button" id="magpie-logs-refresh">刷新</button>
        <span class="window-hint" id="magpie-logs-path"></span>
      </div>
      <pre class="magpie-log-view" id="magpie-logs-content">正在读取日志…</pre>
      <div class="form-error" id="magpie-logs-error" hidden></div>
    </div>
    <div class="modal-foot">
      <button class="btn btn-mini" type="button" id="magpie-logs-copy">复制日志</button>
      <button class="btn btn-mini" type="button" id="magpie-logs-download">导出日志</button>
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    onMount(modal) {
      const contentEl = modal.querySelector('#magpie-logs-content');
      const pathEl = modal.querySelector('#magpie-logs-path');
      const errorEl = modal.querySelector('#magpie-logs-error');
      const refreshBtn = modal.querySelector('#magpie-logs-refresh');
      const copyBtn = modal.querySelector('#magpie-logs-copy');
      const downloadBtn = modal.querySelector('#magpie-logs-download');
      let currentLines = [];
      const load = async () => {
        refreshBtn.disabled = true;
        errorEl.hidden = true;
        try {
          const data = await apiFetch('/api/magpie/logs?lines=300');
          if (!modal.isConnected) return;
          currentLines = Array.isArray(data?.lines) ? data.lines : [];
          pathEl.textContent = data?.logFile ? `文件：${data.logFile}` : '当前仅内存日志';
          contentEl.textContent = currentLines.length ? currentLines.join('\n') : '暂无 Magpie 日志。';
        } catch (err) {
          if (!modal.isConnected) return;
          errorEl.textContent = err?.message || '读取 Magpie 日志失败';
          errorEl.hidden = false;
        } finally {
          refreshBtn.disabled = false;
        }
      };
      refreshBtn.addEventListener('click', load);
      copyBtn.addEventListener('click', async () => {
        const ok = await writeClipboard(currentLines.join('\n'));
        showToast({
          tone: ok === false ? 'warning' : 'success',
          title: ok === false ? '复制日志失败' : '已复制 Magpie 日志',
          timeout: 2200,
        });
      });
      downloadBtn.addEventListener('click', async () => {
        try {
          await saveTextFile({
            title: '导出 Magpie 日志',
            defaultName: `agentsplit-magpie-${exportTimestamp(new Date())}.log`,
            content: currentLines.join('\n'),
          });
        } catch (err) {
          showToast({ tone: 'error', title: '导出 Magpie 日志失败', text: err?.message || '未知错误' });
        }
      });
      load();
    },
  });
}

function openWindowModal() {
  const desktop = desktopWindowApi();
  let magpieAutoRefreshTimer = null;
  const html = `
    ${modalHeader('窗口与缩放', '缩放界面与终端、全屏、始终置顶、多显示器、全局快捷键与内置 Magpie 网关')}
    <div class="modal-body">
      <div class="form-error" id="window-error" hidden></div>
      <div class="window-grid">
        <section class="window-card">
          <div class="window-card-head"><span>显示缩放</span><span class="gh-count" id="window-zoom-value">100%</span></div>
          <div class="window-actions">
            <button class="btn btn-mini" type="button" data-zoom-step="-0.1">− 缩小</button>
            <button class="btn btn-mini" type="button" data-zoom-set="1">100%</button>
            <button class="btn btn-mini" type="button" data-zoom-step="0.1">放大 +</button>
          </div>
          <div class="window-presets">
            ${[75, 90, 110, 125, 150, 175, 200].map((percent) => `<button class="chip-btn" type="button" data-zoom-set="${percent / 100}">${percent}%</button>`).join('')}
          </div>
          <div class="window-hint" id="window-zoom-hint"></div>
        </section>
        <section class="window-card">
          <div class="window-card-head"><span>窗口</span></div>
          <div class="window-actions">
            <button class="btn btn-mini" type="button" id="window-fullscreen">全屏</button>
            <button class="btn btn-mini" type="button" id="window-always-top">始终置顶</button>
            <button class="btn btn-mini" type="button" id="window-next-display">移动到下一显示器</button>
            <button class="btn btn-mini" type="button" id="window-reset-position">回到主屏居中</button>
          </div>
          <div class="window-hint" id="window-display-hint"></div>
        </section>
      </div>
      <section class="window-card">
        <div class="window-card-head"><span>全局快捷键</span><span class="hint">默认关闭，开启后在其他窗口聚焦时也生效</span></div>
        <div class="window-actions">
          <button class="btn btn-mini" type="button" id="window-shortcuts-toggle">启用全局快捷键</button>
          <span class="window-hint">Ctrl+Alt+↑ / ↓ 缩放 · Ctrl+Alt+0 重置 · Ctrl+Alt+F 全屏 · Ctrl+Alt+T 置顶</span>
        </div>
      </section>
      <section class="window-card">
        <div class="window-card-head"><span>内置 Magpie 网关</span><button class="link-btn" type="button" id="magpie-refresh">刷新</button></div>
        <div id="magpie-card-body" class="magpie-status">正在检测 Magpie…</div>
        <div class="window-actions" id="magpie-actions">
          <button class="btn btn-primary btn-mini" type="button" id="magpie-start" hidden>启动网关</button>
          <button class="btn btn-mini" type="button" id="magpie-stop" hidden>停止网关</button>
          <button class="btn btn-mini" type="button" id="magpie-open" hidden>打开 Magpie 管理界面</button>
          <button class="btn btn-mini" type="button" id="magpie-manage" hidden>Provider / Profile 管理</button>
          <button class="btn btn-mini" type="button" id="magpie-logs">查看日志</button>
        </div>
        <div class="magpie-plugin-toolbar">
          <label class="window-hint" for="magpie-usage-range">用量范围</label>
          <select class="text-input settings-input-narrow" id="magpie-usage-range">
            <option value="today">今天</option>
            <option value="7d" selected>7 天</option>
            <option value="30d">30 天</option>
            <option value="all">全部</option>
          </select>
          <button class="btn btn-mini" type="button" id="magpie-quota-refresh">刷新配额</button>
          <span class="window-hint" id="magpie-quota-meta"></span>
        </div>
        <div id="magpie-quota" class="magpie-quota"></div>
        <div class="window-hint">AgentSplit 内置 yetone/magpie CLI（MIT）：启动后在 127.0.0.1:3425 提供 OpenAI / Anthropic / Gemini 兼容网关，并在本机随机端口提供 Magpie 管理界面；检测到本机已有 Magpie 网关时直接复用，不重复启动。托管进程异常退出会自动重启（连续失败 3 次后停止），日志脱敏后写入配置目录的 <code>magpie.log</code>。</div>
        <details class="magpie-plugin-section" id="magpie-plugins-section">
          <summary><span>Magpie 插件</span><span class="gh-count" id="magpie-plugins-count">…</span></summary>
          <div class="magpie-plugin-toolbar">
            <input class="text-input" id="magpie-plugin-spec" type="text" placeholder="插件名 / npm:包名 / github:owner/repo / 本地路径" spellcheck="false" autocomplete="off" />
            <button class="btn btn-primary btn-mini" type="button" id="magpie-plugin-install">安装插件</button>
            <button class="btn btn-mini" type="button" id="magpie-plugins-refresh">刷新</button>
            <button class="btn btn-mini" type="button" id="magpie-plugins-update">更新全部</button>
          </div>
          <div class="window-hint">登录插件供应商或管理订阅请打开 Magpie 管理界面；可在此安装 / 卸载社区插件。</div>
          <div id="magpie-plugins-body" class="magpie-plugins-body"><div class="magpie-hint">展开后读取插件列表…</div></div>
        </details>
      </section>
    </div>
    <div class="modal-foot">
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    onClose: () => {
      windowModalSync = null;
      clearInterval(magpieAutoRefreshTimer);
      magpieAutoRefreshTimer = null;
    },
    onMount(modal) {
      const errorEl = modal.querySelector('#window-error');
      const zoomValueEl = modal.querySelector('#window-zoom-value');
      const zoomHintEl = modal.querySelector('#window-zoom-hint');
      const fullscreenBtn = modal.querySelector('#window-fullscreen');
      const alwaysTopBtn = modal.querySelector('#window-always-top');
      const nextDisplayBtn = modal.querySelector('#window-next-display');
      const resetPosBtn = modal.querySelector('#window-reset-position');
      const shortcutsBtn = modal.querySelector('#window-shortcuts-toggle');
      const displayHintEl = modal.querySelector('#window-display-hint');
      const magpieBody = modal.querySelector('#magpie-card-body');
      const magpieStartBtn = modal.querySelector('#magpie-start');
      const magpieStopBtn = modal.querySelector('#magpie-stop');
      const magpieOpenBtn = modal.querySelector('#magpie-open');
      const magpieManageBtn = modal.querySelector('#magpie-manage');
      const magpieRefreshBtn = modal.querySelector('#magpie-refresh');
      const magpieLogsBtn = modal.querySelector('#magpie-logs');
      const magpieQuotaEl = modal.querySelector('#magpie-quota');
      const magpieUsageRangeEl = modal.querySelector('#magpie-usage-range');
      const magpieQuotaRefreshBtn = modal.querySelector('#magpie-quota-refresh');
      const magpieQuotaMetaEl = modal.querySelector('#magpie-quota-meta');
      const pluginsSection = modal.querySelector('#magpie-plugins-section');
      const pluginsCountEl = modal.querySelector('#magpie-plugins-count');
      const pluginsBodyEl = modal.querySelector('#magpie-plugins-body');
      const pluginsRefreshBtn = modal.querySelector('#magpie-plugins-refresh');
      const pluginsUpdateBtn = modal.querySelector('#magpie-plugins-update');
      const pluginSpecInput = modal.querySelector('#magpie-plugin-spec');
      const pluginInstallBtn = modal.querySelector('#magpie-plugin-install');
      let current = null;
      let magpieInfo = null;
      let magpiePollTimer = null;
      let magpieSeq = 0;
      let magpieQuotaSeq = 0;

      const setError = (message = '') => {
        errorEl.textContent = message;
        errorEl.hidden = !message;
      };
      const renderState = (snapshot) => {
        if (!modal.isConnected) {
          if (windowModalSync === applySnapshot) windowModalSync = null;
          return;
        }
        current = snapshot;
        zoomValueEl.textContent = `${Math.round((snapshot.zoomFactor || 1) * 100)}%`;
        zoomHintEl.textContent = desktop
          ? '原生缩放（webContents.setZoomFactor）：界面与终端一起缩放，文字保持清晰。'
          : '浏览器模式使用页面缩放（CSS zoom）；始终置顶、多显示器与全局快捷键需桌面版。';
        fullscreenBtn.textContent = snapshot.fullscreen ? '退出全屏' : '全屏';
        alwaysTopBtn.textContent = snapshot.alwaysOnTop ? '取消置顶' : '始终置顶';
        alwaysTopBtn.classList.toggle('is-active', Boolean(snapshot.alwaysOnTop));
        alwaysTopBtn.disabled = !desktop;
        nextDisplayBtn.disabled = !desktop || !Array.isArray(snapshot.displays) || snapshot.displays.length < 2;
        resetPosBtn.disabled = !desktop;
        shortcutsBtn.disabled = !desktop;
        shortcutsBtn.textContent = snapshot.globalShortcuts ? '停用全局快捷键' : '启用全局快捷键';
        shortcutsBtn.classList.toggle('is-active', Boolean(snapshot.globalShortcuts));
        if (desktop) {
          const list = Array.isArray(snapshot.displays) ? snapshot.displays : [];
          const index = list.findIndex((display) => display.id === snapshot.currentDisplayId);
          const bounds = snapshot.bounds;
          displayHintEl.textContent = `当前显示器 ${index >= 0 ? index + 1 : '?'} / ${list.length || 1}${snapshot.maximized ? ' · 最大化' : ''}${bounds ? ` · ${bounds.width}×${bounds.height}` : ''}`;
        } else {
          displayHintEl.textContent = snapshot.fullscreen ? '浏览器全屏中' : '浏览器模式（全屏可用，其余窗口能力需桌面版）';
        }
      };
      const applySnapshot = (snapshot) => {
        if (!modal.isConnected) {
          if (windowModalSync === applySnapshot) windowModalSync = null;
          return;
        }
        renderState({ ...snapshot, desktop: Boolean(desktop) });
      };
      windowModalSync = applySnapshot;

      const refreshState = async () => {
        try {
          applySnapshot(await getWindowUiSnapshot());
        } catch (err) {
          setError(err?.message || '无法读取窗口状态');
        }
      };
      const zoomTo = async (value) => {
        setError('');
        try {
          if (desktop) applySnapshot(await desktop.setWindowZoom(value));
          else applySnapshot(applyBrowserZoom(value));
        } catch (err) {
          setError(err?.message || '缩放失败');
        }
      };
      const renderMagpie = (status) => {
        if (!modal.isConnected) return;
        magpieInfo = status;
        if (!status) {
          magpieBody.textContent = '正在检测 Magpie…';
          magpieStartBtn.hidden = true;
          magpieStopBtn.hidden = true;
          magpieOpenBtn.hidden = true;
          magpieManageBtn.hidden = true;
          return;
        }
        const lines = [];
        if (!status.available) {
          lines.push(
            `<div class="magpie-line is-error">${esc(status.error || '未检测到可用的 Magpie（当前平台未捆绑二进制，可设置 AGENTSPLIT_MAGPIE）')}</div>`,
          );
        } else {
          const version = status.version ? ` v${String(status.version).replace(/^v/i, '')}` : '';
          const badge = status.bundled ? `内置${version}` : '外部';
          const stateText = status.running
            ? `运行中${status.managed ? ` · PID ${status.pid ?? '?'}` : ' · 已有外部 Magpie'}`
            : status.starting
              ? '启动中…'
              : '未运行';
          lines.push(
            `<div class="magpie-line"><span class="magpie-dot ${status.running ? 'is-on' : status.starting ? 'is-starting' : ''}"></span><strong>${esc(stateText)}</strong><span class="magpie-badge">${esc(badge)}</span><span class="magpie-url">${esc(status.url)}</span></div>`,
          );
          if (status.executable) {
            lines.push(`<div class="magpie-path" title="${esc(status.executable)}">${esc(status.executable)}</div>`);
          }
          const models = status.models || {};
          const count = Number(models.count) || 0;
          const groups = Array.isArray(models.groups) ? models.groups : [];
          const providers = Array.isArray(models.providers) ? models.providers : [];
          const sample = Array.isArray(models.sample) ? models.sample : [];
          if (status.running) {
            lines.push(
              `<div class="magpie-models-meta">模型 <strong>${count}</strong> 个${groups.length ? ` · 路由组 ${groups.length} 个` : ''}${providers.length ? ` · 供应商 ${providers.length} 个` : ''}</div>`,
            );
            if (sample.length) {
              lines.push(
                `<div class="magpie-model-list" tabindex="0" role="group" aria-label="模型列表">${sample.map((id) => `<span class="magpie-model-chip" title="${esc(id)}">${esc(id)}</span>`).join('')}${count > sample.length ? `<span class="magpie-model-more">+${count - sample.length}</span>` : ''}</div>`,
              );
            } else {
              lines.push(
                '<div class="magpie-hint">暂无可用模型：在 Magpie 管理界面或运行 <code>magpie provider add</code> 添加 provider 后刷新。</div>',
              );
            }
          }
          const meta = [];
          if (status.autoRestart && status.running) meta.push('异常退出自动重启');
          if (status.autoStart) meta.push('开机自动启动');
          if (Number(status.restartCount) > 0) meta.push(`已自动重启 ${status.restartCount} 次`);
          if (status.lastProbeMs) meta.push(`探测 ${status.lastProbeMs}ms${status.probeCached ? '（缓存）' : ''}`);
          if (meta.length) lines.push(`<div class="magpie-hint">${esc(meta.join(' · '))}</div>`);
          if (status.error && !status.running) {
            lines.push(`<div class="magpie-line is-error">${esc(status.error)}</div>`);
          }
          if (!status.running && Array.isArray(status.logs) && status.logs.length) {
            lines.push(
              `<details class="magpie-logs"><summary>最近日志</summary><pre>${esc(status.logs.slice(-6).join('\n'))}</pre></details>`,
            );
          }
        }
        magpieBody.innerHTML = lines.join('');
        magpieStartBtn.hidden = !(status.available && !status.running && !status.starting);
        magpieStartBtn.disabled = Boolean(status.starting);
        magpieStartBtn.textContent = status.starting ? '启动中…' : '启动网关';
        magpieStopBtn.hidden = !status.managed;
        magpieStopBtn.disabled = Boolean(status.starting);
        magpieOpenBtn.hidden = !(status.running && status.webUrl);
        magpieManageBtn.hidden = !status.available;
        clearTimeout(magpiePollTimer);
        if (status.starting) {
          magpiePollTimer = setTimeout(() => {
            if (modal.isConnected) loadMagpie();
          }, 900);
        }
      };
      const loadMagpie = async () => {
        clearTimeout(magpiePollTimer);
        const seq = ++magpieSeq;
        try {
          const info = await apiFetch('/api/magpie/status');
          if (seq !== magpieSeq || !modal.isConnected) return;
          renderMagpie(info);
        } catch (err) {
          if (seq !== magpieSeq || !modal.isConnected) return;
          magpieBody.innerHTML = `<div class="magpie-line is-error">${esc(err?.message || '读取 Magpie 状态失败')}</div>`;
          magpieStartBtn.hidden = true;
          magpieStopBtn.hidden = true;
          magpieOpenBtn.hidden = true;
          magpieManageBtn.hidden = true;
        }
      };
      const quotaLabels = {
        used: '已用',
        limit: '上限',
        remaining: '剩余',
        total: '总额',
        resetsAt: '重置',
        resetAt: '重置',
        window: '窗口',
        period: '周期',
        name: '名称',
        label: '标签',
        balance: '余额',
        credits: '额度',
        unit: '单位',
        percent: '百分比',
        usedPercent: '已用%',
        remainingPercent: '剩余%',
      };
      const formatQuotaValue = (value) => {
        if (value == null) return '';
        if (typeof value === 'number') return String(Math.round(value * 100) / 100);
        if (typeof value === 'string') return value.length > 80 ? `${value.slice(0, 80)}…` : value;
        return '';
      };
      const renderQuotaWindow = (win) => {
        if (!win || typeof win !== 'object') return '';
        const parts = [];
        for (const [key, value] of Object.entries(win)) {
          if (value == null || typeof value === 'object') continue;
          const text = formatQuotaValue(value);
          if (text) parts.push(`${quotaLabels[key] || key}: ${text}`);
        }
        return parts.join(' · ');
      };
      const renderMagpieQuota = (quota, usage) => {
        if (!modal.isConnected) return;
        const html = [];
        const entries = Array.isArray(quota?.entries) ? quota.entries : [];
        if (quota?.error) html.push(`<div class="magpie-line is-error">${esc(quota.error)}</div>`);
        if (!entries.length && !quota?.error) {
          html.push('<div class="magpie-hint">暂无配额/余额数据（在 Magpie 中添加 provider 或订阅后显示）。</div>');
        }
        for (const entry of entries) {
          const windows = (Array.isArray(entry.windows) ? entry.windows : []).map(renderQuotaWindow).filter(Boolean);
          html.push(
            `<div class="magpie-quota-item">
              <div class="magpie-quota-head"><strong>${esc(entry.name || entry.provider || 'Provider')}</strong>${entry.kind ? `<span class="magpie-badge">${esc(entry.kind)}</span>` : ''}${entry.user ? `<span class="magpie-url">${esc(entry.user)}</span>` : ''}${entry.balance != null ? `<span class="magpie-url">余额 ${esc(formatQuotaValue(entry.balance))}</span>` : ''}</div>
              ${entry.error ? `<div class="magpie-line is-error">${esc(entry.error)}</div>` : ''}
              ${windows.length ? `<div class="magpie-hint">${windows.map(esc).join('<br>')}</div>` : ''}
            </div>`,
          );
        }
        if (usage?.text) {
          html.push(
            `<details class="magpie-logs"><summary>近 ${esc(usage.range || '7d')} 用量</summary><pre>${esc(usage.text)}</pre></details>`,
          );
        }
        magpieQuotaEl.innerHTML = html.join('');
      };
      const loadMagpieQuota = async () => {
        const seq = ++magpieQuotaSeq;
        const range = ['today', '7d', '30d', 'all'].includes(magpieUsageRangeEl?.value) ? magpieUsageRangeEl.value : '7d';
        if (magpieQuotaMetaEl) magpieQuotaMetaEl.textContent = '正在读取…';
        try {
          const [quotaRes, usageRes] = await Promise.allSettled([
            apiFetch('/api/magpie/quota'),
            apiFetch(`/api/magpie/usage?range=${encodeURIComponent(range)}`),
          ]);
          if (seq !== magpieQuotaSeq || !modal.isConnected) return;
          renderMagpieQuota(
            quotaRes.status === 'fulfilled' ? quotaRes.value : { entries: [], error: quotaRes.reason?.message || '读取配额失败' },
            usageRes.status === 'fulfilled' ? usageRes.value : null,
          );
          if (magpieQuotaMetaEl) {
            const stale = quotaRes.status !== 'fulfilled' || usageRes.status !== 'fulfilled';
            magpieQuotaMetaEl.textContent = `${stale ? '部分数据获取失败 · ' : ''}更新于 ${new Date().toLocaleTimeString()}`;
          }
        } catch (err) {
          if (seq !== magpieQuotaSeq || !modal.isConnected) return;
          if (magpieQuotaMetaEl) magpieQuotaMetaEl.textContent = '刷新失败';
          magpieQuotaEl.innerHTML = `<div class="magpie-line is-error">${esc(err?.message || '读取 Magpie 配额失败')}</div>`;
        }
      };

      modal.querySelectorAll('[data-zoom-step]').forEach((button) => {
        button.addEventListener('click', () => {
          const base = current?.zoomFactor || 1;
          zoomTo(Math.round((base + Number(button.dataset.zoomStep)) * 100) / 100);
        });
      });
      modal.querySelectorAll('[data-zoom-set]').forEach((button) => {
        button.addEventListener('click', () => zoomTo(Number(button.dataset.zoomSet)));
      });
      fullscreenBtn.addEventListener('click', async () => {
        setError('');
        try {
          if (desktop) {
            applySnapshot(await desktop.setWindowFullscreen(!current?.fullscreen));
          } else if (document.fullscreenElement) {
            await document.exitFullscreen();
            applySnapshot(browserWindowSnapshot());
          } else {
            await document.documentElement.requestFullscreen();
            applySnapshot(browserWindowSnapshot());
          }
        } catch (err) {
          setError(err?.message || '切换全屏失败');
        }
      });
      alwaysTopBtn.addEventListener('click', async () => {
        if (!desktop) return;
        setError('');
        try {
          applySnapshot(await desktop.setWindowAlwaysOnTop(!current?.alwaysOnTop));
        } catch (err) {
          setError(err?.message || '切换置顶失败');
        }
      });
      nextDisplayBtn.addEventListener('click', async () => {
        if (!desktop) return;
        setError('');
        try {
          applySnapshot(await desktop.moveWindowToNextDisplay());
        } catch (err) {
          setError(err?.message || '移动显示器失败');
        }
      });
      resetPosBtn.addEventListener('click', async () => {
        if (!desktop) return;
        setError('');
        try {
          applySnapshot(await desktop.resetWindowPosition());
        } catch (err) {
          setError(err?.message || '重置窗口位置失败');
        }
      });
      shortcutsBtn.addEventListener('click', async () => {
        if (!desktop) return;
        setError('');
        try {
          const result = await desktop.setGlobalShortcuts(!current?.globalShortcuts);
          if (result?.state) applySnapshot(result.state);
          if (result && result.ok === false) setError(result.error || '无法注册全局快捷键');
        } catch (err) {
          setError(err?.message || '设置全局快捷键失败');
        }
      });
      let pluginsData = null;
      let pluginsLoaded = false;
      let pluginsSeq = 0;
      const renderPlugins = () => {
        if (!modal.isConnected) return;
        if (!pluginsData) {
          pluginsBodyEl.innerHTML = '<div class="magpie-hint">正在读取插件列表…</div>';
          return;
        }
        const info = pluginsData;
        if (info.available === false) {
          pluginsCountEl.textContent = '不可用';
          pluginsBodyEl.innerHTML = `<div class="magpie-line is-error">${esc(info.error || '未找到内置 Magpie 可执行文件')}</div>`;
          return;
        }
        const installed = Array.isArray(info.installed) ? info.installed : [];
        const builtins = Array.isArray(info.builtins) ? info.builtins : [];
        const providers = Array.isArray(info.providers) ? info.providers : [];
        pluginsCountEl.textContent = `${installed.length} 社区 · ${builtins.filter((item) => item.enabled).length}/${builtins.length} 内置`;
        const html = [];
        if (info.error) html.push(`<div class="magpie-line is-error">${esc(info.error)}</div>`);
        html.push('<div class="magpie-plugin-subhead">社区插件</div>');
        if (!installed.length) {
          html.push(
            '<div class="magpie-hint">未安装社区插件。可在 Magpie 管理界面安装插件并登录需要插件的订阅（如 Kiro、Cursor）。</div>',
          );
        } else {
          html.push(
            installed
              .map(
                (plugin) => `
              <div class="magpie-plugin-row">
                <div class="magpie-plugin-main">
                  <div class="magpie-plugin-name" title="${esc(plugin.spec)}">${esc(plugin.spec)}</div>
                  <div class="magpie-plugin-meta">${plugin.enabled ? '已启用' : '已停用'}${plugin.loaded ? ' · 已加载' : ''}${(plugin.provides || []).length ? ` · 提供 ${plugin.provides.map(esc).join(', ')}` : ''}${plugin.addedAt ? ` · 安装于 ${esc(formatRelativeTime(plugin.addedAt))}` : ''}</div>
                </div>
                <div class="config-actions">
                  <button class="btn btn-mini" type="button" data-plugin-action="${plugin.enabled ? 'off' : 'on'}" data-plugin-spec="${esc(plugin.spec)}">${plugin.enabled ? '停用' : '启用'}</button>
                  <button class="btn btn-danger btn-mini" type="button" data-plugin-action="rm" data-plugin-spec="${esc(plugin.spec)}">卸载</button>
                </div>
              </div>`,
              )
              .join(''),
          );
        }
        if (providers.length) {
          html.push(
            `<div class="magpie-plugin-subhead">插件供应商</div><div class="magpie-model-list" tabindex="0" role="group" aria-label="插件供应商列表">${providers
              .map(
                (provider) =>
                  `<span class="magpie-model-chip" title="${esc((provider.methods || []).join(' / '))}">${esc(provider.name || provider.id)}</span>`,
              )
              .join('')}</div>`,
          );
        }
        if (builtins.length) {
          html.push(
            `<div class="magpie-plugin-subhead">内置插件</div><div class="magpie-plugin-chips">${builtins
              .map(
                (plugin) =>
                  `<span class="magpie-plugin-chip ${plugin.enabled ? 'is-on' : 'is-off'}" title="${esc(plugin.id)} · ${plugin.enabled ? '已启用' : '已停用'}${plugin.state ? ` · ${esc(plugin.state)}` : ''}">${esc(plugin.id)}</span>`,
              )
              .join('')}</div>`,
          );
        }
        pluginsBodyEl.innerHTML = html.join('');
      };
      const loadPlugins = async () => {
        const current = ++pluginsSeq;
        pluginsRefreshBtn.disabled = true;
        try {
          const data = await apiFetch('/api/magpie/plugins');
          if (current !== pluginsSeq || !modal.isConnected) return;
          pluginsData = data || {};
          pluginsLoaded = true;
          renderPlugins();
        } catch (err) {
          if (current !== pluginsSeq || !modal.isConnected) return;
          pluginsData = {
            available: true,
            installed: [],
            providers: [],
            builtins: [],
            error: err?.message || '读取 Magpie 插件失败',
          };
          renderPlugins();
        } finally {
          if (current === pluginsSeq && modal.isConnected) pluginsRefreshBtn.disabled = false;
        }
      };
      pluginsSection.addEventListener('toggle', () => {
        if (pluginsSection.open && !pluginsLoaded) loadPlugins();
      });
      pluginsRefreshBtn.addEventListener('click', () => loadPlugins());
      pluginInstallBtn?.addEventListener('click', async () => {
        const spec = pluginSpecInput?.value.trim() || '';
        if (!spec) {
          pluginSpecInput?.focus();
          showToast({ tone: 'warning', title: '请输入要安装的插件名称或来源', timeout: 2600 });
          return;
        }
        pluginInstallBtn.disabled = true;
        try {
          await apiFetch('/api/magpie/plugin', { method: 'POST', body: { action: 'add', spec } });
          pluginSpecInput.value = '';
          showToast({ tone: 'success', title: 'Magpie 插件已安装', text: spec, timeout: 3200 });
          await loadPlugins();
        } catch (err) {
          showToast({ tone: 'error', title: '安装 Magpie 插件失败', text: err?.message || '未知错误', timeout: 4200 });
        } finally {
          pluginInstallBtn.disabled = false;
        }
      });
      pluginSpecInput?.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          pluginInstallBtn?.click();
        }
      });
      pluginsUpdateBtn.addEventListener('click', async () => {
        pluginsUpdateBtn.disabled = true;
        try {
          await apiFetch('/api/magpie/plugin', { method: 'POST', body: { action: 'update' } });
          showToast({ tone: 'success', title: 'Magpie 插件已更新', timeout: 3200 });
          await loadPlugins();
        } catch (err) {
          showToast({ tone: 'error', title: '更新 Magpie 插件失败', text: err?.message || '未知错误' });
        } finally {
          pluginsUpdateBtn.disabled = false;
        }
      });
      pluginsBodyEl.addEventListener('click', async (event) => {
        const button = event.target.closest('[data-plugin-action]');
        if (!button) return;
        const action = button.dataset.pluginAction;
        const spec = button.dataset.pluginSpec;
        if (action === 'rm' && !window.confirm(`卸载 Magpie 插件「${spec}」？`)) return;
        button.disabled = true;
        try {
          await apiFetch('/api/magpie/plugin', { method: 'POST', body: { action, spec } });
          showToast({
            tone: 'success',
            title: action === 'on' ? '插件已启用' : action === 'off' ? '插件已停用' : '插件已卸载',
            text: spec,
            timeout: 2600,
          });
          await loadPlugins();
        } catch (err) {
          button.disabled = false;
          showToast({ tone: 'error', title: '插件操作失败', text: err?.message || '未知错误' });
        }
      });
      magpieRefreshBtn.addEventListener('click', () => {
        loadMagpie();
        loadMagpieQuota();
        if (pluginsSection.open) loadPlugins();
      });
      magpieQuotaRefreshBtn?.addEventListener('click', () => loadMagpieQuota());
      magpieUsageRangeEl?.addEventListener('change', () => loadMagpieQuota());
      magpieLogsBtn?.addEventListener('click', () => openMagpieLogsModal());
      magpieStartBtn.addEventListener('click', async () => {
        magpieStartBtn.disabled = true;
        magpieStartBtn.textContent = '启动中…';
        try {
          const statusInfo = await apiFetch('/api/magpie/start', { method: 'POST', body: {} });
          renderMagpie(statusInfo);
          loadMagpieQuota();
          showToast({ tone: 'success', title: 'Magpie 网关已启动', text: statusInfo.url || '', timeout: 3200 });
        } catch (err) {
          showToast({ tone: 'error', title: '启动 Magpie 失败', text: err?.message || '未知错误' });
          await loadMagpie();
        }
      });
      magpieStopBtn.addEventListener('click', async () => {
        magpieStopBtn.disabled = true;
        try {
          const statusInfo = await apiFetch('/api/magpie/stop', { method: 'POST', body: {} });
          renderMagpie(statusInfo);
          loadMagpieQuota();
          if (statusInfo.external) {
            showToast({
              tone: 'info',
              title: '检测到外部 Magpie 网关',
              text: '不是由 AgentSplit 启动，未停止该进程。',
              timeout: 3200,
            });
          } else {
            showToast({ tone: 'info', title: 'Magpie 网关已停止', timeout: 2600 });
          }
        } catch (err) {
          showToast({ tone: 'error', title: '停止 Magpie 失败', text: err?.message || '未知错误' });
          await loadMagpie();
        }
      });
      magpieManageBtn.addEventListener('click', () => {
        closeModal({ restoreFocus: false, silent: true });
        openMagpieManageModal();
      });
      magpieOpenBtn.addEventListener('click', async () => {
        const target = magpieInfo?.webUrl;
        if (!target) return;
        if (desktop?.openMagpiePanel) {
          try {
            const result = await desktop.openMagpiePanel(target);
            if (result && result.ok === false) {
              showToast({ tone: 'error', title: '无法打开 Magpie 管理界面', text: result.error || '' });
            }
          } catch (err) {
            showToast({ tone: 'error', title: '无法打开 Magpie 管理界面', text: err?.message || '未知错误' });
          }
        } else {
          openExternal(target);
        }
      });
      refreshState();
      loadMagpie();
      loadMagpieQuota();
      clearInterval(magpieAutoRefreshTimer);
      magpieAutoRefreshTimer = setInterval(() => {
        if (!modal.isConnected) return;
        loadMagpie();
        loadMagpieQuota();
      }, 60000);
    },
  });
}

function switchToProjectWorkspace(selected) {
  setProjectPath(selected);
  const panes = activePanes();
  if (panes.length > 0) {
    showToast({
      tone: 'success',
      title: `已切换到工程「${projectNameOf(selected)}」`,
      text: `已显示该工程保存的 ${panes.length} 个窗格；需要新增窗格时点击顶栏「启动 Agent」。`,
      timeout: 3200,
    });
    return;
  }
  openLaunchModal(null, { cwd: selected });
}

function openProjectPickerFromTopbar() {
  openProjectPicker({
    initialPath: state.projectPath || state.defaultCwd || state.home,
    selectLabel: '使用此目录并继续',
    subtitle: '选择本机文件夹或从 GitHub 克隆仓库，确认后切换当前工程。',
    onSelect: (selected) => switchToProjectWorkspace(selected),
  });
}

function worktreePathSuggestion(repoRoot, branch) {
  const clean = String(repoRoot || '').replace(/[\\/]+$/, '');
  if (!clean) return '';
  const sep = state.platform === 'win32' ? '\\' : '/';
  const idx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  const parent = idx > 0 ? clean.slice(0, idx) : idx === 0 ? '' : '.';
  const name = clean.slice(idx + 1) || 'repo';
  const slug =
    String(branch || '')
      .trim()
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '')
      .slice(0, 60) || 'worktree';
  return `${parent || (state.platform === 'win32' ? '' : '/')}${sep}${name}-worktrees${sep}${slug}`;
}

function openWorktreeModal({ repoPath = state.projectPath, onSelect = null } = {}) {
  const baseRepo = String(repoPath || state.projectPath || '').trim();
  if (!baseRepo) {
    showToast({ tone: 'warning', title: '未选择工程', text: '请先选择一个 Git 工程，再管理 Worktree。' });
    return;
  }
  const html = `
    ${modalHeader('Git Worktree 并行工作区', '为同一仓库创建多个独立分支目录，让多个 Agent 并行工作互不覆盖；移除 Worktree 不会删除分支。')}
    <div class="modal-body">
      <div class="detail-list">
        <div class="detail-key">基准仓库</div><div class="detail-val" id="wt-repo">${esc(baseRepo)}</div>
      </div>
      <div class="form-error" id="wt-error" hidden></div>
      <div class="form-label"><span>现有 Worktree</span><span class="hint"><button class="link-btn" type="button" id="wt-refresh">刷新</button></span></div>
      <div class="branch-create-row">
        <select class="text-input" id="wt-parallel-agent" aria-label="并行启动的 Agent 工具"></select>
        <button class="btn btn-mini" type="button" id="wt-parallel-launch" disabled>并行启动选中项</button>
      </div>
      <div class="window-hint" id="wt-parallel-hint">勾选多个 Worktree 后，可在各自目录同时启动独立 Agent 窗格（在当前工作区并排显示、互不切换工程）。</div>
      <div class="wt-list" id="wt-list"><div class="project-empty">正在读取 Worktree…</div></div>
      <div class="form-label"><span>新建 Worktree</span><span class="hint">已存在的本地分支会直接检出；否则基于基准引用新建分支</span></div>
      <label class="form-label" for="wt-branch"><span>分支名</span></label>
      <input class="text-input" id="wt-branch" type="text" placeholder="例如 feat/my-feature" spellcheck="false" autocomplete="off" />
      <label class="form-label" for="wt-base"><span>基准引用（可选）</span><span class="hint">留空基于当前 HEAD；可填分支、远程分支或提交</span></label>
      <input class="text-input" id="wt-base" type="text" placeholder="例如 main、origin/main 或提交哈希" spellcheck="false" autocomplete="off" />
      <label class="form-label" for="wt-target"><span>目标目录（可选）</span><span class="hint">留空使用默认同级目录；必须为绝对路径</span></label>
      <input class="text-input" id="wt-target" type="text" placeholder="留空自动创建到默认目录" spellcheck="false" autocomplete="off" />
      <div class="window-hint" id="wt-target-hint"></div>
    </div>
    <div class="modal-foot">
      <button class="btn btn-ghost" type="button" data-modal-close>关闭</button>
      <button class="btn btn-primary" type="button" id="wt-create" disabled>创建 Worktree 并打开</button>
    </div>`;
  openModal({
    html,
    onMount(modal, close) {
      const repoEl = modal.querySelector('#wt-repo');
      const errorEl = modal.querySelector('#wt-error');
      const listEl = modal.querySelector('#wt-list');
      const refreshBtn = modal.querySelector('#wt-refresh');
      const branchInput = modal.querySelector('#wt-branch');
      const baseInput = modal.querySelector('#wt-base');
      const targetInput = modal.querySelector('#wt-target');
      const targetHintEl = modal.querySelector('#wt-target-hint');
      const createBtn = modal.querySelector('#wt-create');
      const parallelAgentSelect = modal.querySelector('#wt-parallel-agent');
      const parallelBtn = modal.querySelector('#wt-parallel-launch');
      const parallelHintEl = modal.querySelector('#wt-parallel-hint');
      let repo = baseRepo;
      let gitRoot = baseRepo;
      let worktrees = [];
      let loading = false;
      let busy = false;
      let parallelBusy = false;
      let isGitRepo = true;
      const selectedPaths = new Set();

      const availableAgents = [
        { id: 'shell', name: state.shell?.label || 'Shell' },
        ...state.adapters.filter((a) => a.installed).map((a) => ({ id: a.id, name: a.name || a.id })),
      ];
      const preferredAdapterId =
        (availableAgents.find((a) => a.id === 'claude') || availableAgents[1] || availableAgents[0] || { id: 'shell' }).id;
      parallelAgentSelect.innerHTML = availableAgents
        .map((a) => `<option value="${esc(a.id)}" ${a.id === preferredAdapterId ? 'selected' : ''}>${esc(a.name)}</option>`)
        .join('');

      const setError = (message = '') => {
        errorEl.textContent = message;
        errorEl.hidden = !message;
      };
      const syncParallelUi = () => {
        const count = selectedPaths.size;
        const remainingSlots = Math.max(0, state.maxPanes - activePanes().length);
        parallelBtn.disabled = busy || loading || parallelBusy || !isGitRepo || count === 0 || remainingSlots === 0;
        parallelBtn.textContent = parallelBusy ? '正在并行启动…' : count ? `并行启动选中项（${count}）` : '并行启动选中项';
        parallelAgentSelect.disabled = parallelBusy;
        parallelHintEl.textContent = remainingSlots > 0
          ? `剩余窗格容量 ${remainingSlots} 个；勾选多个 Worktree 后可在各自目录同时启动 Agent（在当前工作区并排显示、不切换工程）。`
          : `当前工程已达窗格上限 ${state.maxPanes} 个，请先关闭部分窗格再并行启动。`;
      };
      const updateCreate = () => {
        createBtn.disabled = busy || loading || parallelBusy || !isGitRepo || !branchInput.value.trim();
        createBtn.textContent = busy ? '创建中…' : '创建 Worktree 并打开';
        syncParallelUi();
      };
      const updateTargetHint = () => {
        const suggestion = worktreePathSuggestion(gitRoot, branchInput.value.trim());
        targetHintEl.innerHTML = suggestion
          ? `默认目录：<code>${esc(targetInput.value.trim() || suggestion)}</code>${targetInput.value.trim() ? '（当前使用手动填写路径）' : ''}`
          : '留空时自动创建到仓库同级的 <code>&lt;仓库名&gt;-worktrees/&lt;分支名&gt;</code> 目录。';
      };
      const choose = (target) => {
        close({ restoreFocus: false, silent: true });
        if (typeof onSelect === 'function') onSelect(target);
        else switchToProjectWorkspace(target);
      };
      const renderList = () => {
        const validPaths = new Set(worktrees.filter((wt) => wt.exists !== false).map((wt) => wt.path));
        for (const path of [...selectedPaths]) {
          if (!validPaths.has(path)) selectedPaths.delete(path);
        }
        if (!worktrees.length) {
          listEl.innerHTML = '<div class="project-empty">当前仓库没有可用 Worktree。</div>';
          syncParallelUi();
          return;
        }
        listEl.innerHTML = worktrees
          .map((wt) => {
            const branchText = wt.branch || (wt.bare ? 'bare' : wt.detached ? `detached · ${wt.headShort || '—'}` : wt.headShort || '—');
            const canSelect = wt.exists !== false;
            return `<div class="wt-row ${wt.isCurrent ? 'is-current' : ''}">
              <label class="settings-check" title="选择用于并行启动的 Worktree" style="margin-right:4px;flex:0 0 auto"><input type="checkbox" data-wt-check="${esc(wt.path)}" ${selectedPaths.has(wt.path) ? 'checked' : ''} ${canSelect ? '' : 'disabled'} aria-label="选择 Worktree ${esc(branchText)}" /><span></span></label>
              <div class="wt-main">
                <div class="wt-title">
                  <span class="wt-branch" title="${esc(branchText)}">${esc(branchText)}</span>
                  ${wt.isMain ? '<span class="wt-badge">主工作区</span>' : ''}
                  ${wt.isCurrent ? '<span class="wt-badge is-current">当前</span>' : ''}
                  ${wt.locked ? '<span class="wt-badge is-warn">锁定</span>' : ''}
                  ${wt.prunable ? '<span class="wt-badge is-warn">可清理</span>' : ''}
                </div>
                <div class="wt-path" title="${esc(wt.path)}">${esc(wt.path)}</div>
                <div class="wt-meta">${esc(wt.headShort || '—')}${wt.exists === false ? ' · 目录不存在' : ''}</div>
              </div>
              <div class="wt-actions">
                ${!wt.isCurrent && wt.exists !== false ? `<button class="btn btn-mini" type="button" data-wt-open="${esc(wt.path)}">切换</button>` : ''}
                ${!wt.isMain ? `<button class="btn btn-ghost btn-mini" type="button" data-wt-remove="${esc(wt.path)}">移除</button>` : ''}
              </div>
            </div>`;
          })
          .join('');
        syncParallelUi();
      };
      const launchParallelWorktrees = async () => {
        if (parallelBusy || busy) return;
        const targets = worktrees.filter(
          (wt) => selectedPaths.has(wt.path) && wt.exists !== false && wt.path,
        );
        if (!targets.length) {
          setError('请先勾选至少一个 Worktree');
          return;
        }
        const remainingSlots = state.maxPanes - activePanes().length;
        if (targets.length > remainingSlots) {
          setError(
            `当前工程窗格剩余容量为 ${Math.max(0, remainingSlots)} 个（上限 ${state.maxPanes}），已勾选 ${targets.length} 个；请减少勾选数量或先关闭部分窗格`,
          );
          return;
        }
        setError('');
        parallelBusy = true;
        updateCreate();
        const adapterId = parallelAgentSelect.value || 'shell';
        const agentLabel = parallelAgentSelect.selectedOptions[0]?.textContent || adapterId;
        const baseProject = state.projectPath || gitRoot || repo;
        const created = [];
        const failures = [];
        for (let index = 0; index < targets.length; index += 1) {
          const wt = targets[index];
          const label = wt.branch || projectNameOf(wt.path);
          parallelBtn.textContent = `正在启动 ${index + 1}/${targets.length}…`;
          try {
            const { pane } = await apiFetch('/api/panes', {
              method: 'POST',
              body: {
                adapterId,
                cwd: wt.path,
                projectPath: baseProject,
                title: `${agentLabel} · ${label}`.slice(0, 120),
              },
              timeoutMs: 60000,
            });
            if (pane) {
              created.push(pane);
              if (!state.panes.has(pane.id)) upsertPane(pane);
            }
          } catch (err) {
            failures.push(`${label}：${err?.message || '启动失败'}`);
          }
        }
        parallelBusy = false;
        if (created.length) {
          state.layout = reconcileLayout(state.layout, activePaneIds());
          state.maximizedPaneId = null;
          state.focusedPaneId = created[0].id;
          renderWorkspace();
          focusTerminal(created[0].id);
        }
        // Clear selection only for successfully launched worktrees.
        if (created.length) {
          const succeededPaths = new Set(
            targets
              .filter((wt) => {
                const label = wt.branch || projectNameOf(wt.path);
                return !failures.some((f) => f.startsWith(`${label}：`));
              })
              .map((wt) => wt.path),
          );
          for (const path of succeededPaths) selectedPaths.delete(path);
        }
        if (!modal.isConnected) return;
        renderList();
        updateCreate();
        scheduleSessionsRefresh(300);
        if (!failures.length) {
          showToast({
            tone: 'success',
            title: `已为 ${created.length} 个 Worktree 启动并行窗格`,
            text: created.map((p) => p.title || p.id).join(' · ').slice(0, 140),
            timeout: 4200,
          });
        } else {
          setError(`部分 Worktree 启动失败（成功 ${created.length} 个 / 失败 ${failures.length} 个）：${failures.join('；')}`);
          showToast({
            tone: created.length ? 'warning' : 'error',
            title: `Worktree 并行启动：成功 ${created.length} 个，失败 ${failures.length} 个`,
            text: failures[0] || '',
            timeout: 5200,
          });
        }
      };
      const load = async () => {
        if (loading) return;
        loading = true;
        setError('');
        refreshBtn.disabled = true;
        refreshBtn.textContent = '读取中…';
        updateCreate();
        try {
          const data = await apiFetch(`/api/git/worktrees?path=${encodeURIComponent(repo)}`);
          if (!modal.isConnected) return;
          if (data?.isGit === false) {
            isGitRepo = false;
            worktrees = [];
            listEl.innerHTML = '<div class="project-empty">当前工程不是 Git 仓库，无法使用 Worktree。</div>';
          } else {
            isGitRepo = true;
            gitRoot = data.gitRoot || repo;
            repoEl.textContent = gitRoot;
            worktrees = Array.isArray(data.worktrees) ? data.worktrees : [];
            renderList();
          }
          updateTargetHint();
        } catch (err) {
          if (!modal.isConnected) return;
          worktrees = [];
          listEl.innerHTML = '<div class="project-empty">无法读取 Worktree 列表。</div>';
          setError(err?.message || '读取 Worktree 列表失败');
        } finally {
          loading = false;
          if (modal.isConnected) {
            refreshBtn.disabled = false;
            refreshBtn.textContent = '刷新';
            updateCreate();
          }
        }
      };
      const removeWorktreeFromUi = async (worktreePath, force = false) => {
        const result = await apiFetch('/api/git/worktrees', {
          method: 'DELETE',
          body: { path: repo, worktreePath, force },
        });
        worktrees = Array.isArray(result.worktrees) ? result.worktrees : [];
        renderList();
        showToast({
          tone: 'success',
          title: 'Worktree 已移除',
          text: `${result.removedPath || worktreePath}${result.branch ? `（分支 ${result.branch} 已保留）` : ''}`,
          timeout: 3200,
        });
        scheduleSessionsRefresh(300);
        return true;
      };
      branchInput.addEventListener('input', () => {
        updateCreate();
        updateTargetHint();
      });
      baseInput.addEventListener('input', () => setError(''));
      targetInput.addEventListener('input', () => {
        setError('');
        updateTargetHint();
      });
      refreshBtn.addEventListener('click', () => load());
      parallelBtn.addEventListener('click', launchParallelWorktrees);
      listEl.addEventListener('change', (event) => {
        const checkbox = event.target.closest('[data-wt-check]');
        if (!checkbox) return;
        if (checkbox.checked) selectedPaths.add(checkbox.dataset.wtCheck);
        else selectedPaths.delete(checkbox.dataset.wtCheck);
        syncParallelUi();
      });
      listEl.addEventListener('click', async (event) => {
        const openBtn = event.target.closest('[data-wt-open]');
        if (openBtn) {
          choose(openBtn.dataset.wtOpen);
          return;
        }
        const removeBtn = event.target.closest('[data-wt-remove]');
        if (!removeBtn) return;
        const worktreePath = removeBtn.dataset.wtRemove;
        const target = worktrees.find((wt) => wt.path === worktreePath);
        const label = target?.branch || worktreePath;
        if (!window.confirm(`移除 Worktree「${label}」？\n${worktreePath}\n\n分支会保留；worktree 目录会被删除。`)) return;
        removeBtn.disabled = true;
        setError('');
        try {
          await removeWorktreeFromUi(worktreePath, false);
        } catch (err) {
          if (err?.code === 'WORKTREE_DIRTY') {
            removeBtn.disabled = false;
            const ok = window.confirm(`${err.message}\n\n强制移除会永久删除其中未提交的修改与未跟踪文件，确定继续？`);
            if (!ok) return;
            removeBtn.disabled = true;
            try {
              await removeWorktreeFromUi(worktreePath, true);
            } catch (forceErr) {
              removeBtn.disabled = false;
              setError(forceErr?.message || '移除 Worktree 失败');
            }
          } else {
            removeBtn.disabled = false;
            setError(err?.message || '移除 Worktree 失败');
          }
        }
      });
      createBtn.addEventListener('click', async () => {
        if (busy) return;
        const branch = branchInput.value.trim();
        if (!branch) {
          setError('请填写分支名');
          branchInput.focus();
          return;
        }
        setError('');
        busy = true;
        updateCreate();
        try {
          const result = await apiFetch('/api/git/worktrees', {
            method: 'POST',
            body: {
              path: repo,
              branch,
              base: baseInput.value.trim(),
              targetPath: targetInput.value.trim(),
            },
            timeoutMs: 180000,
          });
          busy = false;
          const createdPath = result?.projectPath || result?.worktree?.path || '';
          if (!createdPath) throw new Error('Worktree 创建成功但服务未返回目录');
          rememberCwd(createdPath);
          showToast({
            tone: 'success',
            title: 'Worktree 已创建',
            text: `${result.branch || branch} · ${createdPath}`,
            timeout: 3600,
          });
          choose(createdPath);
        } catch (err) {
          busy = false;
          if (modal.isConnected) {
            updateCreate();
            setError(err?.message || '创建 Worktree 失败');
          }
        }
      });
      branchInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && !event.isComposing && branchInput.value.trim() && !busy && !loading) {
          event.preventDefault();
          createBtn.click();
        }
      });
      updateCreate();
      updateTargetHint();
      load();
    },
  });
}

function openProjectPicker({ initialPath, onSelect, onCancel, selectLabel = '使用此目录', subtitle = '' } = {}) {
  const startPath = String(initialPath || state.projectPath || state.defaultCwd || state.home || '').trim();
  const sep = state.platform === 'win32' ? '\\' : '/';
  const homeBase = String(state.home || state.defaultCwd || '').replace(/[\\/]+$/, '');
  const defaultCloneDir = homeBase ? `${homeBase}${sep}projects` : 'projects';
  const description = subtitle || '选择本机文件夹，或从 GitHub 克隆仓库。确认后切换当前工程。';
  const html = `
    ${modalHeader('选择工程', description)}
    <div class="modal-body">
      <div class="picker-tabs" role="tablist" aria-label="工程来源">
        <button class="picker-tab is-active" id="picker-tab-local" type="button" role="tab" aria-selected="true" aria-controls="picker-panel-local" data-picker-tab="local">本机目录</button>
        <button class="picker-tab" id="picker-tab-github" type="button" role="tab" aria-selected="false" aria-controls="picker-panel-github" tabindex="-1" data-picker-tab="github">GitHub 仓库</button>
      </div>
      <div class="picker-panel" id="picker-panel-local" role="tabpanel" aria-labelledby="picker-tab-local" data-picker-panel="local">
      <label class="form-label" for="project-path"><span>工程目录</span><span class="hint">输入路径后按 Enter 浏览</span></label>
      <div class="cwd-row">
        <input class="text-input" id="project-path" type="text" value="${esc(startPath)}" spellcheck="false" autocomplete="off" placeholder="例如 D:\\projects\\my-app" />
        <button class="btn" type="button" id="project-native" hidden>系统文件夹…</button>
      </div>
      <div class="project-shortcuts" id="project-shortcuts"></div>
      <div class="form-error" id="project-error" hidden></div>
      <div class="project-columns">
        <div class="project-col">
          <div class="form-label"><span>最近工程</span><span class="hint">点击切换</span></div>
          <div class="project-list" id="project-recent"></div>
          <div class="form-label"><span>发现的 Git 工程</span><span class="hint"><button class="link-btn" type="button" id="project-refresh">重新扫描</button></span></div>
          <div class="project-list" id="project-found"></div>
        </div>
        <div class="project-col">
          <div class="project-head">
            <span class="form-label">目录浏览</span>
            <button class="link-btn" type="button" id="project-up">↑ 上一级</button>
          </div>
          <div class="project-browse-path" id="project-browse-path">…</div>
          <div class="project-dirs" id="project-dirs"></div>
        </div>
      </div>
      </div>
      <div class="picker-panel" id="picker-panel-github" role="tabpanel" aria-labelledby="picker-tab-github" data-picker-panel="github" hidden>
        <label class="form-label" for="gh-repo"><span>仓库地址</span><span class="hint">https://github.com/owner/repo、git@github.com:owner/repo.git 或 owner/repo</span></label>
        <div class="cwd-row">
          <input class="text-input" id="gh-repo" type="text" value="" spellcheck="false" autocomplete="off" placeholder="owner/repo 或 https://github.com/owner/repo" />
          <button class="btn" type="button" id="gh-open-browser" disabled>在 GitHub 打开</button>
        </div>
        <label class="form-label" for="gh-dir"><span>克隆到目录</span><span class="hint">会在该目录下创建 &lt;仓库名&gt; 子文件夹</span></label>
        <input class="text-input" id="gh-dir" type="text" value="${esc(defaultCloneDir)}" spellcheck="false" autocomplete="off" placeholder="${esc(defaultCloneDir)}" />
        <div class="form-error" id="gh-error" hidden></div>
        <div class="form-label"><span>搜索 GitHub 仓库</span><span class="hint">支持名称、owner、language、topic 等语法</span></div>
        <div class="cwd-row">
          <input class="text-input" id="gh-repo-search" type="text" placeholder="例如 cli language:javascript" spellcheck="false" autocomplete="off" />
          <select class="text-input gh-sort-select" id="gh-sort" aria-label="GitHub 仓库搜索排序">
            ${GITHUB_REPO_SORTS.map((item) => `<option value="${esc(item.id)}">${esc(item.label)}</option>`).join('')}
          </select>
          <button class="btn btn-mini" type="button" id="gh-search-btn">搜索</button>
        </div>
        <div class="gh-recommend-row" id="gh-recommend-row" role="group" aria-label="GitHub 主题快捷筛选">
          <span class="window-hint">按主题筛选：</span>
          ${GITHUB_RECOMMENDATION_PRESETS.map((preset) => `<button class="chip-btn" type="button" data-gh-preset="${esc(preset.id)}" title="${esc(preset.hint || preset.query)}">${esc(preset.label)}</button>`).join('')}
        </div>
        <div class="form-error" id="gh-search-error" hidden></div>
        <div class="form-label"><span id="gh-repos-label">我的 GitHub 仓库</span><span class="hint"><button class="link-btn" type="button" id="gh-refresh">重新读取</button><button class="link-btn" type="button" id="gh-show-mine" hidden>返回我的仓库</button></span></div>
        <div class="project-list gh-repo-list" id="gh-repos"></div>
      </div>
    </div>
    <div class="modal-foot">
      <button class="btn btn-ghost" type="button" data-modal-close>取消</button>
      <button class="btn btn-primary" type="button" id="project-confirm" disabled>${esc(selectLabel)}</button>
      <button class="btn btn-primary" type="button" id="gh-clone" hidden>克隆并打开</button>
    </div>`;

  openModal({
    html,
    onClose: () => {
      onCancel?.();
    },
    onMount(modal, closeSelf) {
      const input = modal.querySelector('#project-path');
      const nativeBtn = modal.querySelector('#project-native');
      const shortcutsEl = modal.querySelector('#project-shortcuts');
      const errorEl = modal.querySelector('#project-error');
      const recentEl = modal.querySelector('#project-recent');
      const foundEl = modal.querySelector('#project-found');
      const refreshBtn = modal.querySelector('#project-refresh');
      const browsePathEl = modal.querySelector('#project-browse-path');
      const upBtn = modal.querySelector('#project-up');
      const dirsEl = modal.querySelector('#project-dirs');
      const confirmBtn = modal.querySelector('#project-confirm');
      const tabs = Array.from(modal.querySelectorAll('[data-picker-tab]'));
      const panels = Array.from(modal.querySelectorAll('[data-picker-panel]'));
      const ghRepoInput = modal.querySelector('#gh-repo');
      const ghDirInput = modal.querySelector('#gh-dir');
      const ghOpenBrowserBtn = modal.querySelector('#gh-open-browser');
      const ghErrorEl = modal.querySelector('#gh-error');
      const ghRefreshBtn = modal.querySelector('#gh-refresh');
      const ghShowMineBtn = modal.querySelector('#gh-show-mine');
      const ghReposLabelEl = modal.querySelector('#gh-repos-label');
      const ghSearchInput = modal.querySelector('#gh-repo-search');
      const ghSortEl = modal.querySelector('#gh-sort');
      const ghSearchBtn = modal.querySelector('#gh-search-btn');
      const ghRecommendRow = modal.querySelector('#gh-recommend-row');
      const ghSearchErrorEl = modal.querySelector('#gh-search-error');
      const ghReposEl = modal.querySelector('#gh-repos');
      const ghCloneBtn = modal.querySelector('#gh-clone');

      let selectedPath = startPath;
      let listing = null;
      let projects = Array.isArray(state.discoveredProjects) ? state.discoveredProjects : [];
      let projectsLoading = false;
      let loadSeq = 0;
      let busy = false;
      let activeTab = 'local';
      let ghBusy = false;
      let ghLoading = false;
      let ghLoaded = false;
      let ghMeta = null;
      let ghRepos = [];
      let ghLoadError = '';
      let ghSelectedRepo = '';
      let ghMode = 'mine';
      let ghSearchResults = [];
      let ghSearchLoading = false;
      let ghSearchError = '';
      let ghSearchSeq = 0;
      let ghSearchAbort = null;
      let ghPresetLabel = '';

      const setError = (message = '') => {
        errorEl.textContent = message;
        errorEl.hidden = !message;
      };
      const setGhError = (message = '') => {
        ghErrorEl.textContent = message;
        ghErrorEl.hidden = !message;
      };
      const setGhSearchError = (message = '') => {
        ghSearchErrorEl.textContent = message;
        ghSearchErrorEl.hidden = !message;
      };
      const updateGhButtons = () => {
        const repoValue = ghRepoInput.value.trim();
        ghCloneBtn.disabled = ghBusy || !repoValue;
        ghCloneBtn.textContent = ghBusy ? '克隆中…' : '克隆并打开';
        ghOpenBrowserBtn.disabled = ghBusy || !githubUrlFromInput(repoValue);
      };
      const renderGithubRepos = () => {
        updateGhButtons();
        const searching = ghMode === 'search';
        ghReposLabelEl.textContent = searching
          ? ghPresetLabel
            ? `主题筛选 · ${ghPresetLabel}`
            : 'GitHub 仓库搜索结果'
          : '我的 GitHub 仓库';
        ghRefreshBtn.hidden = searching;
        ghShowMineBtn.hidden = !searching;
        ghRefreshBtn.disabled = ghLoading;
        ghRefreshBtn.textContent = ghLoading ? '读取中…' : '重新读取';
        if (searching && ghSearchLoading) {
          ghReposEl.innerHTML = '<div class="project-empty">正在搜索 GitHub 仓库…</div>';
          return;
        }
        if (!searching && ghLoading) {
          ghReposEl.innerHTML = '<div class="project-empty">正在读取 GitHub 账号下的仓库…</div>';
          return;
        }
        const loadError = searching ? ghSearchError : ghLoadError;
        if (loadError) {
          ghReposEl.innerHTML = `<div class="project-empty">${esc(loadError)}</div>`;
          return;
        }
        const repos = searching ? ghSearchResults : ghRepos;
        if (!repos.length) {
          const emptyText = searching
            ? '没有找到匹配的仓库；可尝试更宽泛的关键词或 GitHub 搜索限定符。'
            : ghMeta?.reason || '账号下没有仓库；也可以直接输入任意公开仓库地址后克隆。';
          ghReposEl.innerHTML = `<div class="project-empty">${esc(emptyText)}</div>`;
          return;
        }
        ghReposEl.innerHTML = repos
          .map(
            (item) => `
          <button class="project-item ${item.fullName === ghSelectedRepo ? 'is-selected' : ''}" type="button" data-gh-repo="${esc(item.fullName)}" title="${esc(item.url || item.fullName)}">
            <span class="project-item-icon is-gh">${GITHUB_SMALL_ICON}</span>
            <span class="project-item-main">
              <span class="project-item-name">${esc(item.name || item.fullName)}${item.private ? '<span class="lock-badge">私有</span>' : ''}<span class="project-item-owner">${esc(item.owner || '')}</span></span>
              <span class="project-item-path">${esc(item.description || item.fullName)}${item.language ? ` · ${esc(item.language)}` : ''}${item.stars ? ` · ★ ${esc(item.stars)}` : ''}</span>
            </span>
          </button>`,
          )
          .join('');
      };
      const loadGithubRepos = async (refresh = false) => {
        if (ghLoading) return;
        ghLoading = true;
        ghLoadError = '';
        renderGithubRepos();
        try {
          const data = await apiFetch(`/api/github/repos${refresh ? '?refresh=1' : ''}`);
          ghLoaded = true;
          ghMeta = data;
          ghRepos = Array.isArray(data.repos) ? data.repos : [];
          if (data.error) ghLoadError = data.error;
        } catch (err) {
          ghLoadError = `读取 GitHub 仓库失败：${err?.message || '未知错误'}`;
        } finally {
          ghLoading = false;
          if (modal.isConnected) renderGithubRepos();
        }
      };
      const searchGithubRepos = async (preset = null) => {
        if (preset && typeof preset === 'object') {
          ghSearchInput.value = preset.query || '';
          if (ghSortEl) ghSortEl.value = normalizeGithubRepoSort(preset.sort || 'stars');
          ghPresetLabel = preset.label || '';
        } else {
          ghPresetLabel = '';
        }
        const query = ghSearchInput.value.trim();
        if (!query) {
          ghSearchSeq += 1;
          if (ghSearchAbort) {
            ghSearchAbort.abort();
            ghSearchAbort = null;
          }
          ghSearchLoading = false;
          setGhSearchError('请输入要搜索的仓库关键词或 GitHub 搜索限定符');
          ghSearchInput.focus();
          return;
        }
        const seq = ++ghSearchSeq;
        if (ghSearchAbort) ghSearchAbort.abort();
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        ghSearchAbort = controller;
        setGhError('');
        setGhSearchError('');
        ghMode = 'search';
        ghSearchLoading = true;
        ghSearchResults = [];
        renderGithubRepos();
        try {
          const sort = normalizeGithubRepoSort(ghSortEl?.value);
          const params = new URLSearchParams({ q: query, limit: '30' });
          if (sort) params.set('sort', sort);
          const data = await apiFetch(
            `/api/github/repos?${params.toString()}`,
            controller ? { signal: controller.signal } : undefined,
          );
          if (seq !== ghSearchSeq) return;
          ghSearchResults = Array.isArray(data.repos) ? data.repos : [];
          if (!data.authenticated && data.reason) ghSearchError = data.reason;
          else if (data.error) ghSearchError = data.error;
        } catch (err) {
          if (seq !== ghSearchSeq || err?.code === 'ABORTED') return;
          ghSearchError = err?.message || '搜索 GitHub 仓库失败';
        } finally {
          if (ghSearchAbort === controller) ghSearchAbort = null;
          if (seq === ghSearchSeq) {
            ghSearchLoading = false;
            if (modal.isConnected) renderGithubRepos();
          }
        }
      };
      const switchTab = (tab, { focusTab = false } = {}) => {
        activeTab = tab === 'github' ? 'github' : 'local';
        for (const item of tabs) {
          const on = item.dataset.pickerTab === activeTab;
          item.classList.toggle('is-active', on);
          item.setAttribute('aria-selected', on ? 'true' : 'false');
          item.tabIndex = on ? 0 : -1;
        }
        for (const panel of panels) panel.hidden = panel.dataset.pickerPanel !== activeTab;
        confirmBtn.hidden = activeTab !== 'local';
        ghCloneBtn.hidden = activeTab !== 'github';
        if (activeTab === 'github') {
          if (!ghLoaded && !ghLoading) loadGithubRepos(false);
          if (!focusTab) ghRepoInput.focus();
        } else if (!focusTab) {
          input.focus();
        }
        if (focusTab) tabs.find((item) => item.dataset.pickerTab === activeTab)?.focus();
      };
      const cloneGithubRepoFromUi = async () => {
        if (ghBusy) return;
        const repoValue = ghRepoInput.value.trim();
        const dirValue = ghDirInput.value.trim();
        if (!repoValue) {
          setGhError('请输入 GitHub 仓库地址或 owner/repo');
          ghRepoInput.focus();
          return;
        }
        if (!dirValue) {
          setGhError('请填写克隆到哪个目录');
          ghDirInput.focus();
          return;
        }
        setGhError('');
        ghBusy = true;
        updateGhButtons();
        try {
          const result = await apiFetch('/api/github/clone', {
            method: 'POST',
            body: { repo: repoValue, dir: dirValue },
            timeoutMs: 240000,
          });
          const clonedPath = result?.project?.path;
          if (!clonedPath) throw new Error('克隆完成但服务未返回工程路径');
          ghBusy = false;
          rememberCwd(clonedPath);
          if (!modal.isConnected) {
            showToast({ tone: 'success', title: '仓库已在后台克隆完成', text: clonedPath, timeout: 3800 });
            return;
          }
          closeSelf({ restoreFocus: false, silent: true });
          showToast({ tone: 'success', title: '仓库已克隆', text: clonedPath, timeout: 3800 });
          onSelect?.(clonedPath);
        } catch (err) {
          ghBusy = false;
          if (!modal.isConnected) {
            showToast({ tone: 'error', title: '后台克隆失败', text: err?.message || '克隆失败' });
            return;
          }
          updateGhButtons();
          const suffix = err?.code === 'TARGET_EXISTS' ? '。可切换到「本机目录」选择已有目录。' : '';
          setGhError(`${err?.message || '克隆失败'}${suffix}`);
        }
      };
      const updateConfirm = () => {
        confirmBtn.disabled = busy || !selectedPath;
        confirmBtn.textContent = busy ? '处理中…' : selectLabel;
      };
      const setBusy = (value) => {
        busy = value;
        updateConfirm();
      };
      const renderShortcuts = () => {
        const shortcuts = listing?.shortcuts || [
          { name: '主目录', path: state.home },
          { name: '默认目录', path: state.defaultCwd },
        ];
        shortcutsEl.innerHTML = shortcuts
          .filter((s) => s.path)
          .map(
            (s) =>
              `<button class="chip-btn" type="button" data-shortcut-path="${esc(s.path)}" title="${esc(s.path)}">${esc(s.name)}</button>`,
          )
          .join('');
      };
      const projectItemHtml = (item, { recent = false } = {}) => `
        <button class="project-item ${item.path === selectedPath ? 'is-selected' : ''}" type="button" data-project-path="${esc(item.path)}" title="${esc(item.path)}">
          <span class="project-item-icon">${FOLDER_SMALL_ICON}</span>
          <span class="project-item-main">
            <span class="project-item-name">${esc(item.name || projectNameOf(item.path))}${recent ? '<span class="recent-badge">最近</span>' : ''}${item.isGit ? '<span class="git-badge">Git</span>' : ''}</span>
            <span class="project-item-path">${esc(item.path)}</span>
          </span>
        </button>`;
      const renderProjects = () => {
        const recentItems = state.recentCwds.map((p) => ({ name: projectNameOf(p), path: p }));
        recentEl.innerHTML = recentItems.length
          ? recentItems.map((item) => projectItemHtml(item, { recent: true })).join('')
          : '<div class="project-empty">暂无最近工程。选择一次后会自动出现在这里。</div>';
        if (projectsLoading) {
          foundEl.innerHTML = '<div class="project-empty">正在扫描主目录与工程根目录…</div>';
        } else if (!projects.length) {
          foundEl.innerHTML = '<div class="project-empty">未发现 Git 工程。可输入路径或从右侧目录浏览选择。</div>';
        } else {
          foundEl.innerHTML = projects
            .map((item) => projectItemHtml({ ...item, name: item.name || projectNameOf(item.path) }))
            .join('');
        }
        refreshBtn.disabled = projectsLoading;
        refreshBtn.textContent = projectsLoading ? '扫描中…' : '重新扫描';
      };
      const renderDirs = () => {
        if (!listing) {
          browsePathEl.textContent = '—';
          upBtn.disabled = true;
          dirsEl.innerHTML = '';
          return;
        }
        browsePathEl.textContent = listing.path;
        browsePathEl.title = listing.path;
        upBtn.disabled = !listing.parent;
        upBtn.dataset.parent = listing.parent || '';
        if (!listing.directories.length) {
          dirsEl.innerHTML = '<div class="project-empty">此目录下没有子文件夹，可直接点击下方按钮使用当前目录。</div>';
        } else {
          dirsEl.innerHTML = listing.directories
            .map(
              (dir) => `
              <button class="dir-row" type="button" data-dir-path="${esc(dir.path)}" title="进入 ${esc(dir.path)}">
                <span class="project-item-icon">${FOLDER_SMALL_ICON}</span>
                <span class="project-item-main"><span class="project-item-name">${esc(dir.name)}${dir.isGit ? '<span class="git-badge">Git</span>' : ''}</span></span>
                <span class="dir-arrow">›</span>
              </button>`,
            )
            .join('');
        }
      };
      const highlightProjects = () => {
        modal.querySelectorAll('.project-item').forEach((el) => el.classList.toggle('is-selected', el.dataset.projectPath === selectedPath));
      };
      const setSelected = (value) => {
        selectedPath = String(value || '').trim();
        input.value = selectedPath;
        highlightProjects();
        updateConfirm();
      };
      const navigateTo = async (target) => {
        const wanted = String(target || '').trim();
        if (!wanted) {
          setError('请输入目录路径');
          return false;
        }
        const seq = ++loadSeq;
        setError('');
        browsePathEl.textContent = '读取中…';
        try {
          const data = await apiFetch(`/api/fs/list?path=${encodeURIComponent(wanted)}`);
          if (seq !== loadSeq) return false;
          listing = data;
          setSelected(data.path);
          renderShortcuts();
          renderDirs();
          return true;
        } catch (err) {
          if (seq !== loadSeq) return false;
          setError(err.message);
          if (!listing) {
            browsePathEl.textContent = '—';
            upBtn.disabled = true;
            dirsEl.innerHTML = '';
          }
          browsePathEl.textContent = listing ? listing.path : '—';
          return false;
        }
      };
      const loadProjects = async (refresh = false) => {
        if (projectsLoading) return;
        projectsLoading = true;
        renderProjects();
        try {
          const data = await apiFetch(`/api/projects${refresh ? '?refresh=1' : ''}`);
          projects = Array.isArray(data.projects) ? data.projects : [];
          state.discoveredProjects = projects;
          state.discoveredAt = Date.now();
        } catch (err) {
          if (refresh) setError(err.message);
        } finally {
          projectsLoading = false;
          renderProjects();
        }
      };
      const confirmSelection = async (overrideTarget = null) => {
        if (busy) return;
        const target = String(typeof overrideTarget === 'string' ? overrideTarget : input.value).trim();
        if (!target) {
          setError('请选择或输入工程目录');
          input.focus();
          return;
        }
        setError('');
        setBusy(true);
        try {
          const data = await apiFetch(`/api/fs/list?path=${encodeURIComponent(target)}`);
          if (!modal.isConnected) return;
          closeSelf({ restoreFocus: false, silent: true });
          onSelect?.(data.path);
        } catch (err) {
          if (!modal.isConnected) return;
          setBusy(false);
          setError(err.message);
        }
      };

      if (window.agentsplitDesktop?.pickDirectory) {
        nativeBtn.hidden = false;
        nativeBtn.addEventListener('click', async () => {
          try {
            const picked = await window.agentsplitDesktop.pickDirectory({
              defaultPath: input.value.trim() || selectedPath || state.projectPath || state.home,
              title: '选择工程文件夹',
            });
            if (!picked || !modal.isConnected) return;
            closeSelf({ restoreFocus: false, silent: true });
            onSelect?.(picked);
          } catch (err) {
            if (modal.isConnected) setError(`系统文件夹选择器不可用：${err?.message || err}`);
          }
        });
      }

      shortcutsEl.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-shortcut-path]');
        if (btn) navigateTo(btn.dataset.shortcutPath);
      });
      recentEl.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-project-path]');
        if (btn) navigateTo(btn.dataset.projectPath);
      });
      recentEl.addEventListener('dblclick', (event) => {
        const btn = event.target.closest('[data-project-path]');
        if (btn) confirmSelection(btn.dataset.projectPath);
      });
      foundEl.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-project-path]');
        if (btn) navigateTo(btn.dataset.projectPath);
      });
      foundEl.addEventListener('dblclick', (event) => {
        const btn = event.target.closest('[data-project-path]');
        if (btn) confirmSelection(btn.dataset.projectPath);
      });
      dirsEl.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-dir-path]');
        if (btn) navigateTo(btn.dataset.dirPath);
      });
      upBtn.addEventListener('click', () => {
        if (upBtn.dataset.parent) navigateTo(upBtn.dataset.parent);
      });
      refreshBtn.addEventListener('click', () => loadProjects(true));
      confirmBtn.addEventListener('click', confirmSelection);
      input.addEventListener('input', () => {
        selectedPath = input.value.trim();
        highlightProjects();
        updateConfirm();
      });
      input.addEventListener('keydown', (event) => {
        if (event.isComposing) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          const wanted = input.value.trim();
          if (listing && wanted && normalizeProjectKey(wanted) === normalizeProjectKey(listing.path)) {
            confirmSelection(wanted);
          } else {
            navigateTo(wanted);
          }
        }
      });
      tabs.forEach((tabBtn, index) => {
        tabBtn.addEventListener('click', () => switchTab(tabBtn.dataset.pickerTab));
        tabBtn.addEventListener('keydown', (event) => {
          let nextIndex = -1;
          if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length;
          else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length;
          else if (event.key === 'Home') nextIndex = 0;
          else if (event.key === 'End') nextIndex = tabs.length - 1;
          if (nextIndex < 0) return;
          event.preventDefault();
          switchTab(tabs[nextIndex].dataset.pickerTab, { focusTab: true });
        });
      });
      ghRepoInput.addEventListener('input', () => {
        ghSelectedRepo = '';
        setGhError('');
        const value = ghRepoInput.value.trim();
        modal.querySelectorAll('[data-gh-repo]').forEach((el) => el.classList.toggle('is-selected', el.dataset.ghRepo === value));
        updateGhButtons();
      });
      ghRepoInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          cloneGithubRepoFromUi();
        }
      });
      ghDirInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          cloneGithubRepoFromUi();
        }
      });
      ghOpenBrowserBtn.addEventListener('click', () => {
        const url = githubUrlFromInput(ghRepoInput.value);
        if (url) openExternal(url);
      });
      ghCloneBtn.addEventListener('click', cloneGithubRepoFromUi);
      ghRefreshBtn.addEventListener('click', () => loadGithubRepos(true));
      ghSearchBtn.addEventListener('click', () => searchGithubRepos());
      ghSearchInput.addEventListener('input', () => {
        ghPresetLabel = '';
      });
      ghSearchInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          searchGithubRepos();
        }
      });
      ghSortEl?.addEventListener('change', () => {
        ghPresetLabel = '';
      });
      ghRecommendRow?.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-gh-preset]');
        if (!btn) return;
        const preset = GITHUB_RECOMMENDATION_PRESETS.find((item) => item.id === btn.dataset.ghPreset);
        if (preset) searchGithubRepos(preset);
      });
      ghShowMineBtn.addEventListener('click', () => {
        ghSearchSeq += 1;
        if (ghSearchAbort) {
          ghSearchAbort.abort();
          ghSearchAbort = null;
        }
        ghSearchLoading = false;
        ghMode = 'mine';
        ghPresetLabel = '';
        ghSearchError = '';
        setGhSearchError('');
        renderGithubRepos();
        if (!ghLoaded && !ghLoading) loadGithubRepos(false);
      });
      ghReposEl.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-gh-repo]');
        if (!btn) return;
        const fullName = btn.dataset.ghRepo;
        ghSelectedRepo = fullName;
        ghRepoInput.value = fullName;
        setGhError('');
        modal.querySelectorAll('[data-gh-repo]').forEach((el) => el.classList.toggle('is-selected', el === btn));
        updateGhButtons();
        ghRepoInput.focus();
      });

      renderProjects();
      renderShortcuts();
      updateConfirm();
      updateGhButtons();
      navigateTo(startPath || state.defaultCwd || state.home);
      loadProjects(false);
    },
  });
}


async function offerEmbitPaneRestart(projectPath) {
  const targetKey = normalizeProjectKey(projectPath);
  const panes = Array.from(state.panes.values()).filter(
    (pane) =>
      (pane.requestedAdapterId === 'embit' || pane.agent?.id === 'embit') &&
      normalizeProjectKey(pane.cwd) === targetKey,
  );
  if (!panes.length) return false;
  showToast({
    tone: 'info',
    title: 'Embit 配置已更新',
    text: `${panes.length} 个运行中的 Embit 窗格需要重启以加载新配置`,
    actionLabel: '重启 Embit 窗格',
    timeout: 9000,
    onAction: async () => {
      for (const pane of panes) {
        if (state.panes.has(pane.id)) await restartPane(pane.id);
      }
      showToast({ tone: 'success', title: 'Embit 窗格已重启', text: '新配置已加载', timeout: 2400 });
    },
  });
  return true;
}


function rememberRecentAgent(agentId) {
  if (!agentId) return;
  state.recentAgents = [agentId, ...state.recentAgents.filter((id) => id !== agentId)].slice(0, 8);
  try {
    localStorage.setItem(RECENT_AGENTS_KEY, JSON.stringify(state.recentAgents));
  } catch {
    // ignore storage failures
  }
}

function toggleFavoriteAgent(agentId) {
  if (!agentId) return;
  const favorites = new Set(state.favoriteAgents);
  if (favorites.has(agentId)) favorites.delete(agentId);
  else favorites.add(agentId);
  state.favoriteAgents = Array.from(favorites).slice(0, 12);
  try {
    localStorage.setItem(FAVORITE_AGENTS_KEY, JSON.stringify(state.favoriteAgents));
  } catch {
    // ignore storage failures
  }
}

function availableShellProfiles() {
  const list = Array.isArray(state.shellProfiles)
    ? state.shellProfiles.filter((profile) => profile && profile.id && profile.available !== false)
    : [];
  if (list.length) return list;
  return [
    {
      id: 'default',
      label: state.shell?.label || 'Shell',
      kind: state.shell?.kind || 'posix',
      command: state.shell?.executable || '',
      available: true,
      isDefault: true,
    },
  ];
}

function shellProfileLabel(profileId) {
  if (!profileId) return '';
  return availableShellProfiles().find((profile) => profile.id === profileId)?.label || profileId;
}

function saveShellProfilePref() {
  try {
    localStorage.setItem(SHELL_PROFILE_KEY, state.lastShellProfileId || 'default');
  } catch {
    // storage may be unavailable
  }
}

function loadLaunchPlacementPref() {
  try {
    return localStorage.getItem(LAUNCH_PLACEMENT_KEY) === 'col' ? 'col' : 'row';
  } catch {
    return 'row';
  }
}

function saveLaunchPlacementPref(value) {
  try {
    localStorage.setItem(LAUNCH_PLACEMENT_KEY, value === 'col' ? 'col' : 'row');
  } catch {
    // storage may be unavailable
  }
}

function openLaunchModal(preselectId, options = {}) {
  if (atPaneLimit()) {
    showToast({ tone: 'warning', title: '已达到窗格上限', text: `最多同时打开 ${state.maxPanes} 个窗格，请先关闭一个窗格。` });
    return;
  }
  const shellTool = {
    id: 'shell',
    name: 'Shell',
    command: state.shell?.label || '系统 Shell',
    glyph: state.shellAdapter?.glyph || '❯',
    color: state.shellAdapter?.color || '#94a3b8',
    installed: true,
    hasManifest: false,
    tagline: `系统 Shell（${state.shell?.label || 'Shell'}）`,
  };
  const installedAdapters = state.adapters.filter((a) => a.installed);
  const missingAdapters = state.adapters.filter((a) => !a.installed);
  const tools = [shellTool, ...installedAdapters, ...missingAdapters];
  let selectedTool = preselectId || 'shell';
  const preferred = tools.find((t) => t.id === selectedTool);
  const unavailablePreset =
    preselectId && preselectId !== 'shell' && (!preferred || !preferred.installed) ? preselectId : '';
  if (!preferred || !preferred.installed) selectedTool = 'shell';
  const focused = state.panes.get(state.focusedPaneId) || null;
  const cwdDefault = options.cwd || state.projectPath || focused?.cwd || state.defaultCwd || '';
  const suggestions = uniqueStrings([state.projectPath, ...state.recentCwds, state.defaultCwd].filter(Boolean)).slice(0, 6);
  let placement =
    options.placement === 'col' ? 'col' : options.placement === 'row' ? 'row' : loadLaunchPlacementPref();
  const shellProfiles = availableShellProfiles();
  let selectedShellProfileId = shellProfiles.some((profile) => profile.id === state.lastShellProfileId)
    ? state.lastShellProfileId
    : shellProfiles[0]?.id || 'default';

  const renderCard = (tool) => {
    const disabled = !tool.installed;
    const cmd = tool.id === 'shell' ? tool.command : tool.command || '';
    const favorite = state.favoriteAgents.includes(tool.id);
    const status = tool.id === 'shell' ? null : agentStatusFor(tool.id);
    const versionLabel = status?.version ? formatAgentVersion(status.version) : '';
    const updateAvailable = Boolean(status?.update?.updateAvailable);
    const latestLabel = status?.update?.latestVersion ? formatAgentVersion(status.update.latestVersion) : '';
    const tooltip = [
      tool.tagline || '',
      status ? `命令：${cmd}` : '',
      status ? `版本：${versionLabel || '未知'}` : '',
      status ? `路径：${status.path || ''}` : '',
      status ? `来源：${agentSourceLabel(status.source)}` : '',
      status ? `更新：${formatAgentUpdateDetail(status)}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    const metaTags = updateAvailable ? `<span class="tool-card-tag is-update">可更新 ${esc(latestLabel)}</span>` : '';
    return `
      <div class="tool-card-wrap">
        <button class="tool-card ${tool.id === selectedTool ? 'is-selected' : ''}" type="button" data-tool-id="${esc(tool.id)}" style="--agent-color:${esc(tool.color)}" ${disabled ? 'disabled' : ''} title="${esc(tooltip)}">
          <span class="tool-card-glyph">${esc(tool.glyph)}</span>
          <span class="tool-card-main">
            <span class="tool-card-title"><span>${esc(tool.name)}</span>${disabled ? '<span class="tool-card-tag is-missing">未安装</span>' : ''}</span>
            <span class="tool-card-cmd">${esc(cmd)}${versionLabel ? ` · ${esc(versionLabel)}` : ''}${status ? ` · ${esc(agentSourceLabel(status.source))}` : ''}</span>
            ${metaTags ? `<span class="tool-card-meta">${metaTags}</span>` : ''}
          </span>
        </button>
        ${tool.installed ? `<button class="tool-fav-btn ${favorite ? 'is-active' : ''}" type="button" data-fav-tool="${esc(tool.id)}" title="${favorite ? '取消收藏' : '收藏到常用'}" aria-label="${favorite ? `取消收藏 ${esc(tool.name)}` : `收藏 ${esc(tool.name)}`}" aria-pressed="${favorite}">${favorite ? '★' : '☆'}</button>` : ''}
      </div>`;
  };

  const html = `
    ${modalHeader('启动智能体 / 终端', '选择本机工具与工作目录。常用工具可收藏，最近使用的会排在前面。')}
    <form class="modal-form" id="launch-form" novalidate>
      <div class="modal-body">
        <div class="form-label">
          <span>选择工具</span>
          <span class="hint">已安装 ${installedAdapters.length} 个 · 当前 ${activePanes().length}/${state.maxPanes} 窗格</span>
        </div>
        <div class="launch-tool-search">
          <input class="text-input" id="launch-tool-search" type="text" placeholder="搜索工具名或命令，例如 claude、codex、shell…" autocomplete="off" spellcheck="false" autofocus />
          <span class="window-hint">点击星标收藏</span>
        </div>
        <div id="launch-tools"></div>
         <details class="more-tools" id="launch-more-tools" hidden>
           <summary id="launch-more-summary">更多内置工具</summary>
           <div class="tool-grid is-secondary" id="launch-tools-more"></div>
         </details>

         <div id="launch-shell-profile-box" hidden>
           <label class="form-label" for="launch-shell-profile"><span>Shell 类型</span><span class="hint">仅对 Shell 窗格生效</span></label>
           <select class="text-input" id="launch-shell-profile">
             ${shellProfiles
               .map(
                 (profile) =>
                   `<option value="${esc(profile.id)}" ${profile.id === selectedShellProfileId ? 'selected' : ''}>${esc(profile.isDefault ? `默认（${profile.label}）` : profile.label)}${profile.command ? ` · ${esc(profile.command)}` : ''}</option>`,
               )
               .join('')}
           </select>
         </div>

         <label class="form-label" for="launch-cwd"><span>工程目录</span><span class="hint" id="launch-cwd-hint">当前工程：${esc(projectNameOf(cwdDefault))}</span></label>
        <div class="cwd-row">
          <input class="text-input" id="launch-cwd" type="text" value="${esc(cwdDefault)}" spellcheck="false" autocomplete="off" placeholder="例如 D:\\projects\\app" />
          <button class="btn" type="button" id="launch-pick-project" title="选择本机工程文件夹">选择工程…</button>
        </div>
        ${
          suggestions.length
            ? `<div class="cwd-suggestions" id="launch-cwd-suggestions">${suggestions
                .map(
                  (cwd) =>
                    `<button class="chip-btn" type="button" data-cwd="${esc(cwd)}" title="${esc(cwd)}">${esc(cwd)}</button>`,
                )
                .join('')}</div>`
            : ''
        }
        <div class="launch-magpie" id="launch-magpie" hidden>
          <label class="form-label" for="launch-magpie-model"><span>Magpie 模型</span><span class="hint" id="launch-magpie-hint"></span></label>
          <select class="text-input" id="launch-magpie-model"></select>
        </div>
        <div class="embit-status" id="launch-agent-status" hidden></div>

        <div class="form-label"><span>打开方式</span><span class="hint">${state.layout ? '相对当前聚焦窗格' : '将创建第一个窗格'}</span></div>
        <div class="segmented" id="launch-placement">
          <button type="button" data-placement="row" class="${placement === 'row' ? 'is-active' : ''}" aria-pressed="${placement === 'row'}">向右分屏</button>
          <button type="button" data-placement="col" class="${placement === 'col' ? 'is-active' : ''}" aria-pressed="${placement === 'col'}">向下分屏</button>
        </div>
        <div class="form-error" id="launch-error" hidden></div>
      </div>
      <div class="modal-foot">
        <button class="btn btn-ghost" type="button" data-modal-close>取消</button>
        <button class="btn btn-primary" type="submit" id="launch-submit">启动</button>
      </div>
    </form>`;

  let agentStatusSeq = 0;
  let agentStatusTimer = null;

  openModal({
    html,
    onMount(modal, close) {
      const form = modal.querySelector('#launch-form');
      const grid = modal.querySelector('#launch-tools');
      const searchInput = modal.querySelector('#launch-tool-search');
      const moreToolsEl = modal.querySelector('#launch-more-tools');
      const moreSummaryEl = modal.querySelector('#launch-more-summary');
      const toolsMoreEl = modal.querySelector('#launch-tools-more');
      const cwdInput = modal.querySelector('#launch-cwd');
      const cwdHintEl = modal.querySelector('#launch-cwd-hint');
      const errorEl = modal.querySelector('#launch-error');
      const submitBtn = modal.querySelector('#launch-submit');
      const suggestionsEl = modal.querySelector('#launch-cwd-suggestions');
      const placementEl = modal.querySelector('#launch-placement');
      const shellProfileBox = modal.querySelector('#launch-shell-profile-box');
      const shellProfileSelect = modal.querySelector('#launch-shell-profile');
      const agentStatusEl = modal.querySelector('#launch-agent-status');
      const magpieBox = modal.querySelector('#launch-magpie');
      const magpieSelect = modal.querySelector('#launch-magpie-model');
      const magpieHint = modal.querySelector('#launch-magpie-hint');
      let launchMagpieInfo = null;
      let launchMagpieSeq = 0;
      if (unavailablePreset) {
        const preferredName = preferred?.name || unavailablePreset;
        errorEl.textContent = preferred
          ? `${preferredName} 当前未安装，已切换为 Shell；请先在 Agent 管理安装或检查 PATH。`
          : `智能体「${preferredName}」当前不可用，已切换为 Shell。`;
        errorEl.hidden = false;
      }
      const isSameWorkspacePath = (target) => {
        const currentProject = state.projectPath || '';
        const value = String(target || '').trim();
        if (!currentProject || !value) return true;
        return (
          normalizeProjectKey(currentProject) === normalizeProjectKey(value) ||
          isPathInsideProjectClient(value, currentProject, state.platform)
        );
      };
      const updateLaunchCwdHint = () => {
        if (!cwdHintEl) return;
        const cwd = cwdInput.value.trim();
        if (!cwd) {
          cwdHintEl.textContent = '将使用当前工程目录';
          return;
        }
        if (!state.projectPath) {
          cwdHintEl.textContent = `新工程：${projectNameOf(cwd)}（启动后设为当前工程）`;
          return;
        }
        if (isSameWorkspacePath(cwd)) {
          cwdHintEl.textContent = `当前工程：${projectNameOf(state.projectPath)}`;
          return;
        }
        cwdHintEl.textContent = `其他目录：${projectNameOf(cwd)}（仍在当前工作区分屏启动，不切换工程）`;
      };
      const renderShellProfileBox = () => {
        if (!shellProfileBox || !shellProfileSelect) return;
        const isShell = selectedTool === 'shell';
        shellProfileBox.hidden = !isShell;
        if (isShell) {
          if (!Array.from(shellProfileSelect.options).some((option) => option.value === selectedShellProfileId)) {
            selectedShellProfileId = shellProfileSelect.options[0]?.value || 'default';
          }
          shellProfileSelect.value = selectedShellProfileId;
        }
      };
      const renderToolCards = () => {
        const query = String(searchInput?.value || '').trim().toLowerCase();
        const matches = (tool) => {
          if (!query) return true;
          const haystack = `${tool.name} ${tool.command || ''} ${tool.tagline || ''} ${tool.id} ${tool.hasManifest ? '状态规则' : ''}`.toLowerCase();
          return haystack.includes(query);
        };
        const installedTools = [shellTool, ...installedAdapters].filter(matches);
        const missingTools = missingAdapters.filter(matches);
        const section = (title, list) =>
          list.length
            ? `<div class="tool-section-label">${esc(title)}</div><div class="tool-grid">${list.map(renderCard).join('')}</div>`
            : '';
        if (query) {
          grid.innerHTML = installedTools.length
            ? `<div class="tool-grid">${installedTools.map(renderCard).join('')}</div>`
            : '<div class="project-empty">没有匹配的已安装工具。试试工具名或命令，例如 claude、codex、shell。</div>';
        } else {
          const favorites = installedTools.filter((tool) => state.favoriteAgents.includes(tool.id));
          const favoriteIds = new Set(favorites.map((tool) => tool.id));
          const recent = state.recentAgents
            .map((id) => installedTools.find((tool) => tool.id === id))
            .filter((tool) => tool && !favoriteIds.has(tool.id));
          const shownIds = new Set([...favorites, ...recent].map((tool) => tool.id));
          const rest = installedTools.filter((tool) => !shownIds.has(tool.id));
          grid.innerHTML = [
            section('收藏', favorites),
            section('最近使用', recent),
            section(favorites.length || recent.length ? '其他工具' : '已安装工具', rest),
          ].join('');
        }
        if (missingTools.length) {
          moreToolsEl.hidden = false;
          moreSummaryEl.textContent = `更多内置工具（${missingTools.length} 个未安装，仅作展示）`;
          toolsMoreEl.innerHTML = missingTools.map(renderCard).join('');
        } else {
          moreToolsEl.hidden = true;
          toolsMoreEl.innerHTML = '';
        }
      };
      const renderLaunchMagpie = () => {
        const magpieId = MAGPIE_AGENT_IDS[selectedTool];
        const status = launchMagpieInfo;
        if (!status?.running || !magpieId) {
          magpieBox.hidden = true;
          return;
        }
        magpieBox.hidden = false;
        const models = Array.isArray(status.models?.ids)
          ? status.models.ids
          : Array.isArray(status.models?.sample)
            ? status.models.sample
            : [];
        const groups = Array.isArray(status.models?.groups) ? status.models.groups : [];
        const ordered = [...groups, ...models.filter((id) => !groups.includes(id))];
        const previous = magpieSelect.value;
        magpieSelect.innerHTML = [
          '<option value="">保持当前配置（不修改）</option>',
          ...ordered.map((id) => `<option value="${esc(id)}">${esc(id)}</option>`),
        ].join('');
        if (previous && ordered.includes(previous)) magpieSelect.value = previous;
        if (!ordered.length) {
          magpieSelect.disabled = true;
          magpieHint.textContent = 'Magpie 暂无可用模型（请先在 Magpie 管理界面添加 provider）';
        } else {
          magpieSelect.disabled = false;
          magpieHint.textContent =
            selectedTool === 'embit'
              ? '选择后写入当前工程 Embit config.toml（base_url 指向 Magpie 网关）；未初始化工程首次启动用该模型初始化'
              : `通过 magpie ${magpieId} <model> 切换该 Agent 默认模型后启动`;
        }
      };
      const loadLaunchMagpie = async () => {
        const seq = ++launchMagpieSeq;
        try {
          const info = await apiFetch('/api/magpie/status');
          if (seq !== launchMagpieSeq || !modal.isConnected) return;
          launchMagpieInfo = info;
          renderLaunchMagpie();
        } catch {
          if (seq !== launchMagpieSeq || !modal.isConnected) return;
          launchMagpieInfo = null;
          renderLaunchMagpie();
        }
      };

      const refreshAgentInsight = () => {
        clearTimeout(agentStatusTimer);
        agentStatusTimer = null;
        const endpoint = AGENT_INSIGHT_ENDPOINTS[selectedTool];
        if (!endpoint) {
          agentStatusEl.hidden = true;
          return;
        }
        const cwd = cwdInput.value.trim();
        if (!cwd) {
          agentStatusEl.hidden = true;
          return;
        }
        const seq = ++agentStatusSeq;
        const toolId = selectedTool;
        agentStatusEl.hidden = false;
        agentStatusEl.dataset.state = 'loading';
        agentStatusEl.innerHTML = '<div class="embit-status-line is-info">正在检查运行环境…</div>';
        apiFetch(`${endpoint}?path=${encodeURIComponent(cwd)}`)
          .then((info) => {
            if (seq !== agentStatusSeq) return;
            if (toolId === 'embit') {
              renderEmbitStatus(agentStatusEl, info, { embitDefault: state.settings?.embitDefault });
            } else {
              renderOmpPiStatus(agentStatusEl, info);
            }
          })
          .catch((err) => {
            if (seq !== agentStatusSeq) return;
            agentStatusEl.hidden = false;
            agentStatusEl.dataset.state = 'warning';
            agentStatusEl.innerHTML = `<div class="embit-status-line is-error">无法读取环境状态：${esc(err?.message || '未知错误')}</div>`;
          });
      };
      const scheduleAgentInsight = () => {
        clearTimeout(agentStatusTimer);
        agentStatusTimer = setTimeout(refreshAgentInsight, 250);
      };

      modal.querySelector('#launch-pick-project').addEventListener('click', () => {
        openProjectPicker({
          initialPath: cwdInput.value.trim() || state.projectPath || state.defaultCwd,
          subtitle: '选择启动器的工作目录；只更新工程目录输入框，不会切换当前工程或隐藏已有终端。',
          onSelect: (selected) => {
            // Only update the launcher target. Switching the workspace here
            // would hide the current terminal before the user clicks Start.
            openLaunchModal(selectedTool, { cwd: selected, placement });
          },
          onCancel: () => {
            openLaunchModal(selectedTool, { cwd: cwdInput.value.trim() || state.projectPath, placement });
          },
        });
      });
      modal.querySelector('#launch-form').addEventListener('click', (event) => {
        const favoriteBtn = event.target.closest('[data-fav-tool]');
        if (favoriteBtn) {
          event.preventDefault();
          event.stopPropagation();
          toggleFavoriteAgent(favoriteBtn.dataset.favTool);
          renderToolCards();
          return;
        }
        const card = event.target.closest('.tool-card');
        if (!card || card.disabled) return;
        selectedTool = card.dataset.toolId;
        modal.querySelectorAll('.tool-card').forEach((el) => el.classList.toggle('is-selected', el === card));
        renderShellProfileBox();
        refreshAgentInsight();
        renderLaunchMagpie();
      });
      shellProfileSelect?.addEventListener('change', () => {
        selectedShellProfileId = shellProfileSelect.value || 'default';
        state.lastShellProfileId = selectedShellProfileId;
        saveShellProfilePref();
      });
      searchInput?.addEventListener('input', renderToolCards);
      searchInput?.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        const firstCard = grid.querySelector('.tool-card:not(:disabled)');
        if (firstCard) firstCard.click();
      });
      cwdInput.addEventListener('input', () => {
        updateLaunchCwdHint();
        if (AGENT_INSIGHT_ENDPOINTS[selectedTool]) scheduleAgentInsight();
      });
      suggestionsEl?.addEventListener('click', (event) => {
        const chip = event.target.closest('[data-cwd]');
        if (!chip) return;
        cwdInput.value = chip.dataset.cwd;
        updateLaunchCwdHint();
        cwdInput.focus();
        if (AGENT_INSIGHT_ENDPOINTS[selectedTool]) scheduleAgentInsight();
      });
      // Enter in a text field must not implicitly submit the launcher. Only
      // the explicit start button (or keyboard activation on it) may spawn.
      form.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' || event.isComposing || event.defaultPrevented) return;
        const target = event.target;
        if (target instanceof HTMLInputElement) event.preventDefault();
      });
      updateLaunchCwdHint();
      renderToolCards();
      renderShellProfileBox();
      refreshAgentInsight();
      loadLaunchMagpie();
      placementEl.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-placement]');
        if (!btn) return;
        placement = btn.dataset.placement === 'col' ? 'col' : 'row';
        saveLaunchPlacementPref(placement);
        placementEl.querySelectorAll('button').forEach((el) => {
          const active = el === btn;
          el.classList.toggle('is-active', active);
          el.setAttribute('aria-pressed', String(active));
        });
      });

      let submitting = false;
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (submitting) return;
        if (atPaneLimit()) {
          errorEl.textContent = `已达 ${state.maxPanes} 个窗格上限，请先关闭一个窗格。`;
          errorEl.hidden = false;
          return;
        }
        const tool = tools.find((t) => t.id === selectedTool);
        if (!tool || !tool.installed) {
          errorEl.textContent = '请选择一个已安装的工具。';
          errorEl.hidden = false;
          return;
        }
        const cwd = cwdInput.value.trim();
        if (!cwd) {
          errorEl.textContent = '请填写工作目录。';
          errorEl.hidden = false;
          cwdInput.focus();
          return;
        }
        errorEl.hidden = true;
        submitting = true;
        submitBtn.disabled = true;
        submitBtn.textContent = '启动中…';
        const targetId = focused?.id && findLeaf(state.layout, focused.id) ? focused.id : rightmostLeaf(state.layout)?.paneId || null;
        const chosenMagpieModel = magpieBox.hidden ? '' : magpieSelect.value;
        const magpieAgentId = MAGPIE_AGENT_IDS[selectedTool] || null;
        let pendingSpawn = null;
        try {
          if (chosenMagpieModel && magpieAgentId && selectedTool !== 'embit') {
            await apiFetch('/api/magpie/select-model', {
              method: 'POST',
              body: { agent: magpieAgentId, model: chosenMagpieModel },
            });
            if (!modal.isConnected) {
              // Cancelled while the model-selection request was in flight.
              return;
            }
          }
          // A launcher opened inside a workspace splits into that workspace
          // even when the selected working directory is outside the project;
          // tmux-style panes keep their own cwd without switching sessions.
          const currentProject = state.projectPath || '';
          const launchProjectPath = currentProject || cwd;
          const paneBody = { adapterId: selectedTool, cwd, projectPath: launchProjectPath };
          if (selectedTool === 'shell') {
            const profileId = shellProfileSelect?.value || selectedShellProfileId || 'default';
            paneBody.shellProfileId = profileId;
            state.lastShellProfileId = profileId;
            saveShellProfilePref();
          }
          if (chosenMagpieModel && selectedTool === 'embit') paneBody.magpieModel = chosenMagpieModel;
          pendingSpawn = beginPendingSpawn({
            targetId,
            dir: placement,
            adapterId: selectedTool,
            // Match the server pane's project ownership even when cwd points
            // outside the current workspace (cross-directory launch).
            projectPath: launchProjectPath,
            focus: false,
            notifyBalance: true,
          });
          const { pane } = await apiFetch('/api/panes', {
            method: 'POST',
            body: paneBody,
          });
          clearPendingSpawn(pendingSpawn);
          rememberRecentAgent(selectedTool);
          if (!state.projectPath) setProjectPath(pane.cwd || cwd);
          if (state.panes.has(pane.id)) upsertPane(pane);
          else insertPane(pane, { targetId, dir: placement, focus: false, notifyBalance: true });
          if (!modal.isConnected) {
            // The launcher was dismissed while the request was in flight:
            // keep the pane without switching focus or closing whichever
            // modal the user opened meanwhile.
            return;
          }
          close({ restoreFocus: false });
          focusPaneById(pane.id, { focusTerminal: true });
          scheduleFitAll();
        } catch (err) {
          if (pendingSpawn) clearPendingSpawn(pendingSpawn);
          submitting = false;
          if (submitBtn.isConnected) {
            submitBtn.disabled = false;
            submitBtn.textContent = '启动';
          }
          if (!modal.isConnected) return;
          errorEl.textContent = err.message;
          errorEl.hidden = false;
        }
      });
    },
    onClose: () => {
      clearTimeout(agentStatusTimer);
    },
  });
}

// ------------------------------------------------------------------ websocket

function startSocket() {
  if (socket) return;
  if (state.wsState === 'open') return;
  const client = new SocketClient({
    onOpen: () => {
      // Wait for `hello` before attaching.
    },
    onMessage: (message) => handleSocketMessage(message),
    onClose: () => {
      clearOutputResync();
      if (state.presenceCount > 0 || state.presence?.clients?.length || state.presence?.activeInputs?.length) {
        state.presence = { clients: [], activeInputs: [] };
        updatePresenceUI();
      }
      if (state.hadOpen && !reconnectToastShown) {
        reconnectToastShown = true;
        showToast({ tone: 'warning', title: '与本地服务的连接已断开', text: '正在自动重连；窗格进程仍在服务端运行。', timeout: 3500 });
      }
    },
    onStateChange: (wsState) => {
      state.wsState = wsState;
      updateConnPill();
    },
  });
  socket = client;
  client.connect();
}

function sendAttach() {
  if (!socket) return;
  const seqs = {};
  for (const [paneId, seq] of state.lastSeq) seqs[paneId] = seq;
  socket.send({ type: 'attach', seqs });
}

function requestPaneReplay(paneIds) {
  if (!socket || state.wsState !== 'open' || !Array.isArray(paneIds) || !paneIds.length) return false;
  const seqs = {};
  for (const [paneId, seq] of state.lastSeq) seqs[paneId] = seq;
  for (const paneId of paneIds) seqs[paneId] = -1;
  try {
    socket.send({ type: 'attach', seqs });
    return true;
  } catch {
    return false;
  }
}

function handleSocketMessage(message) {
  if (!message || typeof message !== 'object') return;
  switch (message.type) {
    case 'hello': {
      state.clientId = typeof message.clientId === 'string' ? message.clientId : state.clientId;
      const serverChanged = Boolean(state.serverId && message.serverId !== state.serverId);
      if (serverChanged) {
        resetForNewServer();
        showToast({ tone: 'info', title: '本地服务已重启', text: '已重新连接新的服务实例并恢复窗格布局。', timeout: 4000 });
        refreshAgentStatus({ silent: true });
      }
      state.serverId = message.serverId || state.serverId;
      if (message.maxPanes) state.maxPanes = message.maxPanes;
      state.hadOpen = true;
      reconnectToastShown = false;
      applySnapshot(message.panes || []);
      sendAttach();
      flushAllPendingInput();
      requestAnimationFrame(() => fitAll({ forceResize: true }));
      scheduleSessionsRefresh(300);
      break;
    }
    case 'presence': {
      const previous = state.presenceCount;
      state.presence = {
        clients: Array.isArray(message.clients) ? message.clients : [],
        activeInputs: Array.isArray(message.activeInputs) ? message.activeInputs : [],
      };
      updatePresenceUI();
      if (previous <= 1 && state.presenceCount > 1) {
        showToast({
          tone: 'warning',
          title: '多个客户端正在连接同一服务',
          text: `当前有 ${state.presenceCount} 个客户端；对同一窗格同时输入会相互影响，窗格标题会显示「协作中」。`,
          timeout: 4200,
        });
      }
      break;
    }
    case 'sync': {
      clearOutputResync();
      applySnapshot(message.panes || []);
      scheduleSessionsRefresh(300);
      break;
    }
    case 'replay': {
      if (!message.paneId) break;
      const view = state.terminal.get(message.paneId);
      if (view?.term) {
        applyReplayToView(view, message);
      } else {
        const meta = state.panes.get(message.paneId);
        if (meta && !paneBelongsToProject(meta)) state.suspendedOutputPanes.add(message.paneId);
        else state.pendingReplay.set(message.paneId, message);
        if (Number.isFinite(message.seq)) {
          const prev = state.lastSeq.get(message.paneId);
          state.lastSeq.set(message.paneId, Math.max(Number.isFinite(prev) ? prev : -1, message.seq));
        }
      }
      break;
    }
    case 'output': {
      if (!message.paneId || typeof message.data !== 'string') break;
      if (state.outputResyncInProgress) break;
      if (Number.isFinite(message.seq)) {
        const prev = state.lastSeq.get(message.paneId);
        state.lastSeq.set(message.paneId, Math.max(Number.isFinite(prev) ? prev : -1, message.seq));
      }
      const view = state.terminal.get(message.paneId);
      if (view?.term) {
        queueTerminalOutput(view, message.data);
      } else {
        const meta = state.panes.get(message.paneId);
        if (meta && !paneBelongsToProject(meta)) state.suspendedOutputPanes.add(message.paneId);
        else state.pendingData.append(message.paneId, message.data);
      }
      break;
    }
    case 'pane': {
      if (message.pane?.id) {
        upsertPane(message.pane);
        scheduleSessionsRefresh(400);
      }
      break;
    }
    case 'clipboard-write': {
      queueOsc52Write(message);
      break;
    }
    case 'clipboard-read': {
      queueOsc52Read(message);
      break;
    }
    case 'pane-removed': {
      if (message.paneId) {
        removePaneLocally(message.paneId);
        scheduleSessionsRefresh(300);
      }
      break;
    }
    case 'pane-reset': {
      if (!message.paneId) break;
      const view = state.terminal.get(message.paneId);
      clearPendingForPane(message.paneId);
      if (view?.term) {
        queueTerminalReset(view);
        view.recordDirty = true;
      }
      scheduleSessionsRefresh(350);
      break;
    }
    case 'input-rejected': {
      if (message.paneId) {
        markPendingPaneRejected(message.paneId);
        if (message.locked) {
          showToast({ tone: 'warning', title: '窗格输入已锁定', text: '输入被拒绝，请先解锁该窗格', timeout: 1800 });
        }
      }
      break;
    }
    case 'error': {
      if (message.error) showToast({ tone: 'error', title: '终端服务报错', text: message.error });
      break;
    }
    default:
      break;
  }
}

// ------------------------------------------------------------------ boot

function setBootLoading() {
  els.bootOverlay.hidden = false;
  els.bootCard.classList.remove('is-error');
  els.bootTitle.textContent = '正在启动 AgentSplit';
  els.bootMessage.textContent = '连接本地终端服务…';
  els.bootAuth.hidden = true;
  els.bootRetryBtn.hidden = true;
}

function showBootError(message, { auth = false, retry = false } = {}) {
  els.bootOverlay.hidden = false;
  els.bootCard.classList.add('is-error');
  els.bootTitle.textContent = auth ? '需要访问令牌' : '无法连接本地服务';
  els.bootMessage.textContent = message;
  els.bootAuth.hidden = !auth;
  els.bootRetryBtn.hidden = !retry && !auth;
  els.bootRetryBtn.textContent = auth ? '使用令牌重新连接' : '重试连接';
  if (auth) {
    setTimeout(() => {
      try {
        els.bootTokenInput.focus();
      } catch {
        // ignore
      }
    }, 0);
  }
}

function hideBootOverlay() {
  els.bootOverlay.hidden = true;
}

function applyInitialState(data) {
  state.serverId = data.serverId || null;
  state.version = data.version || '';
  state.platform = data.platform || '';
  state.defaultCwd = data.defaultCwd || '';
  state.home = data.home || '';
  if (!state.projectPath) state.projectPath = state.defaultCwd || state.home || '';
  state.configDir = data.configDir || '';
  state.maxPanes = Number(data.maxPanes) || 6;
  state.shell = data.shell || state.shell;
  state.shellAdapter = data.shellAdapter || state.shellAdapter;
  state.shellProfiles = Array.isArray(data.shellProfiles) ? data.shellProfiles : [];
  if (state.shellProfiles.length && !state.shellProfiles.some((profile) => profile.id === state.lastShellProfileId)) {
    state.lastShellProfileId = 'default';
    saveShellProfilePref();
  }
  applyRuntimeAdapters(data.adapters, { render: false });
  for (const pane of data.panes || []) {
    state.panes.set(pane.id, pane);
    state.prevStatus.set(pane.id, pane.status);
  }
  els.app.classList.toggle('sidebar-hidden', !state.sidebarOpen);
  applySidebarA11y();
  applyUiTheme();
  updateShortcutHints();
  applySnapshot(data.panes || [], { initial: true });
}

async function connectAndStart() {
  setBootLoading();
  try {
    const settingsReady = loadSettings();
    const snippetsReady = loadSnippets();
    const data = await apiFetch('/api/state');
    // localStorage is keyed by the daemon's random port, so a daemon restart
    // (update/reboot) starts on a fresh origin. Recover the last active
    // project and recent projects from the server so restored panes stay
    // visible instead of falling back to the home directory.
    let serverPrefs = null;
    try {
      const prefsData = await apiFetch('/api/client-prefs');
      serverPrefs = prefsData?.prefs || null;
    } catch {
      serverPrefs = null;
    }
    if (serverPrefs) {
      if (!state.projectPath && serverPrefs.projectPath) state.projectPath = serverPrefs.projectPath;
      if (!state.recentCwds.length && Array.isArray(serverPrefs.recentCwds)) {
        state.recentCwds = uniqueStrings(serverPrefs.recentCwds.filter((item) => typeof item === 'string')).slice(0, 8);
      }
    }
    if (!state.projectPath || !state.recentCwds.length) {
      try {
        const workspacesData = await apiFetch('/api/projects/workspaces');
        const ordered = (Array.isArray(workspacesData?.workspaces) ? workspacesData.workspaces : [])
          .filter((item) => item && typeof item.path === 'string' && item.path.trim())
          .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
        if (!state.projectPath && ordered.length) state.projectPath = ordered[0].path;
        if (!state.recentCwds.length) {
          state.recentCwds = uniqueStrings(ordered.map((item) => item.path)).slice(0, 8);
        }
      } catch {
        // fall back to the default working directory
      }
    }
    applyInitialState(data);
    syncResponsiveSidebar();
    await Promise.all([settingsReady, snippetsReady]);
    refreshUpdateStatus();
    if (!listenersBound) {
      bindGlobalListeners();
      listenersBound = true;
    }
    hideBootOverlay();
    state.ready = true;
    applyProjectFilesOpen();
    await hydrateProjectWorkspace(state.projectPath);
    savePrefsNow();
    syncTrayState();
    resetProjectFiles();
    maybeApplyBoundProfile(state.projectPath);
    startSocket();
    startResourcePolling();
    startSessionsPolling();
    refreshProjectSessions({ force: true });
    refreshGithubNotifications();
    initAgentVersions();
    setTimeout(maybeShowOnboarding, 0);
  } catch (err) {
    if (err.status === 401 || err.code === 'UNAUTHORIZED') {
      showBootError('本地服务要求访问令牌。请粘贴启动日志或地址中的 token。', { auth: true });
    } else {
      showBootError(`${err.message}。请确认 AgentSplit 服务仍在运行后重试。`, { retry: true });
    }
  }
}

function bindGlobalListeners() {
  els.sidebarToggle.addEventListener('click', toggleSidebar);
  els.statusSummary.addEventListener('click', () => {
    closeNarrowSidebarDrawer({ restoreFocus: false });
    attention.open(currentWorkbench());
  });
  els.sidebarDrawerClose?.addEventListener('click', () => closeNarrowSidebarDrawer());
  els.railSettingsBtn?.addEventListener('click', () => openSettingsModal({}));
  for (const btn of document.querySelectorAll('[data-rail-section]')) {
    btn.addEventListener('click', () => jumpToRailSection(btn.dataset.railSection));
  }
  const sidebarScroll = document.querySelector('.sidebar-scroll');
  let railScrollFrame = 0;
  sidebarScroll?.addEventListener(
    'scroll',
    () => {
      if (railScrollFrame) return;
      railScrollFrame = requestAnimationFrame(() => {
        railScrollFrame = 0;
        syncRailSectionFromScroll();
      });
    },
    { passive: true },
  );
  const sidebarMedia = window.matchMedia('(max-width: 860px)');
  const onSidebarMediaChange = () => syncResponsiveSidebar();
  if (typeof sidebarMedia.addEventListener === 'function') sidebarMedia.addEventListener('change', onSidebarMediaChange);
  else sidebarMedia.addListener?.(onSidebarMediaChange);
  const darkSchemeMedia = window.matchMedia('(prefers-color-scheme: dark)');
  const onDarkSchemeChange = () => {
    if (normalizeUiTheme(state.settings?.uiTheme) !== 'system') return;
    const prevEffective = effectiveTerminalThemeId();
    applyUiTheme();
    if (state.settings?.terminalThemeFollowUi && prevEffective !== effectiveTerminalThemeId()) {
      applyTerminalOptions({ themeChanged: true });
    }
  };
  if (typeof darkSchemeMedia.addEventListener === 'function') darkSchemeMedia.addEventListener('change', onDarkSchemeChange);
  else darkSchemeMedia.addListener?.(onDarkSchemeChange);
  const resizer = els.sidebarResizer || document.getElementById('sidebar-resizer');
  if (resizer) {
    resizer.addEventListener('pointerdown', (event) => {
      if (!state.sidebarOpen || event.button !== 0) return;
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = els.sidebar?.getBoundingClientRect().width || state.sidebarWidth;
      try {
        resizer.setPointerCapture(event.pointerId);
      } catch {
        // ignore capture failures
      }
      document.body.classList.add('is-resizing', 'is-resizing-sidebar');
      const onMove = (moveEvent) => {
        const next = Math.max(220, Math.min(480, Math.round(startWidth + moveEvent.clientX - startX)));
        state.sidebarWidth = next;
        applySidebarWidth();
        scheduleFitAll();
      };
      const finish = () => {
        resizer.removeEventListener('pointermove', onMove);
        resizer.removeEventListener('pointerup', finish);
        resizer.removeEventListener('pointercancel', finish);
        try {
          resizer.releasePointerCapture(event.pointerId);
        } catch {
          // ignore
        }
        document.body.classList.remove('is-resizing', 'is-resizing-sidebar');
        savePrefsDebounced();
        fitAll();
      };
      resizer.addEventListener('pointermove', onMove);
      resizer.addEventListener('pointerup', finish);
      resizer.addEventListener('pointercancel', finish);
    });
    const setSidebarWidth = (next) => {
      state.sidebarWidth = Math.max(220, Math.min(480, Math.round(next)));
      applySidebarWidth();
      savePrefsDebounced();
      scheduleFitAll();
      setTimeout(() => fitAll(), 80);
    };
    resizer.addEventListener('dblclick', () => {
      setSidebarWidth(252);
    });
    resizer.addEventListener('keydown', (event) => {
      if (!state.sidebarOpen || event.isComposing) return;
      let next = null;
      if (event.key === 'ArrowLeft') next = state.sidebarWidth - (event.shiftKey ? 48 : 12);
      else if (event.key === 'ArrowRight') next = state.sidebarWidth + (event.shiftKey ? 48 : 12);
      else if (event.key === 'Home') next = 220;
      else if (event.key === 'End') next = 480;
      else if (event.key === 'Enter') next = 252;
      if (next == null) return;
      event.preventDefault();
      event.stopPropagation();
      setSidebarWidth(next);
    });
  }
  els.projectChip.addEventListener('click', openProjectPickerFromTopbar);
  els.sessionsRefreshBtn?.addEventListener('click', () => refreshProjectSessions({ force: true }));
  els.sessionsDiagnosticsBtn?.addEventListener('click', openSessionsDiagnosticsModal);
  els.newPaneBtn.addEventListener('click', () => openLaunchModal());
  els.emptyNewBtn.addEventListener('click', () => openLaunchModal());
  document.getElementById('rail-tools-btn')?.addEventListener('click', () => openLaunchModal());
  document.getElementById('sidebar-tools-link')?.addEventListener('click', () => openLaunchModal());
  els.emptyPickBtn?.addEventListener('click', openProjectPickerFromTopbar);
  els.emptyGuideBtn?.addEventListener('click', () => showOnboardingModal({ force: true }));
  els.helpBtn.addEventListener('click', openHelpModal);
  els.commandBtn?.addEventListener('click', openCommandPalette);
  els.paneMenuBtn?.addEventListener('click', (event) => {
    event.stopPropagation();
    if (els.appMenu && !els.appMenu.hidden && els.appMenu.dataset.menu === 'pane') closeAppMenu();
    else openPaneMenu(els.paneMenuBtn);
  });
  els.appMenuBtn?.addEventListener('click', (event) => {
    event.stopPropagation();
    if (els.appMenu && !els.appMenu.hidden && els.appMenu.dataset.menu === 'more') closeAppMenu();
    else openMoreMenu(els.appMenuBtn);
  });
  els.appMenu?.addEventListener('click', (event) => {
    const item = event.target.closest('[data-app-action]');
    if (!item || item.disabled) return;
    const action = item.dataset.appAction;
    closeAppMenu();
    handleAppMenuAction(action);
  });
  els.appMenu?.addEventListener('keydown', (event) => handleMenuKeydown(event, els.appMenu, closeAppMenu));
  els.contextMenu?.addEventListener('keydown', (event) => handleMenuKeydown(event, els.contextMenu, closeContextMenu));
  setInterval(() => {
    if (!document.hidden) refreshGithubNotifications();
  }, 90000);
  window.agentsplitDesktop?.onWindowStateChanged?.((snapshot) => {
    windowModalSync?.(snapshot);
  });
  window.agentsplitDesktop?.onUpdateStatus?.((info) => applyUpdateStatus(info));
  window.agentsplitDesktop?.onNotificationClick?.((payload = {}) => {
    const paneId = typeof payload?.paneId === 'string' ? payload.paneId : '';
    if (!paneId) return;
    focusPaneById(paneId, { focusTerminal: true });
  });
  window.agentsplitDesktop?.onTrayAction?.((action, payload = {}) => {
    if (action === 'new-pane') openLaunchModal();
    else if (action === 'command-palette') openCommandPalette();
    else if (action === 'pick-project') openProjectPickerFromTopbar();
    else if (action === 'settings') openSettingsModal();
    else if (action === 'settings-update') openSettingsModal({ checkUpdate: true });
    else if (action === 'magpie-manage') openMagpieManageModal();
    else if (action === 'switch-project' && payload?.path) {
      setProjectPath(payload.path);
      refreshProjectSessions({ force: true });
      showToast({ tone: 'success', title: '已切换工程', text: payload.path, timeout: 2400 });
    }
  });
  document.addEventListener('fullscreenchange', () => {
    if (!desktopWindowApi()) windowModalSync?.(browserWindowSnapshot());
  });
  els.broadcastScopeBtn?.addEventListener('click', openBroadcastModal);
  els.broadcastStop?.addEventListener('click', () => toggleBroadcast(false));

  els.filesToggle?.addEventListener('click', () => setProjectFilesOpen(!state.projectFilesOpen));
  els.filesRefreshBtn?.addEventListener('click', () => {
    setProjectFilesOpen(true);
    resetProjectFiles();
  });
  els.projectSearchInput?.addEventListener('input', scheduleProjectSearch);
  const updateProjectSearchFilters = () => {
    const pf = state.projectFiles;
    pf.searchCaseSensitive = Boolean(els.projectSearchCase?.checked);
    pf.searchRegex = Boolean(els.projectSearchRegex?.checked);
    pf.searchInclude = String(els.projectSearchInclude?.value || '');
    pf.searchExclude = String(els.projectSearchExclude?.value || '');
    pf.searchType = String(els.projectSearchType?.value || '');
    savePrefsDebounced();
    scheduleProjectSearch();
  };
  els.projectSearchCase?.addEventListener('change', updateProjectSearchFilters);
  els.projectSearchRegex?.addEventListener('change', updateProjectSearchFilters);
  els.projectSearchInclude?.addEventListener('input', updateProjectSearchFilters);
  els.projectSearchExclude?.addEventListener('input', updateProjectSearchFilters);
  els.projectSearchType?.addEventListener('input', updateProjectSearchFilters);
  els.projectSearchInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      els.projectSearchInput.value = '';
      scheduleProjectSearch();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      clearTimeout(projectSearchTimer);
      const query = els.projectSearchInput.value.trim();
      if (query) {
        state.projectFiles.searchSeq++;
        const seq = state.projectFiles.searchSeq;
        state.projectFiles.searchQuery = query;
        state.projectFiles.searchLoading = true;
        renderProjectFiles();
        runProjectSearch(query, seq);
      }
    }
  });
  els.projectTree?.addEventListener('contextmenu', (event) => {
    const row = event.target.closest('[data-tree-dir], [data-tree-file], [data-file-open]');
    if (!row) return;
    event.preventDefault();
    if (row.dataset.treeDir !== undefined) {
      openFileTreeContextMenu({ path: row.dataset.treeDir, isDir: true, line: null }, event.clientX, event.clientY);
    } else if (row.dataset.treeFile !== undefined) {
      openFileTreeContextMenu({ path: row.dataset.treeFile, isDir: false, line: null }, event.clientX, event.clientY);
    } else {
      openFileTreeContextMenu(
        { path: row.dataset.fileOpen, isDir: false, line: Number(row.dataset.fileLine) || null },
        event.clientX,
        event.clientY,
      );
    }
  });
  els.projectTree?.addEventListener('click', (event) => {
    const dirBtn = event.target.closest('[data-tree-dir]');
    if (dirBtn) {
      const dirPath = dirBtn.dataset.treeDir;
      const pf = state.projectFiles;
      if (pf.expanded.has(dirPath)) {
        pf.expanded.delete(dirPath);
        const prefix = `${dirPath}/`;
        for (const key of Array.from(pf.expanded)) {
          if (key.startsWith(prefix)) pf.expanded.delete(key);
        }
        for (const map of [pf.children, pf.truncated, pf.dirErrors]) {
          for (const key of Array.from(map.keys())) {
            if (key === dirPath || key.startsWith(prefix)) map.delete(key);
          }
        }
      } else {
        pf.expanded.add(dirPath);
        if (!pf.children.has(dirPath)) fetchProjectTreeDir(dirPath);
      }
      renderProjectFiles();
      return;
    }
    const moreBtn = event.target.closest('[data-project-search-more]');
    if (moreBtn) {
      const pf = state.projectFiles;
      if (pf.searchLoadingMore || pf.searchLoading || !pf.searchQuery) return;
      pf.searchLoadingMore = true;
      renderProjectFiles();
      runProjectSearch(pf.searchQuery, pf.searchSeq, { append: true });
      return;
    }
    const searchSendBtn = event.target.closest('[data-search-send]');
    if (searchSendBtn) {
      const item = state.projectFiles.searchResults[Number(searchSendBtn.dataset.searchSend)];
      if (item) sendSearchResultToAgent(item);
      return;
    }
    const insertBtn = event.target.closest('[data-tree-insert], [data-file-insert]');
    if (insertBtn) {
      insertProjectFileIntoTerminal(
        insertBtn.dataset.treeInsert || insertBtn.dataset.fileInsert,
        Number(insertBtn.dataset.fileInsertLine) || null,
      );
      return;
    }
    const fileBtn = event.target.closest('[data-tree-file]');
    if (fileBtn) {
      openProjectFile(fileBtn.dataset.treeFile, 1);
      return;
    }
    const resultBtn = event.target.closest('[data-file-open]');
    if (resultBtn) openProjectFile(resultBtn.dataset.fileOpen, Number(resultBtn.dataset.fileLine) || 1);
  });
  els.sidebar.addEventListener('click', (event) => {
    const maxBtn = event.target.closest('[data-pane-maximize]');
    if (maxBtn && els.sidebar.contains(maxBtn)) {
      event.preventDefault();
      event.stopPropagation();
      const paneId = maxBtn.dataset.paneMaximize;
      if (paneId && state.panes.has(paneId)) toggleMaximize(paneId);
      return;
    }
    const paneBtn = event.target.closest('.agent-row');
    if (paneBtn) {
      const paneId = paneBtn.dataset.paneId;
      if (!paneId || !state.panes.has(paneId)) return;
      if (state.maximizedPaneId && state.maximizedPaneId !== paneId) {
        // Switching from the sidebar keeps the maximized layout and moves it
        // to the clicked pane instead of restoring the whole split grid.
        state.maximizedPaneId = paneId;
        setFocus(paneId, { focusTerminal: true });
        applyMaximizedClasses();
        updateAllPaneUI();
        renderSidebar();
        scheduleFitAll();
        setTimeout(() => fitAll(), 80);
        return;
      }
      setFocus(paneId, { focusTerminal: true });
      return;
    }
    const toolBtn = event.target.closest('.tool-row');
    if (toolBtn) {
      if (toolBtn.disabled) return;
      openLaunchModal(toolBtn.dataset.toolId);
    }
  });
  els.sidebar.addEventListener('keydown', (event) => {
    if (event.target.closest('[data-pane-maximize], .tool-row')) return;
    const paneBtn = event.target.closest('.agent-row');
    if (!paneBtn || paneBtn !== event.target) return;
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    paneBtn.click();
  });

  els.projectSessions.addEventListener('click', (event) => {
    const diagnosticsBtn = event.target.closest('[data-session-diagnostics]');
    if (diagnosticsBtn) {
      openSessionsDiagnosticsModal();
      return;
    }
    const row = event.target.closest('.session-row');
    if (!row) return;
    const session = visibleProjectSessions().find((item) => sessionKey(item) === row.dataset.sessionKey);
    if (!session) return;
    if (session.source === 'pane') {
      if (!focusPaneById(session.paneId, { focusTerminal: true })) scheduleSessionsRefresh(100);
    } else {
      openExternalSessionModal(session);
    }
  });

  els.modalRoot.addEventListener('mousedown', (event) => {
    if (event.target.classList.contains('modal-backdrop')) closeModal();
  });
  els.modalRoot.addEventListener('click', (event) => {
    if (event.target.closest('[data-modal-close]')) {
      closeModal();
      return;
    }
    const ext = event.target.closest('[data-external]');
    if (ext) {
      event.preventDefault();
      openExternal(ext.dataset.external);
    }
  });

  els.contextMenu.addEventListener('click', (event) => {
    const fileItem = event.target.closest('[data-file-menu-action]');
    if (fileItem && !fileItem.disabled) {
      const target = state.contextMenuFileTarget;
      closeContextMenu();
      Promise.resolve(handleFileMenuAction(fileItem.dataset.fileMenuAction, target)).catch((err) => {
        showToast({ tone: 'error', title: '文件操作失败', text: err?.message || '未知错误' });
      });
      return;
    }
    const item = event.target.closest('[data-menu-action]');
    if (!item || item.disabled) return;
    handleContextMenuAction(item.dataset.menuAction);
  });
  document.addEventListener(
    'pointerdown',
    (event) => {
      if (els.contextMenu && !els.contextMenu.hidden && !event.target.closest('#context-menu')) {
        closeContextMenu();
      }
      if (
        els.appMenu &&
        !els.appMenu.hidden &&
        !event.target.closest('#app-menu') &&
        !event.target.closest('#pane-menu-btn') &&
        !event.target.closest('#app-menu-btn')
      ) {
        closeAppMenu();
      }
      if (
        narrowSidebarAutoHidden &&
        state.sidebarOpen &&
        event.target instanceof Element &&
        !event.target.closest('.sidebar') &&
        !event.target.closest('#sidebar-toggle') &&
        !event.target.closest('#sidebar-resizer') &&
        !event.target.closest('.modal-backdrop')
      ) {
        closeNarrowSidebarDrawer({ restoreFocus: false });
      }
    },
    true,
  );

  window.addEventListener('dragover', (event) => {
    if (eventHasFiles(event)) event.preventDefault();
  });
  window.addEventListener('drop', (event) => {
    if (eventHasFiles(event)) event.preventDefault();
  });
  window.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.defaultPrevented) return;
    if (event.key === 'Tab' && modalState?.modal) {
      const focusable = getModalFocusableElements(modalState.modal);
      if (!focusable.length) {
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (!modalState.modal.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
        return;
      }
      if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
        return;
      }
    }
    if (event.key === 'Tab' && !modalState?.modal && sidebarDrawerOpen) {
      const focusables = [els.sidebarToggle, ...sidebarFocusableElements()].filter(Boolean);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (!focusables.includes(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
        return;
      }
      if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
        return;
      }
    }
    if (handleAppShortcut(event)) return;
    if (event.key === 'Escape') {
      if (els.appMenu && !els.appMenu.hidden) {
        event.preventDefault();
        closeAppMenu();
      } else if (!els.contextMenu.hidden) {
        event.preventDefault();
        closeContextMenu();
      } else if (modalState) {
        event.preventDefault();
        closeModal();
      } else if (sidebarDrawerOpen) {
        event.preventDefault();
        closeNarrowSidebarDrawer({ restoreFocus: true });
      }
    }
  });
  window.addEventListener('focus', () => {
    handleWindowFocusChange(true);
  });
  window.addEventListener('blur', () => {
    handleWindowFocusChange(false);
    closeContextMenu({ restoreFocus: false });
    closeAppMenu({ restoreFocus: false });
  });
  window.addEventListener('resize', () => {
    closeContextMenu({ restoreFocus: false });
    closeAppMenu({ restoreFocus: false });
    scheduleFitAll();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopResourcePolling();
      stopSessionsPolling();
      return;
    }
    if (state.ready && state.wsState !== 'open') socket?.reconnectNow();
    scheduleFitAll();
    refreshProjectSessions();
    refreshGithubNotifications();
    startResourcePolling();
    startSessionsPolling();
  });
  window.addEventListener('offline', () => {
    if (state.ready) socket?.reconnectNow();
  });
  window.addEventListener('online', () => {
    if (state.ready && state.wsState !== 'open') socket?.reconnectNow();
  });
  try {
    const motionQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    motionQuery?.addEventListener?.('change', () => {
      applyTerminalOptions();
      updateFocusClasses();
    });
  } catch {
    // matchMedia may be unavailable in older embedded browsers
  }

  els.bootTokenBtn.addEventListener('click', () => {
    const token = els.bootTokenInput.value.trim();
    if (!token) {
      els.bootTokenInput.focus();
      return;
    }
    setToken(token);
    connectAndStart();
  });
  els.bootTokenInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      els.bootTokenBtn.click();
    }
  });
  els.bootRetryBtn.addEventListener('click', () => {
    if (!els.bootAuth.hidden) {
      const token = els.bootTokenInput.value.trim();
      if (token) setToken(token);
    }
    connectAndStart();
  });
}

function cacheElements() {
  const ids = [
    'app',
    'workspace',
    'empty-state',
    'empty-new-btn',
    'sidebar',
    'sidebar-resizer',
    'sidebar-toggle',
    'sidebar-drawer-close',
    'sidebar-panes',
    'agent-count',
    'tool-count',
    'project-search-input',
    'project-search-case',
    'project-search-regex',
    'project-search-include',
    'project-search-exclude',
    'project-search-type',
    'project-tree',
    'files-refresh-btn',
    'files-toggle',
    'files-section-body',
    'status-summary',
    'pane-counter',
    'new-pane-btn',
    'help-btn',
    'rail-settings-btn',
    'command-btn',
    'pane-menu-btn',
    'app-menu-btn',
    'app-menu',
    'broadcast-banner',
    'broadcast-text',
    'broadcast-stop',
    'collab-pill',
    'collab-text',
    'conn-pill',
    'conn-text',
    'project-chip',
    'project-chip-name',
    'project-chip-path',
    'project-running-badge',
    'session-count',
    'project-sessions',
    'sessions-refresh-btn',
    'sessions-diagnostics-btn',
    'toasts',
    'context-menu',
    'modal-root',
    'boot-overlay',
    'boot-title',
    'boot-message',
    'boot-auth',
    'boot-token-input',
    'boot-token-btn',
    'boot-retry-btn',
  ];
  for (const id of ids) els[toCamel(id)] = document.getElementById(id);
  els.bootCard = els.bootOverlay.querySelector('.boot-card');
  els.emptyNewBtn = document.getElementById('empty-new-btn');
  els.emptyPickBtn = document.getElementById('empty-pick-btn');
  els.emptyGuideBtn = document.getElementById('empty-guide-btn');
  els.broadcastScopeBtn = document.getElementById('broadcast-scope');
  els.agentCount = document.getElementById('agent-count');
  els.toolCount = document.getElementById('tool-count');
}

function toCamel(id) {
  return id.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function init() {
  cacheElements();
  initToken();
  loadPrefs();
  applyUiTheme();
  updateShortcutHints();
  updateConnPill();
  connectAndStart();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
