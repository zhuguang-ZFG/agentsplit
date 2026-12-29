// F-10: automatic zh-CN / en-US top-level UI localization and explicit language switch.
import featureTranslations from '../locales/features-en.js';
import newapiTranslations from '../locales/newapi-en.js';

const STORAGE_KEY = 'agentsplit.locale';
const DICT = {
  ...featureTranslations,
  ...newapiTranslations,
  '全局工具栏': 'Global toolbar',
  '切换侧栏': 'Toggle sidebar',
  '侧栏分区导航': 'Sidebar section navigation',
  '当前工程 Agent': 'Project Agents',
  '跳转到当前工程 Agent': 'Go to project Agents',
  '工程文件': 'Project files',
  '跳转到工程文件': 'Go to project files',
  '启动新 Agent': 'Launch new Agent',
  '帮助与上手': 'Help and onboarding',
  '设置': 'Settings',
  '打开设置': 'Open settings',
  '更多：工作台 / 项目 / GitHub / 窗口': 'More: Workbench / Project / GitHub / Window',
  '更多功能': 'More actions',
  '多客户端协作状态': 'Multi-client collaboration status',
  '本地服务连接状态': 'Local server connection status',
  'AgentSplit 终端工作区': 'AgentSplit terminal workspace',
  '当前工程 · 点击切换工程或文件夹': 'Current project · click to switch project or folder',
  '工程': 'Project',
  '命令面板（Ctrl+Shift+P）': 'Command palette (Ctrl+Shift+P)',
  '搜索命令或操作… Ctrl ⇧ P': 'Search commands or actions… Ctrl ⇧ P',
  '搜索命令或操作…': 'Search commands or actions…',
  '启动智能体或新终端': 'Launch an agent or a new terminal',
  '启动 Agent 或终端': 'Launch Agent or terminal',
  '启动 Agent': 'Launch Agent',
  '窗格管理：分屏、广播范围、布局模板': 'Pane management: split, broadcast scope, layout templates',
  '窗格': 'Panes',
  '当前窗格数量与上限': 'Current pane count and limit',
  '智能体侧栏': 'Agents sidebar',
  'Agent 分屏终端': 'Agent split-pane terminal',
  '关闭侧栏': 'Close sidebar',
  '智能体状态汇总，打开待处理中心': 'Agent status summary; open attention center',
  '打开所有工程的待处理中心': 'Open attention center for all projects',
  '立即刷新当前工程 Agent 扫描': 'Refresh project Agent scan now',
  '刷新当前工程 Agent 扫描': 'Refresh project Agent scan',
  '查看 Agent 分析定位诊断': 'View Agent analysis diagnostics',
  '窗格列表': 'Pane list',
  '展开 / 收起工程文件': 'Expand / collapse project files',
  '刷新工程文件树': 'Refresh project file tree',
  '搜索文件名 / 内容…': 'Search file name / content…',
  '搜索工程文件名或内容': 'Search project file names or contents',
  '区分大小写': 'Case sensitive',
  '使用正则表达式（仅搜索内容）': 'Use regular expression (content only)',
  '筛选': 'Filters',
  '包含路径，如 src/**, **.ts': 'Include paths, e.g. src/**, **.ts',
  '排除路径，如 dist/**, *_test.js': 'Exclude paths, e.g. dist/**, *_test.js',
  '文件类型，如 js,ts,py': 'File types, e.g. js,ts,py',
  '包含路径筛选': 'Include path filter',
  '排除路径筛选': 'Exclude path filter',
  '文件类型筛选': 'File type filter',
  '展开后读取工程文件…': 'Expand to load project files…',
  '打开启动器选择工具': 'Open launcher to choose a tool',
  '调整侧栏宽度': 'Resize sidebar',
  '拖动调整侧栏宽度（双击重置，方向键微调）': 'Drag to resize sidebar (double-click resets, arrow keys fine-tune)',
  '广播输入：仅发送到选中的窗格': 'Broadcast input: sent only to selected panes',
  '调整范围': 'Adjust scope',
  '关闭广播': 'Stop broadcast',
  '终端工作区': 'Terminal workspace',
  '开始使用': 'Get started',
  '从选择工程开始': 'Start by choosing a project',
  '选择工程并启动 Agent，窗格可自由分屏、拖动与最大化。': 'Choose a project and launch an Agent. Panes can be split, dragged and maximized freely.',
  '选择工程': 'Choose project',
  '顶栏工程名可随时切换': 'Switch anytime from the project name in the top bar',
  '已安装工具支持搜索与收藏': 'Installed tools support search and favorites',
  '管理窗格': 'Manage panes',
  '拖动分隔条 / 等分 / 最大化': 'Drag splitters / equalize / maximize',
  '选择工程…': 'Choose project…',
  '启动 Agent / 终端': 'Launch Agent / terminal',
  '新手引导': 'Onboarding',
  '通知': 'Notifications',
  '弹出菜单': 'Popup menus',
  '正在启动 AgentSplit': 'Starting AgentSplit',
  '连接本地终端服务…': 'Connecting to local terminal service…',
  '请输入访问令牌': 'Enter access token',
  '访问令牌': 'Access token',
  '连接': 'Connect',
  '重试连接': 'Retry connection',
  '连接中': 'Connecting',
  '刷新': 'Refresh',
  '关闭': 'Close',
  '保存': 'Save',
  '取消': 'Cancel',
  '删除': 'Delete',
  '确认': 'Confirm',
  '应用': 'Apply',
  '打开': 'Open',
  '启动': 'Start',
  '停止': 'Stop',
  '暂停': 'Pause',
  '继续': 'Continue',
  '重试': 'Retry',
  '导出': 'Export',
  '导入': 'Import',
  '帮助': 'Help',
  '窗口': 'Window',
  '更多': 'More',
  '工作台': 'Workbench',
  '诊断': 'Diagnostics',
  '任务看板…': 'Task board…',
  '自主目标与决策收件箱…': 'Autonomy goals and decision inbox…',
  '多 Agent 任务调度中心…': 'Multi-agent dispatch center…',
  '调度执行监控…': 'Dispatch monitor…',
  '待处理中心…': 'Attention center…',
  '终端错误诊断…': 'Terminal error diagnosis…',
  '工作区变更审阅…': 'Review workspace changes…',
  '并行 Agent 对比…': 'Compare agents in parallel…',
  '会话历史与交接…': 'Session history and handoff…',
  '工程用量统计…': 'Project usage statistics…',
  'Agent 效能统计…': 'Agent effectiveness…',
  '开发检查点…': 'Development checkpoints…',
  '文件冲突预警…': 'Worktree risk monitor…',
  'Worktree 合并预检…': 'Worktree merge preflight…',
  '导出当前窗格 asciinema 录制 (.cast)…': 'Export current pane asciinema recording (.cast)…',
  'Agent 适配器与清单…': 'Agent adapters and manifests…',
  'Magpie 角色模型路由…': 'Magpie role model routing…',
  'Pi / Embit MCP 注入…': 'Pi / Embit MCP injection…',
  '定时与事件自动化…': 'Schedules and event automation…',
  '通知规则与待处理历史…': 'Notification rules and attention history…',
  '多根工作区…': 'Multi-root workspaces…',
  '三方冲突解决台…': 'Merge conflict desk…',
  '远程文件与端口转发…': 'Remote files and port forwarding…',
  '团队模板与配置同步…': 'Team templates and configuration sync…',
  '跨会话回忆…': 'Cross-session recall…',
  '凭证保险箱…': 'Credential vault…',
  '新建窗口': 'New window',
  '语言 / Language…': 'Language / 语言…',
  '已连接': 'Connected',
  '连接中…': 'Connecting…',
  '目标 / 决策': 'Goals / Decisions',
  '暂无运行中的 Agent': 'No running Agents',
  '从启动 Agent 开始': 'Start by launching an Agent',
  '快速上手': 'Quick start',
  '选择工程，启动 Agent，按需分屏。': 'Choose a project, launch an Agent and split panes as needed.',
  '点击顶栏工程名切换目录，或从 GitHub 克隆仓库。': 'Click the project name in the top bar to switch folders, or clone a repository from GitHub.',
  '点击顶栏「启动 Agent」，选择工具后在当前工程打开窗格。': 'Click "Launch Agent" in the top bar, pick a tool and open a pane in the current project.',
  '拖动窗格把手调整位置，拖动分隔条调整大小，双击分隔条等分；「窗格」菜单提供布局模板与广播。': 'Drag pane handles to move, drag splitters to resize, double-click a splitter to equalize; the Panes menu provides layout templates and broadcast.',
  '先看看界面': 'Explore the UI',
  '选择…': 'Choose…',
  '启动…': 'Launch…',
  '隐藏侧栏': 'Hide sidebar',
  '显示侧栏': 'Show sidebar',
  '本地服务：已连接': 'Local service: connected',
  '打开自主目标与决策收件箱': 'Open autonomy goals and decision inbox',
  '自主目标编排与决策收件箱（审批计划、回答 Agent 升级提问）': 'Autonomy goals and decision inbox (approve plans, answer Agent escalations)',
  '启动智能体或终端': 'Launch an Agent or terminal',
  '查看 Agent 分析定位诊断（进程扫描已关闭）': 'View Agent analysis diagnostics (process scan disabled)',
  '个人工作台…': 'Personal workbench…',
  '自动化与协作': 'Automation & collaboration',
  '项目': 'Project',
  '本机 Agent': 'Local Agents',
  '窗口与网关': 'Window & gateway',
  '切换工程…': 'Switch project…',
  '工程文件与搜索': 'Project files & search',
  '运行工程脚本…': 'Run project scripts…',
  'Git Worktree 并行工作区…': 'Git Worktree parallel workspaces…',
  '工程信息（分支 / PR / Actions）': 'Project info (branches / PR / Actions)',
  'GitHub 通知': 'GitHub notifications',
  'Agent 管理…': 'Agent management…',
  '版本与更新…': 'Versions & updates…',
  '窗口与缩放 / Magpie…': 'Window & zoom / Magpie…',
  '进程树识别已关闭，当前仅能发现本应用窗格中的 agent。': 'Process scanning is off; only agents running in AgentSplit panes can be detected.',
};

 const REVERSE = new Map(Object.entries(DICT).map(([zh, en]) => [en, zh]));
 const I18N_SKIP = '.xterm, textarea, input, select, pre, code, [contenteditable="true"], [data-no-i18n]';
 const I18N_ATTR_SKIP = '.xterm, pre, code, [contenteditable="true"], [data-no-i18n]';
