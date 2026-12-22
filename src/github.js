import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runCommandCapture } from './command-launch.js';
import { findGitRootUp } from './workspace.js';

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
const MAX_INPUT_LENGTH = 512;
const CLONE_TIMEOUT_MS = 180000;

function httpError(status, message, code, details) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  if (details) err.details = details;
  return err;
}

function normalizeRepoParts(owner, rawName) {
  const cleanOwner = String(owner || '').trim();
  let cleanName = String(rawName || '').trim();
  if (/\.git$/i.test(cleanName)) cleanName = cleanName.slice(0, -4);
  if (!OWNER_RE.test(cleanOwner)) {
    throw httpError(400, `GitHub 用户名不合法：${cleanOwner || '（空）'}`, 'INVALID_REPO');
  }
  if (!NAME_RE.test(cleanName) || cleanName === '.' || cleanName === '..') {
    throw httpError(400, `GitHub 仓库名不合法：${cleanName || '（空）'}`, 'INVALID_REPO');
  }
  const fullName = `${cleanOwner}/${cleanName}`;
  return {
    owner: cleanOwner,
    name: cleanName,
    fullName,
    url: `https://github.com/${fullName}`,
    cloneUrl: `https://github.com/${fullName}.git`,
  };
}

/**
 * Parse a GitHub repository reference: https(s)/ssh URLs, git@github.com:owner/repo.git,
 * github.com/owner/repo or the owner/repo shorthand. Only the repository root is accepted.
 */
export function parseGithubRepo(input) {
  const raw = String(input ?? '').trim();
  if (!raw) throw httpError(400, '请输入 GitHub 仓库地址或 owner/repo', 'INVALID_REPO');
  if (raw.length > MAX_INPUT_LENGTH || /[\x00-\x1f\x7f\s]/.test(raw)) {
    throw httpError(400, 'GitHub 仓库地址格式不正确', 'INVALID_REPO');
  }

  const sshMatch = /^(?:ssh:\/\/)?git@github\.com[:/]([^/]+)\/([^/]+)\/?$/i.exec(raw);
  if (sshMatch) {
    return normalizeRepoParts(sshMatch[1], sshMatch[2]);
  }

  const looksLikeUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || /^(?:www\.)?github\.com\//i.test(raw);
  if (looksLikeUrl) {
    let url;
    try {
      url = new URL(raw.includes('://') ? raw : `https://${raw}`);
    } catch {
      throw httpError(400, 'GitHub 仓库地址格式不正确', 'INVALID_REPO');
    }
    if (!/^(?:www\.)?github\.com$/i.test(url.hostname)) {
      throw httpError(400, '仅支持 github.com 仓库', 'INVALID_REPO');
    }
    const parts = url.pathname.replace(/^\/+|\/+$/g, '').split('/');
    if (parts.length !== 2) {
      throw httpError(400, '仓库地址应形如 https://github.com/owner/repo（不支持子路径）', 'INVALID_REPO');
    }
    return normalizeRepoParts(parts[0], parts[1]);
  }

  if (raw.includes(':') || raw.includes('@')) {
    throw httpError(400, 'GitHub 仓库地址格式不正确', 'INVALID_REPO');
  }
  const parts = raw.replace(/^\/+|\/+$/g, '').split('/');
  if (parts.length !== 2) {
    throw httpError(400, '请输入 owner/repo 或完整 GitHub 仓库地址', 'INVALID_REPO');
  }
  return normalizeRepoParts(parts[0], parts[1]);
}

function expandHome(raw, home) {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(home, value.slice(2));
  return path.resolve(value);
}

const DEFAULT_MAX_BUFFER = 4 * 1024 * 1024;

function defaultRun(command, args, { env, cwd, timeout = 30000, maxBuffer = DEFAULT_MAX_BUFFER } = {}) {
  return runCommandCapture(command, args, {
    env: env || process.env,
    cwd,
    timeoutMs: timeout,
    maxBuffer,
  });
}

function isCommandMissing(err) {
  return err?.code === 'ENOENT';
}

function isMaxBufferError(err) {
  return err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || /maxBuffer/i.test(String(err?.message || ''));
}

/**
 * Run a command whose output is only shown truncated: hitting the capture
 * limit keeps the partial stdout instead of failing the whole request.
 */
async function runForTruncatedOutput(run, command, args, options, maxBytes) {
  try {
    const res = await run(command, args, { ...options, maxBuffer: Math.max(DEFAULT_MAX_BUFFER, maxBytes * 2) });
    return { stdout: String(res?.stdout || ''), overflow: false };
  } catch (err) {
    if (isMaxBufferError(err) && typeof err?.stdout === 'string' && err.stdout) {
      return { stdout: err.stdout, overflow: true };
    }
    throw err;
  }
}

function truncateUtf8(text, maxBytes) {
  const buffer = Buffer.from(String(text || ''), 'utf8');
  if (buffer.length <= maxBytes) return { text: buffer.toString('utf8'), truncated: false };
  let end = Math.max(0, Math.min(buffer.length, Math.floor(Number(maxBytes) || 0)));
  // Never cut in the middle of a multi-byte character.
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  return { text: buffer.subarray(0, end).toString('utf8'), truncated: true };
}

function isTimeout(err) {
  return Boolean(err?.killed) || err?.signal === 'SIGTERM';
}

function commandFailure(err) {
  const text = String(err?.stderr || err?.stdout || err?.message || '').trim();
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return (lines.slice(-4).join(' | ') || '未知错误').slice(0, 600);
}

function ghCommand(env) {
  return String(env?.AGENTSPLIT_GH || 'gh');
}

function gitCommand(env) {
  return String(env?.AGENTSPLIT_GIT || 'git');
}

async function checkGhAuth({ env, run, gh }) {
  try {
    await run(gh, ['auth', 'status'], { env, timeout: 10000 });
    return { available: true, authenticated: true };
  } catch (err) {
    if (isCommandMissing(err)) {
      return {
        available: false,
        authenticated: false,
        reason: '未检测到 GitHub CLI（gh）。可安装并运行 gh auth login 后列出/克隆私有仓库，或直接输入任意公开仓库地址通过 git clone 打开。',
      };
    }
    return {
      available: true,
      authenticated: false,
      reason: 'GitHub CLI 未登录。运行 gh auth login 后可列出并克隆私有仓库；公开仓库仍可直接输入地址通过 git clone 打开。',
    };
  }
}

function normalizeRepoItem(item) {
  const fullName = String(item?.nameWithOwner || '').trim();
  if (!/^[^/\s]+\/[^/\s]+$/.test(fullName)) return null;
  const [owner, name] = fullName.split('/');
  return {
    fullName,
    owner,
    name,
    description: typeof item?.description === 'string' ? item.description : '',
    private: Boolean(item?.isPrivate),
    language: item?.primaryLanguage?.name || null,
    updatedAt: typeof item?.updatedAt === 'string' ? item.updatedAt : null,
    url: typeof item?.url === 'string' && item.url ? item.url : `https://github.com/${fullName}`,
  };
}

function normalizeSearchRepoItem(item) {
  const fullName = String(item?.fullName || '').trim();
  if (!/^[^/\s]+\/[^/\s]+$/.test(fullName)) return null;
  const [owner, name] = fullName.split('/');
  const language =
    typeof item?.language === 'string' && item.language
      ? item.language
      : typeof item?.primaryLanguage?.name === 'string' && item.primaryLanguage.name
        ? item.primaryLanguage.name
        : null;
  return {
    fullName,
    owner: typeof item?.owner?.login === 'string' && item.owner.login ? item.owner.login : owner,
    name: typeof item?.name === 'string' && item.name ? item.name : name,
    description: typeof item?.description === 'string' ? item.description : '',
    private: Boolean(item?.isPrivate),
    language,
    stars: Number.isFinite(Number(item?.stargazersCount)) ? Number(item.stargazersCount) : 0,
    updatedAt: typeof item?.updatedAt === 'string' ? item.updatedAt : null,
    url: typeof item?.url === 'string' && item.url ? item.url : `https://github.com/${fullName}`,
  };
}

/**
 * List repositories visible to the locally authenticated GitHub CLI account.
 * Never throws for missing gh / logged-out state; returns a UI-friendly payload.
 */
