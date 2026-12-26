// Extracted from app.js: help and onboarding modal.

export function openHelpModal({
  openModal,
  modalHeader,
  esc,
  shortcutDisplayLabel,
  shortcutKbd,
  state,
  setOsc52Mode,
  openProjectPickerFromTopbar,
  openLaunchModal,
  showOnboardingModal,
}) {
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