let locale = 'zh-CN';
let observer = null;
let applying = false;

function normalizeLocale(value) {
  return String(value || '').toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN';
}

function initialLocale() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) return normalizeLocale(saved);
  } catch { /* storage may be unavailable */ }
  const language = typeof navigator !== 'undefined' ? navigator.language || '' : 'zh-CN';
  return normalizeLocale(language);
}

const DYNAMIC_RULES = [
  {
    zh: /^在「(.+)」中启动智能体或 Shell，窗格可自由分屏、拖动与最大化。$/,
    en: /^Launch an Agent or Shell in "(.+)"\. Panes can be split, dragged and maximized freely\.$/,
    toEn: (m) => `Launch an Agent or Shell in "${m[1]}". Panes can be split, dragged and maximized freely.`,
    toZh: (m) => `在「${m[1]}」中启动智能体或 Shell，窗格可自由分屏、拖动与最大化。`,
  },
  {
    zh: /^窗格 (\d+) \/ (\d+)$/,
    en: /^Panes (\d+) \/ (\d+)$/,
    toEn: (m) => `Panes ${m[1]} / ${m[2]}`,
    toZh: (m) => `窗格 ${m[1]} / ${m[2]}`,
  },
  {
    zh: /^窗格数量（最多 (\d+) 个）$/,
    en: /^Pane count \(max (\d+)\)$/,
    toEn: (m) => `Pane count (max ${m[1]})`,
    toZh: (m) => `窗格数量（最多 ${m[1]} 个）`,
  },
  {
    zh: /^已安装 (\d+) 个工具 · 启动新 Agent$/,
    en: /^Installed (\d+) tools · Launch new Agent$/,
    toEn: (m) => `Installed ${m[1]} tools · Launch new Agent`,
    toZh: (m) => `已安装 ${m[1]} 个工具 · 启动新 Agent`,
  },
  {
    zh: /^已安装 (\d+) 个 · 当前 (\d+)\/(\d+) 窗格$/,
    en: /^Installed (\d+) · (\d+)\/(\d+) panes$/,
    toEn: (m) => `Installed ${m[1]} · ${m[2]}/${m[3]} panes`,
    toZh: (m) => `已安装 ${m[1]} 个 · 当前 ${m[2]}/${m[3]} 窗格`,
  },
  {
    zh: /^共 (\d+) 个 Agent · 已安装 (\d+) 个$/,
    en: /^(\d+) Agents · (\d+) installed$/,
    toEn: (m) => `${m[1]} Agents · ${m[2]} installed`,
    toZh: (m) => `共 ${m[1]} 个 Agent · 已安装 ${m[2]} 个`,
  },
  {
    zh: /^(\d+) 条未读 · 显示 (\d+) \/ (\d+) 条(.*)$/,
    en: /^(\d+) unread · showing (\d+) \/ (\d+)(.*)$/,
    toEn: (m) => `${m[1]} unread · showing ${m[2]} / ${m[3]}${m[4]}`,
    toZh: (m) => `${m[1]} 条未读 · 显示 ${m[2]} / ${m[3]} 条${m[4]}`,
  },
  {
    zh: /^(\d+) 条未读 · 共 (\d+) 条(.*)$/,
    en: /^(\d+) unread · (\d+) total(.*)$/,
    toEn: (m) => `${m[1]} unread · ${m[2]} total${m[3]}`,
    toZh: (m) => `${m[1]} 条未读 · 共 ${m[2]} 条${m[3]}`,
  },
  {
    zh: /^更多功能 · GitHub (\d+) 条未读(.*)$/,
    en: /^More actions · GitHub (\d+) unread(.*)$/,
    toEn: (m) => `More actions · GitHub ${m[1]} unread${m[2]}`,
    toZh: (m) => `更多功能 · GitHub ${m[1]} 条未读${m[2]}`,
  },
  {
    zh: /^共 (\d+) 个工具 · (\d+) 个分类$/,
    en: /^(\d+) tools · (\d+) categories$/,
    toEn: (m) => `${m[1]} tools · ${m[2]} categories`,
    toZh: (m) => `共 ${m[1]} 个工具 · ${m[2]} 个分类`,
  },
  {
    zh: /^共 (\d+) 个工具$/,
    en: /^(\d+) tools$/,
    toEn: (m) => `${m[1]} tools`,
    toZh: (m) => `共 ${m[1]} 个工具`,
  },
  {
    zh: /^找到 (\d+) 个工具$/,
    en: /^(\d+) tools found$/,
    toEn: (m) => `${m[1]} tools found`,
    toZh: (m) => `找到 ${m[1]} 个工具`,
  },
  {
    zh: /^匹配「(.+)」$/,
    en: /^Matching "(.+)"$/,
    toEn: (m) => `Matching "${m[1]}"`,
    toZh: (m) => `匹配「${m[1]}」`,
  },
  {
    zh: /^退出码 (.+)$/,
    en: /^Exit code (.+)$/,
    toEn: (m) => `Exit code ${m[1]}`,
    toZh: (m) => `退出码 ${m[1]}`,
  },
  {
    zh: /^共 (\d+) 个目标 · 自动刷新$/,
    en: /^(\d+) goals · auto-refresh$/,
    toEn: (m) => `${m[1]} goals · auto-refresh`,
    toZh: (m) => `共 ${m[1]} 个目标 · 自动刷新`,
  },
];