export async function listGithubRepos({ env = process.env, run = defaultRun, limit = 60 } = {}) {
  const gh = ghCommand(env);
  const auth = await checkGhAuth({ env, run, gh });
  if (!auth.authenticated) {
    return { available: auth.available, authenticated: false, reason: auth.reason, repos: [] };
  }
  const count = Math.max(1, Math.min(100, Number(limit) || 60));
  try {
    const { stdout } = await run(
      gh,
      [
        'repo',
        'list',
        '--limit',
        String(count),
        '--json',
        'nameWithOwner,description,isPrivate,updatedAt,primaryLanguage,url',
      ],
      { env, timeout: 30000 },
    );
    let parsed;
    try {
      parsed = JSON.parse(stdout || '[]');
    } catch {
      return { available: true, authenticated: true, repos: [], error: '无法解析 GitHub CLI 返回的仓库列表' };
    }
    const repos = (Array.isArray(parsed) ? parsed : [])
      .map(normalizeRepoItem)
      .filter(Boolean)
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    return { available: true, authenticated: true, repos };
  } catch (err) {
    return {
      available: true,
      authenticated: true,
      repos: [],
      error: `读取 GitHub 仓库失败：${commandFailure(err)}`,
    };
  }
}

const SEARCH_SORTS = new Set(['stars', 'updated']);

/** Search GitHub repositories with `gh search repos` (query supports GitHub search qualifiers). */
export async function searchGithubRepos(
  { query = '', limit = 30, sort = '', env = process.env, run = defaultRun } = {},
) {
  const cleanQuery = String(query ?? '').trim();
  if (!cleanQuery || cleanQuery.length > 200 || /[\u0000-\u001f\u007f]/.test(cleanQuery)) {
    throw httpError(400, '搜索关键词不能为空且最多 200 个字符', 'INVALID_QUERY');
  }
  const cleanSort = String(sort ?? '').trim();
  if (cleanSort && !SEARCH_SORTS.has(cleanSort)) {
    throw httpError(400, '不支持的 GitHub 仓库排序方式', 'INVALID_SORT');
  }
  const gh = ghCommand(env);
  const auth = await checkGhAuth({ env, run, gh });
  if (!auth.authenticated) {
    return {
      available: auth.available,
      authenticated: false,
      reason: auth.reason,
      query: cleanQuery,
      sort: cleanSort || 'best-match',
      repos: [],
    };
  }
  const count = Math.max(1, Math.min(50, Number(limit) || 30));
  const args = [
    'search',
    'repos',
    '--limit',
    String(count),
    '--json',
    'fullName,description,isPrivate,updatedAt,language,url,stargazersCount,owner,name',
  ];
  if (cleanSort) args.push('--sort', cleanSort, '--order', 'desc');
  args.push('--', cleanQuery);
  try {
    const { stdout } = await run(
      gh,
      args,
      { env: { ...env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' }, timeout: 30000 },
    );
    let parsed;
    try {
      parsed = JSON.parse(stdout || '[]');
    } catch {
      return {
        available: true,
        authenticated: true,
        query: cleanQuery,
        sort: cleanSort || 'best-match',
        repos: [],
        error: '无法解析 GitHub 仓库搜索结果',
      };
    }
    const repos = (Array.isArray(parsed) ? parsed : []).map(normalizeSearchRepoItem).filter(Boolean);
    return { available: true, authenticated: true, query: cleanQuery, sort: cleanSort || 'best-match', repos };
  } catch (err) {
    return {
      available: true,
      authenticated: true,
      query: cleanQuery,
      sort: cleanSort || 'best-match',
      repos: [],
      error: `搜索 GitHub 仓库失败：${commandFailure(err)}`,
    };
  }
}

/**
 * Clone a GitHub repository into <dir>/<repo-name> and return the local path.
 * Uses `gh repo clone` when the CLI is authenticated (works for private repos), otherwise
 * `git clone`. The clone is staged in a hidden sibling folder and renamed into place only
 * after success, so partial/failed clones never leave a broken project directory behind.
 */
export async function cloneGithubRepo(
  { repo, dir, name } = {},
  { env = process.env, run = defaultRun, home = os.homedir() } = {},
) {
  const parsed = parseGithubRepo(repo);
  const homeDir = home || os.homedir();
  const rawDir = String(dir ?? '').trim();
  const parent = path.resolve(rawDir ? expandHome(rawDir, homeDir) : path.join(homeDir, 'projects'));
  const folder = String(name ?? '').trim() || parsed.name;
  if (!NAME_RE.test(folder) || folder === '.' || folder === '..') {
    throw httpError(400, `目标文件夹名不合法：${folder}`, 'INVALID_NAME');
  }
  const target = path.resolve(parent, folder);
  if (path.dirname(target) !== parent) {
    throw httpError(400, '目标目录不合法', 'INVALID_DIR');
  }

  try {
    await fsp.mkdir(parent, { recursive: true });
  } catch (err) {
    throw httpError(400, `无法创建克隆目录 ${parent}：${err?.code || err?.message}`, 'INVALID_DIR');
  }

  let targetExists = false;
  try {
    await fsp.lstat(target);
    targetExists = true;
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw httpError(400, `无法检查目标目录 ${target}：${err?.code || err?.message}`, 'INVALID_DIR');
    }
  }
  if (targetExists) {
    throw httpError(409, `目标目录已存在：${target}`, 'TARGET_EXISTS', { existingPath: target });
  }

  const staging = path.join(parent, `.${folder}.agentsplit-clone-${crypto.randomBytes(4).toString('hex')}`);
  const cleanupStaging = () => fsp.rm(staging, { recursive: true, force: true }).catch(() => {});

  const gh = ghCommand(env);
  const git = gitCommand(env);
  const auth = await checkGhAuth({ env, run, gh });

  let method = 'git';
  let command = git;
  let args = ['clone', '--', parsed.cloneUrl, staging];
  if (auth.authenticated) {
    method = 'gh';
    command = gh;
    args = ['repo', 'clone', parsed.fullName, staging];
  }

  try {
    await run(command, args, { env, timeout: CLONE_TIMEOUT_MS });
  } catch (err) {
    await cleanupStaging();
    if (isCommandMissing(err)) {
      const missing = method === 'gh' ? 'gh' : 'git';
      throw httpError(
        500,
        `未找到 ${missing} 命令，无法克隆仓库。请安装 Git，或安装 GitHub CLI（gh）并运行 gh auth login。`,
        'COMMAND_MISSING',
      );
    }
    if (isTimeout(err)) {
      throw httpError(504, `克隆超时（${Math.round(CLONE_TIMEOUT_MS / 1000)} 秒），已清理临时目录`, 'CLONE_TIMEOUT');
    }
    const detail = commandFailure(err);
    const hint =
      method === 'gh' && /auth|login|permission|401|403/i.test(detail) ? '（可运行 gh auth login 检查登录状态）' : '';
    throw httpError(502, `克隆失败：${detail}${hint}`, 'CLONE_FAILED');
  }

  try {
    const stat = await fsp.stat(staging);
    if (!stat.isDirectory()) throw new Error('not a directory');
  } catch {
    await cleanupStaging();
    throw httpError(502, '克隆命令已结束，但没有生成仓库目录', 'CLONE_FAILED');
  }

  try {
    await fsp.access(target);
    await cleanupStaging();
    throw httpError(409, `目标目录已存在：${target}`, 'TARGET_EXISTS', { existingPath: target });
  } catch (err) {
    if (err?.status === 409) throw err;
    if (err?.code !== 'ENOENT') {
      await cleanupStaging();
      throw httpError(400, `无法检查目标目录 ${target}：${err?.code || err?.message}`, 'INVALID_DIR');
    }
  }

  try {
    await fsp.rename(staging, target);
  } catch (err) {
    await cleanupStaging();
    if (err?.code === 'EEXIST' || err?.code === 'ENOTEMPTY' || err?.code === 'EPERM') {
      throw httpError(409, `目标目录已存在：${target}`, 'TARGET_EXISTS', { existingPath: target });
    }
    throw httpError(500, `无法将克隆结果移动到 ${target}：${err?.code || err?.message}`, 'CLONE_FAILED');
  }

  return { repo: parsed, path: target, name: path.basename(target), method };
}

function sanitizeRemoteUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  try {
    const url = new URL(value);
    if (url.username || url.password) return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    // SCP-like remotes (git@github.com:owner/repo.git) cannot contain credentials.
  }
  return value;
}

function parseGitStatus(stdout) {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .filter((line) => line.length > 0);
  const summary = { name: '', ahead: 0, behind: 0, dirty: false, changedFiles: 0 };
  if (!lines.length || !lines[0].startsWith('## ')) {
    summary.changedFiles = lines.length;
    summary.dirty = summary.changedFiles > 0;
    return summary;
  }
  const header = lines[0].slice(3).trim();
  const tracking = /^(.+?)\.\.\.(\S+)(?: \[(.+)\])?$/.exec(header);
  if (tracking) {
    summary.name = tracking[1];
    const extra = tracking[3] || '';
    const ahead = /ahead (\d+)/.exec(extra);
    const behind = /behind (\d+)/.exec(extra);
    summary.ahead = ahead ? Number(ahead[1]) : 0;
    summary.behind = behind ? Number(behind[1]) : 0;
  } else if (header.startsWith('No commits yet on ')) {
    summary.name = header.slice('No commits yet on '.length);
  } else if (header.startsWith('Initial commit on ')) {
    summary.name = header.slice('Initial commit on '.length);
  } else if (header === 'HEAD (no branch)') {
    summary.name = '';
  } else {
    summary.name = header;
  }
  summary.changedFiles = lines.slice(1).length;
  summary.dirty = summary.changedFiles > 0;
  return summary;
}

function parseGitLog(stdout) {
  const raw = String(stdout || '').replace(/[\r\n]+$/, '');
  if (!raw.trim()) return null;
  const parts = raw.split('\u0000');
  if (parts.length < 4) return null;
  return {
    shortHash: parts[0].trim(),
    subject: parts[1].trim(),
    author: parts[2].trim(),
    date: parts[3].trim(),
  };
}

function normalizePullRequest(item) {
  const number = Number(item?.number);
  if (!Number.isFinite(number) || number <= 0) return null;
  return {
    number,
    title: String(item?.title || ''),
    url: String(item?.url || ''),
    draft: Boolean(item?.isDraft),
    author: item?.author?.login || '',
    headBranch: item?.headRefName || '',
    updatedAt: item?.updatedAt || null,
  };
}

function normalizeIssue(item) {
  const number = Number(item?.number);
  if (!Number.isFinite(number) || number <= 0) return null;
  const labels = Array.isArray(item?.labels)
    ? item.labels
        .map((label) => (typeof label === 'string' ? label : label?.name))
        .filter(Boolean)
        .slice(0, 6)
    : [];
  return {
    number,
    title: String(item?.title || ''),
    url: String(item?.url || ''),
    author: item?.author?.login || '',
    labels,
    updatedAt: item?.updatedAt || null,
  };
}

function normalizeWorkflowRun(item) {
  if (!item || typeof item !== 'object') return null;
  return {
    id: item.databaseId || null,
    workflow: String(item.workflowName || item.name || 'Workflow'),
    title: String(item.displayTitle || ''),
    status: String(item.status || ''),
    conclusion: item.conclusion || null,
    branch: String(item.headBranch || ''),
    event: String(item.event || ''),
    createdAt: item.createdAt || null,
    url: String(item.url || ''),
  };
}

/**
 * Read-only GitHub summary for a local project: origin remote, branch/dirty state,
 * latest commit, repository metadata, open PRs and recent Actions runs. Only GitHub
 * remotes trigger gh calls; local git info is returned even without gh login.
 */
export async function describeProjectGithub(rawPath, { env = process.env, run = defaultRun, limit = 5 } = {}) {
  const projectPath = path.resolve(String(rawPath || '.').trim() || '.');
  let stat;
  try {
    stat = await fsp.stat(projectPath);
  } catch {
    throw httpError(400, `目录不存在：${projectPath}`, 'INVALID_DIR');
  }
  if (!stat.isDirectory()) throw httpError(400, `不是目录：${projectPath}`, 'INVALID_DIR');

  const gitRoot = findGitRootUp(projectPath);
  if (!gitRoot) {
    return {
      projectPath,
      gitRoot: null,
      isGit: false,
      github: false,
      reason: '当前工程不是 Git 仓库',
      branch: null,
      latestCommit: null,
      checkedAt: Date.now(),
    };
  }

  const git = gitCommand(env);
  const gh = ghCommand(env);
  const count = Math.max(1, Math.min(20, Number(limit) || 5));

  const [remoteRes, statusRes, logRes] = await Promise.allSettled([
    run(git, ['remote', 'get-url', 'origin'], { env, cwd: gitRoot, timeout: 10000 }),
    run(git, ['status', '--porcelain=v1', '-b'], { env, cwd: gitRoot, timeout: 15000 }),
    run(git, ['log', '-1', '--format=%h%x00%s%x00%an%x00%aI'], { env, cwd: gitRoot, timeout: 10000 }),
  ]);

  const branch = statusRes.status === 'fulfilled' ? parseGitStatus(statusRes.value.stdout) : null;
  const latestCommit = logRes.status === 'fulfilled' ? parseGitLog(logRes.value.stdout) : null;
  const rawRemote = remoteRes.status === 'fulfilled' ? remoteRes.value.stdout.trim() : '';

  if (!rawRemote) {
    return {
      projectPath,
      gitRoot,
      isGit: true,
      github: false,
      remoteUrl: '',
      reason: 'Git 仓库没有 origin 远程地址',
      branch,
      latestCommit,
      checkedAt: Date.now(),
    };
  }

  const remoteUrl = sanitizeRemoteUrl(rawRemote);
  let parsed;
  try {
    parsed = parseGithubRepo(rawRemote);
  } catch {
    return {
      projectPath,
      gitRoot,
      isGit: true,
      github: false,
      remoteUrl,
      reason: 'origin 不是 github.com 仓库',
      branch,
      latestCommit,
      checkedAt: Date.now(),
    };
  }

  const result = {
    projectPath,
    gitRoot,
    isGit: true,
    github: true,
    remoteUrl,
    repo: {
      ...parsed,
      description: '',
      private: false,
      archived: false,
      defaultBranch: null,
      pushedAt: null,
      viewerPermission: null,
    },
    branch,
    latestCommit,
    authenticated: false,
    authReason: null,
    prs: [],
    issues: [],
    runs: [],
    error: null,
    checkedAt: Date.now(),
  };

  const auth = await checkGhAuth({ env, run, gh });
  if (!auth.authenticated) {
    result.authReason = auth.reason;
    return result;
  }
  result.authenticated = true;

  const ghOptions = { env, cwd: gitRoot, timeout: 20000 };
  const [repoRes, prRes, issueRes, runRes] = await Promise.allSettled([
    run(
      gh,
      [
        'repo',
        'view',
        parsed.fullName,
        '--json',
        'nameWithOwner,description,url,isPrivate,isArchived,defaultBranchRef,pushedAt,viewerPermission',
      ],
      ghOptions,
    ),
    run(
      gh,
      [
        'pr',
        'list',
        '-R',
        parsed.fullName,
        '--state',
        'open',
        '--limit',
        String(count),
        '--json',
        'number,title,url,isDraft,author,headRefName,updatedAt',
      ],
      ghOptions,
    ),
     run(
       gh,
       [
         'issue',
         'list',
         '-R',
         parsed.fullName,
         '--state',
         'open',
         '--limit',
         String(count),
         '--json',
         'number,title,url,author,labels,updatedAt',
       ],
       ghOptions,
     ),
     run(
       gh,
       [
         'run',
         'list',
         '-R',
         parsed.fullName,
         '--limit',
         String(count),
         '--json',
         'databaseId,workflowName,displayTitle,status,conclusion,headBranch,event,createdAt,url',
       ],
       ghOptions,
     ),
   ]);

  const errors = [];

  if (repoRes.status === 'fulfilled') {
    try {
      const info = JSON.parse(repoRes.value.stdout || '{}');
      result.repo = {
        ...parsed,
        fullName: info.nameWithOwner || parsed.fullName,
        url: info.url || parsed.url,
        description: typeof info.description === 'string' ? info.description : '',
        private: Boolean(info.isPrivate),
        archived: Boolean(info.isArchived),
        defaultBranch: info.defaultBranchRef?.name || null,
        pushedAt: info.pushedAt || null,
        viewerPermission: info.viewerPermission || null,
      };
    } catch {
      errors.push('无法解析仓库信息');
    }
  } else {
    errors.push(`读取仓库信息失败：${commandFailure(repoRes.reason)}`);
  }

  if (prRes.status === 'fulfilled') {
    try {
      const list = JSON.parse(prRes.value.stdout || '[]');
      result.prs = (Array.isArray(list) ? list : []).map(normalizePullRequest).filter(Boolean);
    } catch {
      errors.push('无法解析 PR 列表');
    }
  } else {
    errors.push(`读取 PR 失败：${commandFailure(prRes.reason)}`);
  }

   if (issueRes.status === 'fulfilled') {
     try {
       const list = JSON.parse(issueRes.value.stdout || '[]');
       result.issues = (Array.isArray(list) ? list : []).map(normalizeIssue).filter(Boolean);
     } catch {
       errors.push('无法解析 Issue 列表');
     }
   } else {
     errors.push(`读取 Issue 失败：${commandFailure(issueRes.reason)}`);
   }

   if (runRes.status === 'fulfilled') {
     try {
       const list = JSON.parse(runRes.value.stdout || '[]');
       result.runs = (Array.isArray(list) ? list : []).map(normalizeWorkflowRun).filter(Boolean);
     } catch {
       errors.push('无法解析 Actions 运行记录');
     }
   } else {
     errors.push(`读取 Actions 运行记录失败：${commandFailure(runRes.reason)}`);
   }

  if (errors.length) result.error = errors.join('；');
  return result;
}

function validatePrNumber(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0 || n > 1e9) {
    throw httpError(400, 'Pull Request 编号不合法', 'INVALID_PR');
  }
  return n;
}