function translateDynamic(core) {
  for (const rule of DYNAMIC_RULES) {
    const match = locale === 'en-US' ? rule.zh.exec(core) : rule.en.exec(core);
    if (match) return locale === 'en-US' ? rule.toEn(match) : rule.toZh(match);
  }
  return '';
}

function translateText(value) {
  if (!value) return value;
  const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(value);
  if (!match) return value;
  const core = match[2];
  if (locale === 'en-US') {
    const next = DICT[core] || translateDynamic(core);
    return next ? `${match[1]}${next}${match[3]}` : value;
  }
  if (REVERSE.has(core)) return `${match[1]}${REVERSE.get(core)}${match[3]}`;
  const next = translateDynamic(core);
  return next ? `${match[1]}${next}${match[3]}` : value;
}

 function skipped(node) {
   const element = node.nodeType === 1 ? node : node.parentElement;
   return Boolean(element?.closest?.(I18N_SKIP));
 }

 function skippedAttribute(element) {
   return Boolean(element?.closest?.(I18N_ATTR_SKIP));
 }

function translateNode(root) {
  if (!root) return;
  if (root.nodeType === 3) {
    if (skipped(root)) return;
    const next = translateText(root.nodeValue);
    if (next !== root.nodeValue) root.nodeValue = next;
    return;
  }
  if (root.nodeType !== 1 && root.nodeType !== 9) return;
  if (root.nodeType === 1 && skippedAttribute(root)) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
      return skipped(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
    },
  });
  const textNodes = [];
  while (walker.nextNode()) textNodes.push(walker.currentNode);
  for (const node of textNodes) {
    const next = translateText(node.nodeValue);
    if (next !== node.nodeValue) node.nodeValue = next;
  }
  const elements = root.querySelectorAll ? [root, ...root.querySelectorAll('[title],[placeholder],[aria-label]')] : [];
  for (const element of elements) {
    if (!element || skippedAttribute(element)) continue;
    for (const attr of ['title', 'placeholder', 'aria-label']) {
      const value = element.getAttribute?.(attr);
      if (!value) continue;
      const next = translateText(value);
      if (next !== value) element.setAttribute(attr, next);
    }
  }
}