async function projectGithubContext(rawPath, env, run) {
  const projectPath = path.resolve(String(rawPath || '.').trim() || '.');
  let stat;
  try {
    stat = await fsp.stat(projectPath);
  } catch {
    throw httpError(400, `目录不存在：${projectPath}`, 'INVALID_DIR');
  }
  if (!stat.isDirectory()) throw httpError(400, `不是目录：${projectPath}`, 'INVALID_DIR');
  const gitRoot = findGitRootUp(projectPath);
  if (!gitRoot) throw httpError(400, '当前工程不是 Git 仓库', 'NOT_GIT');
  let remote = '';
  try {
    const res = await run(gitCommand(env), ['remote', 'get-url', 'origin'], { env, cwd: gitRoot, timeout: 10000 });
    remote = res.stdout.trim();
  } catch {
    remote = '';
  }
  if (!remote) throw httpError(400, '当前工程没有 origin 远程仓库', 'NO_ORIGIN');
  try {
    const repo = parseGithubRepo(remote);
    return { projectPath, gitRoot, repo };
  } catch {
    throw httpError(400, 'origin 不是 github.com 仓库', 'NOT_GITHUB');
  }
}

function normalizeComment(item) {
  if (!item || typeof item !== 'object') return null;
  return {
    author: item.author?.login || '',
    body: String(item.body || '').slice(0, 4000),
    createdAt: item.createdAt || item.submittedAt || null,
    url: item.url || null,
    state: item.state || null,
  };
}

function normalizePrCheck(item) {
  if (!item || typeof item !== 'object') return null;
  const name = String(item.name || item.context || item.workflowName || '').trim();
  if (!name) return null;
  return {
    name: name.slice(0, 200),
    workflow: typeof item.workflowName === 'string' ? item.workflowName.slice(0, 120) : '',
    status: item.status ? String(item.status).toLowerCase() : '',
    conclusion: item.conclusion ? String(item.conclusion).toLowerCase() : null,
    state: item.state ? String(item.state).toLowerCase() : null,
    url:
      (typeof item.detailsUrl === 'string' && item.detailsUrl) ||
      (typeof item.targetUrl === 'string' && item.targetUrl) ||
      null,
  };
}