export function applyLocale(next, { persist = true, translate = true } = {}) {
  locale = normalizeLocale(next);
  if (persist) {
    try { localStorage.setItem(STORAGE_KEY, locale); } catch { /* ignore */ }
  }
  if (document?.documentElement) document.documentElement.lang = locale;
  if (translate) translateNode(document.body);
  return locale;
}

export function getLocale() {
  return locale;
}

export function t(key, vars = {}) {
  const template = locale === 'en-US' ? (DICT[key] || key) : key;
  return String(template).replace(/\{(\w+)\}/g, (_, name) => (vars[name] ?? `{${name}}`));
}

function openLocaleDialog(context) {
  const { openModal, modalHeader, esc, showToast } = context;
  openModal({
    html: `${modalHeader('语言 / Language', '界面语言自动跟随系统，选择后会保存在本机')}
      <div class="modal-body">
        <div class="au-form-grid">
          <label class="au-field-inline"><span><input type="radio" name="ap-locale" value="zh-CN" ${locale === 'zh-CN' ? 'checked' : ''} /> 中文（简体）</span></label>
          <label class="au-field-inline"><span><input type="radio" name="ap-locale" value="en-US" ${locale === 'en-US' ? 'checked' : ''} /> English (US)</span></label>
        </div>
        <p class="au-muted">${esc('只翻译界面文案，不翻译终端输出、文件内容或你输入的提示词。')}</p>
      </div>
      <div class="modal-foot"><button class="btn btn-ghost" type="button" data-modal-close>${esc(t('关闭'))}</button></div>`,
    onMount(modal) {
      modal.querySelectorAll('input[name="ap-locale"]').forEach((input) => {
        input.onchange = () => {
          if (!input.checked) return;
          applyLocale(input.value);
          showToast?.({ tone: 'success', title: input.value === 'en-US' ? 'Language switched to English' : '界面语言已切换为中文' });
        };
      });
    },
  });
}

export function commands(context) {
  return [
    {
      id: 'locale-settings',
      group: 'insight',
      title: '语言 / Language…',
      keywords: 'language locale english chinese i18n 语言 中文 英文 切换',
      hint: '自动跟随系统语言或手动切换中英文界面（不翻译终端内容）',
      run: () => openLocaleDialog(context()),
    },
  ];
}

function startObserver() {
  if (typeof document === 'undefined' || !document.body || observer) return;
  observer = new MutationObserver((mutations) => {
    if (applying) return;
    applying = true;
    try {
      for (const mutation of mutations) {
        if (mutation.type === 'characterData') translateNode(mutation.target);
        else if (mutation.type === 'attributes') translateNode(mutation.target);
        else for (const node of mutation.addedNodes || []) translateNode(node);
      }
    } finally {
      applying = false;
    }
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['title', 'placeholder', 'aria-label'] });
}

function bootLocale() {
  locale = initialLocale();
  if (document?.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { applyLocale(locale, { persist: false }); startObserver(); }, { once: true });
  else { applyLocale(locale, { persist: false }); startObserver(); }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') bootLocale();