function normalizePrCommit(item, fullName) {
  if (!item || typeof item !== 'object') return null;
  const sha = String(item.oid || item.sha || '').trim();
  if (!/^[0-9a-fA-F]{7,64}$/.test(sha)) return null;
  const authors = Array.isArray(item.authors)
    ? item.authors
        .map((author) => String(author?.login || author?.name || author?.email || '').trim())
        .filter(Boolean)
    : [];
  const headline =
    String(item.messageHeadline || '').trim() ||
    String(item.messageBody || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ||
    '';
  return {
    sha,
    shortSha: sha.slice(0, 7),
    title: (headline || sha.slice(0, 7)).slice(0, 500),
    author: authors[0] || '',
    date: item.authoredDate || item.committedDate || null,
    url: fullName ? `https://github.com/${fullName}/commit/${sha}` : null,
  };
}

/** Read one Pull Request with metadata, comments/reviews, files and unified diff. */
export async function getPullRequestDetails(rawPath, number, { env = process.env, run = defaultRun, maxDiffBytes = 512 * 1024 } = {}) {
  const prNumber = validatePrNumber(number);
  const { gitRoot, repo } = await projectGithubContext(rawPath, env, run);
  const gh = ghCommand(env);
  let info;
  try {
    const res = await run(
      gh,
      [
        'pr',
        'view',
        String(prNumber),
        '--json',
        'number,title,body,url,state,isDraft,author,baseRefName,headRefName,headRefOid,additions,deletions,changedFiles,mergeable,mergeStateStatus,reviewDecision,createdAt,updatedAt,comments,reviews,files,commits,labels,reviewRequests,statusCheckRollup',
      ],
      { env, cwd: gitRoot, timeout: 30000 },
    );
    info = JSON.parse(res.stdout || '{}');
  } catch (err) {
    throw httpError(502, `读取 Pull Request 失败：${commandFailure(err)}`, 'PR_VIEW_FAILED');
  }
  let diff = '';
  let truncated = false;
  let diffError = null;
  const [diffResult, inlineResult, labelsResult] = await Promise.all([
    runForTruncatedOutput(run, gh, ['pr', 'diff', String(prNumber)], ghOptions(env, gitRoot), maxDiffBytes).then(
      (res) => ({ ok: true, res }),
      (err) => ({ ok: false, err }),
    ),
    run(
      gh,
      ['api', `repos/${repo.fullName}/pulls/${prNumber}/comments?per_page=100`],
      { env: { ...env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' }, timeout: 20000 },
    ).then(
      (res) => ({ ok: true, res }),
      (err) => ({ ok: false, err }),
    ),
    run(
      gh,
      ['api', `repos/${repo.fullName}/labels?per_page=100`],
      { env: { ...env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' }, timeout: 20000 },
    ).then(
      (res) => ({ ok: true, res }),
      (err) => ({ ok: false, err }),
    ),
  ]);
  if (diffResult.ok) {
    const cut = truncateUtf8(diffResult.res.stdout, maxDiffBytes);
    diff = cut.text;
    truncated = cut.truncated || diffResult.res.overflow;
  } else {
    diffError = commandFailure(diffResult.err);
  }
  let inlineComments = [];
  if (inlineResult.ok) {
    try {
      const list = JSON.parse(inlineResult.res.stdout || '[]');
      inlineComments = (Array.isArray(list) ? list : [])
        .map((item) => {
          if (!item || typeof item !== 'object') return null;
          const line = Number(item.line ?? item.original_line);
          const body = String(item.body || '').trim();
          const filePath = String(item.path || '').trim();
          if (!body || !filePath || !Number.isFinite(line)) return null;
          return {
            id: item.id || null,
            author: item.user?.login || '',
            body: body.slice(0, 4000),
            path: filePath.slice(0, 500),
            line,
            side: String(item.side || 'RIGHT').toUpperCase() === 'LEFT' ? 'LEFT' : 'RIGHT',
            createdAt: item.created_at || null,
            url: item.html_url || null,
          };
        })
        .filter(Boolean)
        .slice(0, 100);
    } catch {
      inlineComments = [];
    }
  }
  let repoLabels = [];
  if (labelsResult.ok) {
    try {
      const list = JSON.parse(labelsResult.res.stdout || '[]');
      repoLabels = (Array.isArray(list) ? list : [])
        .map((item) => (typeof item === 'string' ? item : item?.name))
        .filter(Boolean)
        .slice(0, 200);
    } catch {
      repoLabels = [];
    }
  }
  const pr = {
    number: Number(info.number) || prNumber,
    title: String(info.title || ''),
    body: String(info.body || '').slice(0, 20000),
    url: String(info.url || ''),
    state: String(info.state || ''),
    draft: Boolean(info.isDraft),
    author: info.author?.login || '',
    baseBranch: info.baseRefName || '',
    headBranch: info.headRefName || '',
    headSha: String(info.headRefOid || ''),
    additions: Number(info.additions) || 0,
    deletions: Number(info.deletions) || 0,
    changedFiles: Number(info.changedFiles) || 0,
    mergeable: info.mergeable || null,
    mergeStateStatus: info.mergeStateStatus || null,
    reviewDecision: info.reviewDecision || null,
    checks: (Array.isArray(info.statusCheckRollup) ? info.statusCheckRollup : [])
      .map(normalizePrCheck)
      .filter(Boolean)
      .slice(0, 50),
    labels: Array.isArray(info.labels)
      ? info.labels
          .map((label) => (typeof label === 'string' ? label : label?.name))
          .filter(Boolean)
          .slice(0, 30)
      : [],
    reviewRequests: Array.isArray(info.reviewRequests)
      ? info.reviewRequests
          .map((item) => {
            if (typeof item === 'string') return item;
            if (item?.login) return item.login;
            if (item?.organization?.login && (item.slug || item.name)) {
              return `${item.organization.login}/${item.slug || item.name}`;
            }
            return item?.slug || item?.name || null;
          })
          .filter(Boolean)
          .slice(0, 30)
      : [],
    createdAt: info.createdAt || null,
    updatedAt: info.updatedAt || null,
    comments: (Array.isArray(info.comments) ? info.comments : []).map(normalizeComment).filter(Boolean).slice(0, 50),
    reviews: (Array.isArray(info.reviews) ? info.reviews : []).map(normalizeComment).filter(Boolean).slice(0, 50),
    files: (Array.isArray(info.files) ? info.files : [])
      .map((file) => ({
        path: String(file?.path || ''),
        additions: Number(file?.additions) || 0,
        deletions: Number(file?.deletions) || 0,
      }))
      .filter((file) => file.path)
      .slice(0, 100),
    commits: (Array.isArray(info.commits) ? info.commits : [])
      .map((commit) => normalizePrCommit(commit, repo.fullName))
      .filter(Boolean)
      .slice(0, 50),
  };
  return { repo, gitRoot, number: prNumber, pr, diff, truncated, diffError, inlineComments, repoLabels };
}

/** Add one inline review comment on a Pull Request file line. */
export async function addPullRequestLineComment(
  rawPath,
  number,
  { body, path: filePath, line, side = 'RIGHT', commitId = '' } = {},
  { env = process.env, run = defaultRun, timeoutMs = 30000 } = {},
) {
  const prNumber = validatePrNumber(number);
  const cleanBody = String(body ?? '').trim();
  if (!cleanBody || cleanBody.length > 10000) {
    throw httpError(400, '行内评论不能为空且最多 10000 个字符', 'INVALID_BODY');
  }
  const cleanFile = String(filePath ?? '').trim();
  if (!cleanFile || cleanFile.length > 500 || /[\u0000-\u001f\u007f]/.test(cleanFile)) {
    throw httpError(400, '评论文件路径不合法', 'INVALID_FILE');
  }
  const lineNo = Number(line);
  if (!Number.isInteger(lineNo) || lineNo < 1 || lineNo > 1000000) {
    throw httpError(400, '评论行号不合法', 'INVALID_LINE');
  }
  const cleanSide = String(side || 'RIGHT').trim().toUpperCase();
  if (cleanSide !== 'LEFT' && cleanSide !== 'RIGHT') {
    throw httpError(400, '评论 side 必须为 LEFT 或 RIGHT', 'INVALID_SIDE');
  }
  let commit = String(commitId || '').trim();
  if (commit && !/^[0-9a-fA-F]{7,40}$/.test(commit)) {
    throw httpError(400, 'commitId 不合法', 'INVALID_COMMIT');
  }
  const { gitRoot, repo } = await projectGithubContext(rawPath, env, run);
  const gh = ghCommand(env);
  if (!commit) {
    try {
      const res = await run(
        gh,
        ['pr', 'view', String(prNumber), '-R', repo.fullName, '--json', 'headRefOid'],
        ghOptions(env, gitRoot),
      );
      commit = String(JSON.parse(res.stdout || '{}').headRefOid || '');
    } catch {
      commit = '';
    }
  }
  if (!commit) throw httpError(502, '无法获取 Pull Request 的头提交 SHA', 'PR_HEAD_FAILED');
  const endpoint = `repos/${repo.fullName}/pulls/${prNumber}/comments`;
  let stdout = '';
  try {
    const res = await run(
      gh,
      [
        'api',
        '--method',
        'POST',
        endpoint,
        '-f',
        `body=${cleanBody}`,
        '-f',
        `path=${cleanFile}`,
        '-F',
        `line=${lineNo}`,
        '-f',
        `side=${cleanSide}`,
        '-f',
        `commit_id=${commit}`,
      ],
      ghOptions(env, gitRoot, timeoutMs),
    );
    stdout = res.stdout || '';
  } catch (err) {
    throw httpError(502, `添加行内评论失败：${commandFailure(err)}`, 'PR_COMMENT_FAILED');
  }
  let url = null;
  let id = null;
  try {
    const parsed = JSON.parse(stdout || '{}');
    url = parsed.html_url || null;
    id = parsed.id || null;
  } catch {
    // ignore non-JSON output
  }
  return {
    ok: true,
    number: prNumber,
    repo: repo.fullName,
    path: cleanFile,
    line: lineNo,
    side: cleanSide,
    id,
    url,
  };
}

/** Read one Issue with body, assignees, labels and comments (read-only). */
export async function getIssueDetails(rawPath, number, { env = process.env, run = defaultRun } = {}) {
  const issueNumber = validateIssueNumber(number);
  const { gitRoot, repo } = await projectGithubContext(rawPath, env, run);
  const gh = ghCommand(env);
  const [issueResult, labelsResult] = await Promise.allSettled([
    run(
      gh,
      [
        'issue',
        'view',
        String(issueNumber),
        '-R',
        repo.fullName,
        '--json',
        'number,title,state,stateReason,author,labels,assignees,body,createdAt,updatedAt,url,comments',
      ],
      ghOptions(env, gitRoot, 30000),
    ),
    run(
      gh,
      ['api', `repos/${repo.fullName}/labels?per_page=100`],
      ghOptions(env, gitRoot, 20000),
    ),
  ]);
  if (issueResult.status === 'rejected') {
    throw httpError(502, `读取 Issue 失败：${commandFailure(issueResult.reason)}`, 'ISSUE_VIEW_FAILED');
  }
  let info;
  try {
    info = JSON.parse(issueResult.value.stdout || '{}');
  } catch {
    throw httpError(502, '读取 Issue 失败：无法解析 gh 输出', 'ISSUE_VIEW_FAILED');
  }
  const pickNames = (value, limit) =>
    (Array.isArray(value) ? value : [])
      .map((item) => (typeof item === 'string' ? item : item?.login || item?.name))
      .filter(Boolean)
      .slice(0, limit);
  let repoLabels = [];
  if (labelsResult.status === 'fulfilled') {
    try {
      repoLabels = pickNames(JSON.parse(labelsResult.value.stdout || '[]'), 200);
    } catch {
      repoLabels = [];
    }
  }
  const issue = {
    number: Number(info.number) || issueNumber,
    title: String(info.title || ''),
    state: String(info.state || ''),
    stateReason: info.stateReason || null,
    author: info.author?.login || '',
    authorName: info.author?.name || '',
    labels: pickNames(info.labels, 30),
    assignees: pickNames(info.assignees, 20),
    body: String(info.body || '').slice(0, 30000),
    createdAt: info.createdAt || null,
    updatedAt: info.updatedAt || null,
    url: String(info.url || ''),
    comments: (Array.isArray(info.comments) ? info.comments : []).map(normalizeComment).filter(Boolean).slice(0, 50),
  };
  return { repo, gitRoot, number: issueNumber, issue, repoLabels };
}

function validateIssueNumber(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0 || n > 1e9) {
    throw httpError(400, 'Issue 编号不合法', 'INVALID_ISSUE');
  }
  return n;
}

function notificationHtmlUrl(subject, repo) {
  const apiUrl = String(subject?.url || '');
  const fullName = repo?.full_name || '';
  const repoUrl = repo?.html_url || (fullName ? `https://github.com/${fullName}` : 'https://github.com/notifications');
  const match = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/(issues|pulls|commits|discussions|releases)\/([^/?#]+)$/.exec(apiUrl);
  if (!match) return repoUrl;
  const [, owner, name, kind, id] = match;
  if (kind === 'releases') return `https://github.com/${owner}/${name}/releases`;
  const segment = { issues: 'issues', pulls: 'pull', commits: 'commit', discussions: 'discussions' }[kind] || kind;
  return `https://github.com/${owner}/${name}/${segment}/${id}`;
}

function normalizeGithubNotification(item) {
  if (!item || typeof item !== 'object') return null;
  const id = String(item.id || '');
  if (!id) return null;
  const subject = item.subject && typeof item.subject === 'object' ? item.subject : {};
  const repo = item.repository && typeof item.repository === 'object' ? item.repository : {};
  return {
    id,
    unread: Boolean(item.unread),
    reason: String(item.reason || ''),
    updatedAt: item.updated_at || item.last_read_at || null,
    title: String(subject.title || '(无标题)'),
    type: String(subject.type || ''),
    repository: String(repo.full_name || repo.name || ''),
    repositoryUrl: String(repo.html_url || (repo.full_name ? `https://github.com/${repo.full_name}` : '')),
    url: notificationHtmlUrl(subject, repo),
  };
}

/** Read unread GitHub notifications through `gh api notifications`. */
export async function listGithubNotifications(
  { env = process.env, run = defaultRun, limit = 20 } = {},
) {
  const count = Math.max(1, Math.min(50, Number(limit) || 20));
  const gh = ghCommand(env);
  const auth = await checkGhAuth({ env, run, gh });
  if (!auth.authenticated) {
    return {
      available: auth.available !== false,
      authenticated: false,
      reason: auth.reason || '未登录 GitHub CLI',
      notifications: [],
      unreadCount: 0,
      error: null,
      checkedAt: Date.now(),
    };
  }
  let raw;
  try {
    const res = await run(gh, ['api', `notifications?all=false&per_page=${count}`], {
      env: { ...env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
      timeout: 20000,
    });
    raw = JSON.parse(res.stdout || '[]');
  } catch (err) {
    return {
      available: true,
      authenticated: true,
      notifications: [],
      unreadCount: 0,
      error: `读取 GitHub 通知失败：${commandFailure(err)}`,
      checkedAt: Date.now(),
    };
  }
  const notifications = (Array.isArray(raw) ? raw : [])
    .map(normalizeGithubNotification)
    .filter(Boolean)
    .slice(0, count);
  return {
    available: true,
    authenticated: true,
    notifications,
    unreadCount: notifications.filter((item) => item.unread).length,
    error: null,
    checkedAt: Date.now(),
  };
}

/** Mark all GitHub notifications (or one thread with `id`) as read. */
export async function markGithubNotificationsRead(
  { id = null } = {},
  { env = process.env, run = defaultRun } = {},
) {
  const gh = ghCommand(env);
  const threadId = id === null || id === undefined || id === '' ? '' : String(id).trim();
  if (threadId && !/^[A-Za-z0-9_-]{1,100}$/.test(threadId)) {
    throw httpError(400, '通知线程 ID 不合法', 'INVALID_NOTIFICATION');
  }
  const auth = await checkGhAuth({ env, run, gh });
  if (!auth.authenticated) {
    throw httpError(400, auth.reason || '未登录 GitHub CLI', 'GH_AUTH_REQUIRED');
  }
  const endpoint = threadId ? `notifications/threads/${threadId}` : 'notifications';
  let stdout = '';
  try {
    const res = await run(gh, ['api', '--method', 'PUT', endpoint], {
      env: { ...env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
      timeout: 20000,
    });
    stdout = res.stdout || '';
  } catch (err) {
    throw httpError(502, `标记通知已读失败：${commandFailure(err)}`, 'NOTIFICATIONS_READ_FAILED');
  }
  return { ok: true, all: !threadId, id: threadId || null, output: stdout.trim().slice(0, 1000) };
}

function normalizeWorkflowJob(job) {
  if (!job || typeof job !== 'object') return null;
  const steps = Array.isArray(job.steps)
    ? job.steps
        .map((step) => ({
          number: Number(step?.number) || 0,
          name: String(step?.name || ''),
          status: String(step?.status || ''),
          conclusion: step?.conclusion || null,
          startedAt: step?.startedAt || null,
          completedAt: step?.completedAt || null,
        }))
        .filter((step) => step.name)
        .slice(0, 100)
    : [];
  return {
    id: job.databaseId || null,
    name: String(job.name || ''),
    status: String(job.status || ''),
    conclusion: job.conclusion || null,
    startedAt: job.startedAt || null,
    completedAt: job.completedAt || null,
    steps,
  };
}

/** Read one Actions run with jobs/steps and (when failed) failed-step logs. */
export async function getWorkflowRunDetails(
  rawPath,
  runId,
  { env = process.env, run = defaultRun, maxLogBytes = 256 * 1024 } = {},
) {
  const idText = String(runId ?? '').trim();
  if (!/^\d{1,20}$/.test(idText)) throw httpError(400, 'Actions 运行 ID 不合法', 'INVALID_RUN');
  const { gitRoot, repo } = await projectGithubContext(rawPath, env, run);
  const gh = ghCommand(env);
  let info;
  try {
    const res = await run(
      gh,
      [
        'run',
        'view',
        idText,
        '-R',
        repo.fullName,
        '--json',
        'databaseId,name,workflowName,displayTitle,status,conclusion,headBranch,headSha,event,createdAt,updatedAt,url,jobs',
      ],
      ghOptions(env, gitRoot, 45000),
    );
    info = JSON.parse(res.stdout || '{}');
  } catch (err) {
    throw httpError(502, `读取 Actions 运行失败：${commandFailure(err)}`, 'RUN_VIEW_FAILED');
  }
  const jobs = (Array.isArray(info.jobs) ? info.jobs : []).map(normalizeWorkflowJob).filter(Boolean).slice(0, 50);
  const failedConclusion = ['failure', 'timed_out', 'startup_failure', 'action_required'].includes(info.conclusion);
  const failedJob = jobs.some((job) => ['failure', 'timed_out', 'cancelled'].includes(job.conclusion));
  let failedLog = '';
  let logTruncated = false;
  let logError = null;
  if (failedConclusion || failedJob) {
    try {
      const res = await runForTruncatedOutput(
        run,
        gh,
        ['run', 'view', idText, '-R', repo.fullName, '--log-failed'],
        ghOptions(env, gitRoot, 60000),
        maxLogBytes,
      );
      const cut = truncateUtf8(res.stdout, maxLogBytes);
      failedLog = cut.text;
      logTruncated = cut.truncated || res.overflow;
    } catch (err) {
      logError = commandFailure(err);
    }
  }
  const actionRun = {
    id: info.databaseId || idText,
    workflow: info.workflowName || info.name || 'Workflow',
    name: info.name || '',
    title: info.displayTitle || '',
    status: info.status || '',
    conclusion: info.conclusion || null,
    branch: info.headBranch || '',
    sha: info.headSha || '',
    event: info.event || '',
    createdAt: info.createdAt || null,
    updatedAt: info.updatedAt || null,
    url: info.url || '',
    jobs,
  };
  return {
    repo,
    gitRoot,
    id: idText,
    run: actionRun,
    failedLog,
    logTruncated,
    logError,
    logAvailable: Boolean(failedLog.trim()),
  };
}

/** Cancel a queued or in-progress Actions run. */
export async function cancelWorkflowRun(
  rawPath,
  runId,
  { force = false } = {},
  { env = process.env, run = defaultRun, timeoutMs = 30000 } = {},
) {
  const idText = String(runId ?? '').trim();
  if (!/^\d{1,20}$/.test(idText)) throw httpError(400, 'Actions 运行 ID 不合法', 'INVALID_RUN');
  const { gitRoot, repo } = await projectGithubContext(rawPath, env, run);
  const args = ['run', 'cancel', idText, '-R', repo.fullName];
  if (force === true) args.push('--force');
  let stdout = '';
  try {
    const res = await run(ghCommand(env), args, ghOptions(env, gitRoot, timeoutMs));
    stdout = res.stdout || '';
  } catch (err) {
    throw httpError(502, `取消 Actions 运行失败：${commandFailure(err)}`, 'RUN_CANCEL_FAILED');
  }
  return {
    ok: true,
    id: idText,
    repo: repo.fullName,
    forced: force === true,
    output: stdout.trim().slice(0, 2000),
  };
}

/** Re-run an Actions run (optionally only failed jobs). */
export async function rerunWorkflowRun(
  rawPath,
  runId,
  { failedOnly = false } = {},
  { env = process.env, run = defaultRun, timeoutMs = 30000 } = {},
) {
  const idText = String(runId ?? '').trim();
  if (!/^\d{1,20}$/.test(idText)) throw httpError(400, 'Actions 运行 ID 不合法', 'INVALID_RUN');
  const { gitRoot, repo } = await projectGithubContext(rawPath, env, run);
  const args = ['run', 'rerun', idText, '-R', repo.fullName];
  if (failedOnly) args.push('--failed');
  let stdout = '';
  try {
    const res = await run(ghCommand(env), args, ghOptions(env, gitRoot, timeoutMs));
    stdout = res.stdout || '';
  } catch (err) {
    throw httpError(502, `重新运行 Actions 失败：${commandFailure(err)}`, 'RUN_RERUN_FAILED');
  }
  return {
    ok: true,
    id: idText,
    failedOnly: Boolean(failedOnly),
    repo: repo.fullName,
    output: stdout.trim().slice(0, 2000),
  };
}

function ghOptions(env, cwd, timeout = 30000) {
  return { env: { ...env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' }, cwd, timeout };
}

function validateBranchParam(value, label) {
  const branch = String(value ?? '').trim();
  if (!branch) return '';
  if (branch.length > 200 || !/^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]+$/.test(branch)) {
    throw httpError(400, `${label}不合法`, 'INVALID_BRANCH');
  }
  return branch;
}

/** Create a Pull Request from the current pushed branch using `gh pr create`. */
export async function createPullRequest(
  rawPath,
  { title, body, base, draft } = {},
  { env = process.env, run = defaultRun, timeoutMs = 60000 } = {},
) {
  const cleanTitle = String(title ?? '').trim();
  if (!cleanTitle || cleanTitle.length > 256) throw httpError(400, 'PR 标题不能为空且最多 256 个字符', 'INVALID_TITLE');
  const cleanBody = String(body ?? '').trim();
  if (cleanBody.length > 20000) throw httpError(400, 'PR 描述最多 20000 个字符', 'INVALID_BODY');
  const cleanBase = validateBranchParam(base, '目标分支');
  const { gitRoot, repo } = await projectGithubContext(rawPath, env, run);
  let currentBranch = '';
  try {
    const res = await run(gitCommand(env), ['branch', '--show-current'], { env, cwd: gitRoot, timeout: 10000 });
    currentBranch = res.stdout.trim();
  } catch {
    currentBranch = '';
  }
  if (!currentBranch) throw httpError(400, '当前处于游离 HEAD，无法创建 Pull Request', 'DETACHED_HEAD');
  const args = ['pr', 'create', '--title', cleanTitle, '--body', cleanBody];
  if (cleanBase) args.push('--base', cleanBase);
  if (draft) args.push('--draft');
  let stdout;
  try {
    const res = await run(ghCommand(env), args, ghOptions(env, gitRoot, timeoutMs));
    stdout = res.stdout || '';
  } catch (err) {
    throw httpError(502, `创建 Pull Request 失败：${commandFailure(err)}`, 'PR_CREATE_FAILED');
  }
  const match = /https:\/\/github\.com\/\S+\/pull\/\d+/.exec(stdout);
  return {
    ok: true,
    url: match ? match[0] : null,
    branch: currentBranch,
    repo: repo.fullName,
    output: stdout.trim().slice(0, 2000),
  };
}

/** Submit a Pull Request review (`comment`, `approve` or `request-changes`). */
export async function submitPullRequestReview(
  rawPath,
  number,
  { action, body } = {},
  { env = process.env, run = defaultRun, timeoutMs = 30000 } = {},
) {
  const prNumber = validatePrNumber(number);
  const flag = { comment: '--comment', approve: '--approve', 'request-changes': '--request-changes' }[action];
  if (!flag) throw httpError(400, '不支持的审查操作', 'INVALID_ACTION');
  const cleanBody = String(body ?? '').trim();
  if (cleanBody.length > 20000) throw httpError(400, '审查内容最多 20000 个字符', 'INVALID_BODY');
  if ((action === 'comment' || action === 'request-changes') && !cleanBody) {
    throw httpError(400, '评论或请求修改时必须填写审查内容', 'INVALID_BODY');
  }
  const { gitRoot, repo } = await projectGithubContext(rawPath, env, run);
  const args = ['pr', 'review', String(prNumber), flag];
  if (cleanBody) args.push('--body', cleanBody);
  let stdout;
  try {
    const res = await run(ghCommand(env), args, ghOptions(env, gitRoot, timeoutMs));
    stdout = res.stdout || '';
  } catch (err) {
    throw httpError(502, `提交 Pull Request 审查失败：${commandFailure(err)}`, 'PR_REVIEW_FAILED');
  }
  return {
    ok: true,
    number: prNumber,
    action,
    repo: repo.fullName,
    output: stdout.trim().slice(0, 2000),
  };
}

/** Convert a Pull Request between draft and ready-for-review. */
export async function setPullRequestDraft(
  rawPath,
  number,
  draft,
  { env = process.env, run = defaultRun, timeoutMs = 30000 } = {},
) {
  const prNumber = validatePrNumber(number);
  if (typeof draft !== 'boolean') throw httpError(400, 'draft 必须为布尔值', 'INVALID_DRAFT');
  const { gitRoot, repo } = await projectGithubContext(rawPath, env, run);
  const args = ['pr', 'ready', String(prNumber)];
  if (draft) args.push('--undo');
  args.push('-R', repo.fullName);
  let stdout = '';
  try {
    const res = await run(ghCommand(env), args, ghOptions(env, gitRoot, timeoutMs));
    stdout = res.stdout || '';
  } catch (err) {
    throw httpError(502, `切换 PR 草稿状态失败：${commandFailure(err)}`, 'PR_DRAFT_FAILED');
  }
  return { ok: true, number: prNumber, draft, repo: repo.fullName, output: stdout.trim().slice(0, 2000) };
}

/** Close or reopen a Pull Request with gh pr close / gh pr reopen. */
export async function setPullRequestState(
  rawPath,
  number,
  { state, deleteBranch = false } = {},
  { env = process.env, run = defaultRun, timeoutMs = 30000 } = {},
) {
  const prNumber = validatePrNumber(number);
  const action = state === 'close' || state === 'closed' ? 'close' : state === 'reopen' || state === 'open' ? 'reopen' : '';
  if (!action) throw httpError(400, '不支持的 Pull Request 状态操作', 'INVALID_STATE');
  if (action === 'reopen' && deleteBranch) {
    throw httpError(400, '重新打开 Pull Request 时不能删除分支', 'INVALID_DELETE_BRANCH');
  }
  const { gitRoot, repo } = await projectGithubContext(rawPath, env, run);
  const args = ['pr', action, String(prNumber), '-R', repo.fullName];
  if (action === 'close' && deleteBranch === true) args.push('--delete-branch');
  let stdout = '';
  try {
    const res = await run(ghCommand(env), args, ghOptions(env, gitRoot, timeoutMs));
    stdout = res.stdout || '';
  } catch (err) {
    throw httpError(
      502,
      `${action === 'close' ? '关闭' : '重新打开'} Pull Request 失败：${commandFailure(err)}`,
      'PR_STATE_FAILED',
    );
  }
  return {
    ok: true,
    number: prNumber,
    state: action === 'close' ? 'closed' : 'open',
    deleteBranch: action === 'close' && deleteBranch === true,
    repo: repo.fullName,
    output: stdout.trim().slice(0, 2000),
  };
}

function cleanLabelList(value, label) {
  const raw = Array.isArray(value) ? value : String(value ?? '').split(',');
  const result = [];
  for (const item of raw) {
    const text = String(item ?? '').trim();
    if (!text) continue;
    if (text.length > 100 || /[\x00-\x1f\x7f]/.test(text)) {
      throw httpError(400, `${label}不合法`, 'INVALID_LABEL');
    }
    if (!result.includes(text)) result.push(text);
    if (result.length > 20) throw httpError(400, `${label}最多 20 个`, 'INVALID_LABEL');
  }
  return result;
}

function cleanReviewerList(value) {
  const raw = Array.isArray(value) ? value : String(value ?? '').split(',');
  const result = [];
  for (const item of raw) {
    const text = String(item ?? '').trim();
    if (!text) continue;
    if (!/^(?:@copilot|[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.test(text)) {
      throw httpError(400, `审查人不合法：${text}`, 'INVALID_REVIEWER');
    }
    if (!result.includes(text)) result.push(text);
    if (result.length > 20) throw httpError(400, '审查人最多 20 个', 'INVALID_REVIEWER');
  }
  return result;
}

/** Add/remove labels and choose/remove requested reviewers with gh pr edit. */
export async function editPullRequest(
  rawPath,
  number,
  { addLabels, removeLabels, addReviewers, removeReviewers } = {},
  { env = process.env, run = defaultRun, timeoutMs = 30000 } = {},
) {
  const prNumber = validatePrNumber(number);
  const cleanAddLabels = cleanLabelList(addLabels, '标签');
  const cleanRemoveLabels = cleanLabelList(removeLabels, '标签');
  const cleanAddReviewers = cleanReviewerList(addReviewers);
  const cleanRemoveReviewers = cleanReviewerList(removeReviewers);
  if (!cleanAddLabels.length && !cleanRemoveLabels.length && !cleanAddReviewers.length && !cleanRemoveReviewers.length) {
    throw httpError(400, '没有指定要修改的标签或审查人', 'INVALID_EDIT');
  }
  const { gitRoot, repo } = await projectGithubContext(rawPath, env, run);
  const args = ['pr', 'edit', String(prNumber), '-R', repo.fullName];
  for (const label of cleanAddLabels) args.push('--add-label', label);
  for (const label of cleanRemoveLabels) args.push('--remove-label', label);
  for (const reviewer of cleanAddReviewers) args.push('--add-reviewer', reviewer);
  for (const reviewer of cleanRemoveReviewers) args.push('--remove-reviewer', reviewer);
  let stdout = '';
  try {
    const res = await run(ghCommand(env), args, ghOptions(env, gitRoot, timeoutMs));
    stdout = res.stdout || '';
  } catch (err) {
    throw httpError(502, `更新 PR 标签/审查人失败：${commandFailure(err)}`, 'PR_EDIT_FAILED');
  }
  return {
    ok: true,
    number: prNumber,
    repo: repo.fullName,
    operations: {
      addLabels: cleanAddLabels,
      removeLabels: cleanRemoveLabels,
      addReviewers: cleanAddReviewers,
      removeReviewers: cleanRemoveReviewers,
    },
    output: stdout.trim().slice(0, 2000),
  };
}

/** Merge a Pull Request using gh pr merge. */
export async function mergePullRequest(
  rawPath,
  number,
  { method = 'merge', deleteBranch = false } = {},
  { env = process.env, run = defaultRun, timeoutMs = 60000 } = {},
) {
  const prNumber = validatePrNumber(number);
  const cleanMethod = String(method || 'merge').trim();
  if (!['merge', 'squash', 'rebase'].includes(cleanMethod)) {
    throw httpError(400, '不支持的合并方式', 'INVALID_MERGE_METHOD');
  }
  const { gitRoot, repo } = await projectGithubContext(rawPath, env, run);
  const args = ['pr', 'merge', String(prNumber), `--${cleanMethod}`, '-R', repo.fullName];
  if (deleteBranch) args.push('--delete-branch');
  let stdout;
  try {
    const res = await run(ghCommand(env), args, ghOptions(env, gitRoot, timeoutMs));
    stdout = res.stdout || '';
  } catch (err) {
    throw httpError(502, `合并 Pull Request 失败：${commandFailure(err)}`, 'PR_MERGE_FAILED');
  }
  return {
    ok: true,
    number: prNumber,
    method: cleanMethod,
    deleteBranch: Boolean(deleteBranch),
    repo: repo.fullName,
    output: stdout.trim().slice(0, 2000),
  };
}

/** Check out a Pull Request branch locally using gh pr checkout. */
export async function checkoutPullRequest(
  rawPath,
  number,
  { env = process.env, run = defaultRun, timeoutMs = 60000 } = {},
) {
  const prNumber = validatePrNumber(number);
  const { gitRoot, repo } = await projectGithubContext(rawPath, env, run);
  let stdout;
  try {
    const res = await run(ghCommand(env), ['pr', 'checkout', String(prNumber), '-R', repo.fullName], ghOptions(env, gitRoot, timeoutMs));
    stdout = res.stdout || '';
  } catch (err) {
    throw httpError(502, `Checkout Pull Request 失败：${commandFailure(err)}`, 'PR_CHECKOUT_FAILED');
  }
  return { ok: true, number: prNumber, repo: repo.fullName, output: stdout.trim().slice(0, 2000) };
}

function cleanIssueTitle(value) {
  const title = String(value ?? '').trim();
  if (!title || title.length > 256 || /\r|\n/.test(title)) {
    throw httpError(400, 'Issue 标题不能为空且最多 256 个字符', 'INVALID_TITLE');
  }
  return title;
}

function cleanIssueBody(value, { required = false } = {}) {
  const body = String(value ?? '').trim();
  if (body.length > 20000) throw httpError(400, '内容最多 20000 个字符', 'INVALID_BODY');
  if (required && !body) throw httpError(400, '评论内容不能为空', 'INVALID_BODY');
  return body;
}

/** Create a GitHub Issue with gh issue create. */
export async function createIssue(
  rawPath,
  { title, body } = {},
  { env = process.env, run = defaultRun, timeoutMs = 60000 } = {},
) {
  const cleanTitle = cleanIssueTitle(title);
  const cleanBody = cleanIssueBody(body);
  const { gitRoot, repo } = await projectGithubContext(rawPath, env, run);
  const args = ['issue', 'create', '-R', repo.fullName, '--title', cleanTitle, '--body', cleanBody];
  let stdout;
  try {
    const res = await run(ghCommand(env), args, ghOptions(env, gitRoot, timeoutMs));
    stdout = res.stdout || '';
  } catch (err) {
    throw httpError(502, `创建 Issue 失败：${commandFailure(err)}`, 'ISSUE_CREATE_FAILED');
  }
  const url = /https:\/\/github\.com\/[^\s]+\/issues\/\d+/.exec(stdout)?.[0] || '';
  const numberMatch = /\/issues\/(\d+)/.exec(url);
  return {
    ok: true,
    repo: repo.fullName,
    url,
    number: numberMatch ? Number(numberMatch[1]) : null,
    output: stdout.trim().slice(0, 2000),
  };
}

/** Add a comment to an Issue. */
export async function addIssueComment(
  rawPath,
  number,
  body,
  { env = process.env, run = defaultRun, timeoutMs = 30000 } = {},
) {
  const issueNumber = validateIssueNumber(number);
  const cleanBody = cleanIssueBody(body, { required: true });
  const { gitRoot, repo } = await projectGithubContext(rawPath, env, run);
  let stdout;
  try {
    const res = await run(
      ghCommand(env),
      ['issue', 'comment', String(issueNumber), '-R', repo.fullName, '--body', cleanBody],
      ghOptions(env, gitRoot, timeoutMs),
    );
    stdout = res.stdout || '';
  } catch (err) {
    throw httpError(502, `评论 Issue 失败：${commandFailure(err)}`, 'ISSUE_COMMENT_FAILED');
  }
  return { ok: true, number: issueNumber, repo: repo.fullName, output: stdout.trim().slice(0, 2000) };
}

/** Close or reopen an Issue, optionally with a closing comment. */
export async function setIssueState(
  rawPath,
  number,
  { state, comment } = {},
  { env = process.env, run = defaultRun, timeoutMs = 30000 } = {},
) {
  const issueNumber = validateIssueNumber(number);
  const action = state === 'close' || state === 'closed' ? 'close' : state === 'reopen' || state === 'open' ? 'reopen' : '';
  if (!action) throw httpError(400, '不支持的 Issue 状态操作', 'INVALID_STATE');
  const cleanComment = cleanIssueBody(comment);
  const { gitRoot, repo } = await projectGithubContext(rawPath, env, run);
  const args = ['issue', action, String(issueNumber), '-R', repo.fullName];
  if (cleanComment) args.push('--comment', cleanComment);
  let stdout;
  try {
    const res = await run(ghCommand(env), args, ghOptions(env, gitRoot, timeoutMs));
    stdout = res.stdout || '';
  } catch (err) {
    throw httpError(502, `更新 Issue 状态失败：${commandFailure(err)}`, 'ISSUE_STATE_FAILED');
  }
  return {
    ok: true,
    number: issueNumber,
    state: action === 'close' ? 'closed' : 'open',
    repo: repo.fullName,
    output: stdout.trim().slice(0, 2000),
  };
}

function cleanAssigneeList(value, label = '指派人') {
  const raw = Array.isArray(value) ? value : String(value ?? '').split(',');
  const result = [];
  for (const item of raw) {
    const text = String(item ?? '').trim();
    if (!text) continue;
    if (
      !/^(?:@me|[A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))$/.test(text) ||
      text.includes('--') ||
      (text !== '@me' && text.endsWith('-'))
    ) {
      throw httpError(400, `指派人 GitHub 登录名不合法：${text}`, 'INVALID_ASSIGNEE');
    }
    if (!result.includes(text)) result.push(text);
    if (result.length > 10) throw httpError(400, '指派人最多 10 个', 'INVALID_ASSIGNEE');
  }
  return result;
}

/** Edit an Issue's title/body and add or remove labels/assignees with gh issue edit. */
export async function editIssue(
  rawPath,
  number,
  { title, body, addLabels, removeLabels, addAssignees, removeAssignees } = {},
  { env = process.env, run = defaultRun, timeoutMs = 30000 } = {},
) {
  const issueNumber = validateIssueNumber(number);
  const hasTitle = title !== undefined;
  const cleanTitle = hasTitle ? cleanIssueTitle(title) : '';
  const hasBody = body !== undefined;
  const cleanBody = hasBody ? cleanIssueBody(body) : '';
  const cleanAddLabels = cleanLabelList(addLabels, '标签');
  const cleanRemoveLabels = cleanLabelList(removeLabels, '标签');
  const cleanAddAssignees = cleanAssigneeList(addAssignees, '指派人');
  const cleanRemoveAssignees = cleanAssigneeList(removeAssignees, '指派人');
  if (
    !hasTitle &&
    !hasBody &&
    !cleanAddLabels.length &&
    !cleanRemoveLabels.length &&
    !cleanAddAssignees.length &&
    !cleanRemoveAssignees.length
  ) {
    throw httpError(400, '没有指定要修改的 Issue 内容', 'INVALID_EDIT');
  }
  const { gitRoot, repo } = await projectGithubContext(rawPath, env, run);
  const args = ['issue', 'edit', String(issueNumber), '-R', repo.fullName];
  if (hasTitle) args.push('--title', cleanTitle);
  if (hasBody) args.push('--body', cleanBody);
  for (const label of cleanAddLabels) args.push('--add-label', label);
  for (const label of cleanRemoveLabels) args.push('--remove-label', label);
  for (const assignee of cleanAddAssignees) args.push('--add-assignee', assignee);
  for (const assignee of cleanRemoveAssignees) args.push('--remove-assignee', assignee);
  let stdout = '';
  try {
    const res = await run(ghCommand(env), args, ghOptions(env, gitRoot, timeoutMs));
    stdout = res.stdout || '';
  } catch (err) {
    throw httpError(502, `更新 Issue 失败：${commandFailure(err)}`, 'ISSUE_EDIT_FAILED');
  }
  return {
    ok: true,
    number: issueNumber,
    repo: repo.fullName,
    operations: {
      title: hasTitle ? cleanTitle : null,
      body: hasBody ? cleanBody : null,
      addLabels: cleanAddLabels,
      removeLabels: cleanRemoveLabels,
      addAssignees: cleanAddAssignees,
      removeAssignees: cleanRemoveAssignees,
    },
    output: stdout.trim().slice(0, 2000),
  };
}
