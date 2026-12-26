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

function defaultRun(command, args, { env, cwd, timeout = 30000, maxBuffer = DEFAULT_MAX_BUFFER, input } = {}) {
  return runCommandCapture(command, args, {
    env: env || process.env,
    cwd,
    timeoutMs: timeout,
    maxBuffer,
    ...(input !== undefined ? { input } : {}),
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

const GITHUB_REST_PAGE_SIZE = 100;
const GITHUB_MAX_REST_PAGES = 50;
const GITHUB_MAX_THREAD_PAGES = 25;

function githubFailureDetails(err) {
  const rawText = [err?.stderr, err?.stdout, err?.message]
    .filter((part) => part !== undefined && part !== null && String(part) !== '')
    .map(String)
    .join('\n');
  const status = Number(err?.status ?? err?.statusCode ?? 0);
  const rateLimited =
    status === 429 ||
    /(?:(?:api\s+|secondary\s+)?rate[\s_-]*limit|too\s+many\s+requests|abuse\s+detection)/i.test(rawText);
  let resetAt = null;
  if (rateLimited) {
    const headerReset = /x-ratelimit-reset\s*[:=]\s*["']?(\d{9,13})/i.exec(rawText);
    const jsonReset = /"reset"\s*:\s*(\d{9,13})/.exec(rawText);
    const retryAfter = /retry-after\s*[:=]\s*["']?(\d{1,7})/i.exec(rawText);
    if (headerReset || jsonReset) {
      const value = Number((headerReset || jsonReset)[1]);
      resetAt = value < 1e12 ? value * 1000 : value;
    } else if (retryAfter) {
      resetAt = Date.now() + Number(retryAfter[1]) * 1000;
    }
  }
  return {
    rateLimited,
    resetAt,
    retryAfterSeconds: resetAt ? Math.max(0, Math.ceil((resetAt - Date.now()) / 1000)) : null,
    message: commandFailure(err),
  };
}

function githubFailureText(failure, fallback = '未知错误') {
  const base = failure?.message || fallback;
  if (!failure?.rateLimited) return base;
  const resetHint =
    failure.resetAt && Number.isFinite(failure.resetAt)
      ? `，约 ${Math.max(0, Math.ceil((failure.resetAt - Date.now()) / 1000))} 秒后重置`
      : '';
  return `GitHub API 已触发限流，请稍后重试${resetHint}（${base}）`;
}

async function resolveGithubRateLimit(run, gh, env, failure, timeout = 10000) {
  if (!failure?.rateLimited || failure.resetAt) return failure;
  try {
    const res = await run(gh, ['api', 'rate_limit'], {
      env: { ...env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
      timeout,
    });
    const parsed = JSON.parse(res?.stdout || '{}');
    for (const resource of [parsed?.resources?.graphql, parsed?.resources?.core, parsed?.rate]) {
      const reset = Number(resource?.reset);
      if (Number.isFinite(reset) && reset > 0) {
        const resetAt = reset < 1e12 ? reset * 1000 : reset;
        return { ...failure, resetAt, retryAfterSeconds: Math.max(0, Math.ceil((resetAt - Date.now()) / 1000)) };
      }
    }
  } catch {
    // Reset metadata is best-effort; the rate-limit error itself is still surfaced.
  }
  return failure;
}

async function fetchGithubRestList(run, gh, endpoint, options, maxPages = GITHUB_MAX_REST_PAGES) {
  const items = [];
  let page = 1;
  let truncated = false;
  for (;;) {
    const separator = endpoint.includes('?') ? '&' : '?';
    const res = await run(
      gh,
      ['api', `${endpoint}${separator}per_page=${GITHUB_REST_PAGE_SIZE}&page=${page}`],
      options,
    );
    let parsed;
    try {
      parsed = JSON.parse(res?.stdout || '[]');
    } catch {
      throw new Error('GitHub API 返回了无法解析的数据');
    }
    if (!Array.isArray(parsed)) throw new Error('GitHub API 返回了非列表数据');
    items.push(...parsed);
    if (parsed.length < GITHUB_REST_PAGE_SIZE) break;
    if (page >= maxPages) {
      truncated = true;
      break;
    }
    page += 1;
  }
  return { items, truncated };
}

const REVIEW_THREAD_FIELDS =
  'nodes{id isResolved isOutdated path line originalLine diffSide startLine startDiffSide comments(first:1){nodes{databaseId}}} pageInfo{hasNextPage endCursor}';

function reviewThreadsQuery(withAfter) {
  const afterDef = withAfter ? ',$after:String' : '';
  const afterArg = withAfter ? ',after:$after' : '';
  return `query($owner:String!,$name:String!,$number:Int!${afterDef}){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100${afterArg}){${REVIEW_THREAD_FIELDS}}}}}`;
}

async function fetchGithubReviewThreads(run, gh, repo, prNumber, env, gitRoot, maxPages = GITHUB_MAX_THREAD_PAGES) {
  const nodes = [];
  let cursor = null;
  let pageCount = 0;
  let truncated = false;
  for (;;) {
    const withAfter = Boolean(cursor);
    const args = ['api', 'graphql', '-f', `owner=${repo.owner}`, '-f', `name=${repo.name}`, '-F', `number=${prNumber}`];
    if (withAfter) args.push('-f', `after=${cursor}`);
    args.push('-f', `query=${reviewThreadsQuery(withAfter)}`);
    const res = await run(gh, args, ghOptions(env, gitRoot, 20000));
    let parsed;
    try {
      parsed = JSON.parse(res?.stdout || '{}');
    } catch {
      throw new Error('GitHub GraphQL 返回了无法解析的数据');
    }
    if (Array.isArray(parsed?.errors) && parsed.errors.length) {
      const message = parsed.errors
        .map((item) => String(item?.message || ''))
        .filter(Boolean)
        .join('; ');
      const err = new Error(message || 'GitHub GraphQL 返回错误');
      err.stderr = message;
      throw err;
    }
    const threads = parsed?.data?.repository?.pullRequest?.reviewThreads;
    if (Array.isArray(threads?.nodes)) nodes.push(...threads.nodes.filter(Boolean));
    pageCount += 1;
    const pageInfo = threads?.pageInfo;
    if (!pageInfo?.hasNextPage || !pageInfo?.endCursor) break;
    if (pageCount >= maxPages) {
      truncated = true;
      break;
    }
    cursor = String(pageInfo.endCursor);
  }
  return { nodes, truncated };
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
  if (!value.includes('://')) {
    const scp = /^([^@\s]+)@([^:\s]+:)(.*)$/.exec(value);
    return scp ? `${/^(?:git|ssh|hg)$/i.test(scp[1]) ? `${scp[1]}@` : ''}${scp[2]}${scp[3].split(/[?#]/)[0]}` : value;
  }
  try {
    const url = new URL(value);
    // Strip embedded credentials plus query/fragment tokens from displayed
    // remotes.
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    // Malformed URLs (e.g. invalid port) still must not expose userinfo.
    const withoutQuery = value.split(/[?#]/)[0];
    return withoutQuery.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, '$1');
  }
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

function normalizeLabelNames(raw, limit = 6) {
  return Array.isArray(raw)
    ? raw
        .map((label) => (typeof label === 'string' ? label : label?.name))
        .filter(Boolean)
        .slice(0, limit)
    : [];
}

function normalizeLoginNames(raw, limit = 6) {
  return Array.isArray(raw)
    ? raw
        .map((person) => (typeof person === 'string' ? person : person?.login || person?.name))
        .filter(Boolean)
        .slice(0, limit)
    : [];
}

function nonNegativeCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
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
    labels: normalizeLabelNames(item?.labels),
    reviewDecision: String(item?.reviewDecision || '').trim().toLowerCase(),
    additions: nonNegativeCount(item?.additions),
    deletions: nonNegativeCount(item?.deletions),
    changedFiles: nonNegativeCount(item?.changedFiles),
    mergeable: String(item?.mergeable || '').trim().toLowerCase(),
    updatedAt: item?.updatedAt || null,
  };
}

function normalizeIssue(item) {
  const number = Number(item?.number);
  if (!Number.isFinite(number) || number <= 0) return null;
  const milestone =
    typeof item?.milestone === 'string'
      ? item.milestone.trim()
      : String(item?.milestone?.title || '').trim();
  return {
    number,
    title: String(item?.title || ''),
    url: String(item?.url || ''),
    author: item?.author?.login || '',
    labels: normalizeLabelNames(item?.labels),
    assignees: normalizeLoginNames(item?.assignees),
    milestone,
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

export const GITHUB_PROJECT_LIST_MAX_LIMIT = 50;
export const GITHUB_PAGED_LIST_MAX_PAGE = 50;
export const GITHUB_PAGED_LIST_SCAN_MAX = 500;
const GITHUB_GRAPHQL_MAX_PAGE_SIZE = 100;
const GITHUB_GRAPHQL_PAGES_PER_LIST = 5;
const RUN_PAGE_CURSOR_PREFIX = 'runpage:';
const RUN_SEARCH_CURSOR_PREFIX = 'runsearch:';
const RUN_OFFSET_CURSOR_PREFIX = 'runoffset:';
export const GITHUB_RUN_STATUS_FILTERS = Object.freeze(['all', 'success', 'failure', 'in_progress', 'cancelled']);

export function normalizeGithubRunStatus(value) {
  return GITHUB_RUN_STATUS_FILTERS.includes(value) ? value : 'all';
}

/**
 * Read-only GitHub summary for a local project: origin remote, branch/dirty state,
 * latest commit, repository metadata, open PRs and recent Actions runs. Only GitHub
 * remotes trigger gh calls; local git info is returned even without gh login.
 */
export async function describeProjectGithub(rawPath, { env = process.env, run = defaultRun, limit = 5, state = 'open', runStatus = 'all', probeMore = false } = {}) {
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
  const count = Math.max(1, Math.min(GITHUB_PROJECT_LIST_MAX_LIMIT, Math.floor(Number(limit) || 5)));
  const fetchCount = probeMore ? Math.min(GITHUB_PROJECT_LIST_MAX_LIMIT + 1, count + 1) : count;
  const listState = ['open', 'closed', 'all'].includes(state) ? state : 'open';
  const actionStatus = normalizeGithubRunStatus(runStatus);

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
    hasMore: { prs: false, issues: false, runs: false },
    cursors: { prs: null, issues: null, runs: null },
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
  let cursorLists = null;
  try {
    cursorLists = await fetchProjectGithubListsCursor(parsed, {
      count,
      listState,
      actionStatus,
      env,
      run,
      cwd: gitRoot,
      gh,
    });
  } catch {
    cursorLists = null;
  }
  const legacyListPromise = { stdout: '[]' };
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
    cursorLists
      ? Promise.resolve(legacyListPromise)
      : run(
          gh,
          [
            'pr',
            'list',
            '-R',
            parsed.fullName,
            '--state',
            listState,
            '--limit',
            String(fetchCount),
            '--json',
            'number,title,url,isDraft,author,headRefName,updatedAt,labels,reviewDecision,additions,deletions,changedFiles,mergeable',
          ],
          ghOptions,
        ),
    cursorLists
      ? Promise.resolve(legacyListPromise)
      : run(
          gh,
          [
            'issue',
            'list',
            '-R',
            parsed.fullName,
            '--state',
            listState,
            '--limit',
            String(fetchCount),
            '--json',
            'number,title,url,author,labels,assignees,milestone,updatedAt',
          ],
          ghOptions,
        ),
    cursorLists
      ? Promise.resolve(legacyListPromise)
      : run(
          gh,
          [
            'run',
            'list',
            '-R',
            parsed.fullName,
            ...(actionStatus === 'all' ? [] : ['--status', actionStatus]),
            '--limit',
            String(fetchCount),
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
      const raw = Array.isArray(list) ? list : [];
      result.hasMore.prs = probeMore && raw.length > count;
      result.prs = raw.slice(0, count).map(normalizePullRequest).filter(Boolean);
    } catch {
      errors.push('无法解析 PR 列表');
    }
  } else {
    errors.push(`读取 PR 失败：${commandFailure(prRes.reason)}`);
  }

   if (issueRes.status === 'fulfilled') {
     try {
       const list = JSON.parse(issueRes.value.stdout || '[]');
       const raw = Array.isArray(list) ? list : [];
       result.hasMore.issues = probeMore && raw.length > count;
       result.issues = raw.slice(0, count).map(normalizeIssue).filter(Boolean);
     } catch {
       errors.push('无法解析 Issue 列表');
     }
   } else {
     errors.push(`读取 Issue 失败：${commandFailure(issueRes.reason)}`);
   }

    if (runRes.status === 'fulfilled') {
      try {
        const list = JSON.parse(runRes.value.stdout || '[]');
        const raw = Array.isArray(list) ? list : [];
        result.hasMore.runs = probeMore && raw.length > count;
        result.runs = raw.slice(0, count).map(normalizeWorkflowRun).filter(Boolean);
      } catch {
        errors.push('无法解析 Actions 运行记录');
     }
   } else {
     errors.push(`读取 Actions 运行记录失败：${commandFailure(runRes.reason)}`);
   }

  if (cursorLists) {
    result.prs = cursorLists.prs;
    result.issues = cursorLists.issues;
    result.runs = cursorLists.runs;
    result.hasMore = cursorLists.hasMore;
    result.cursors = cursorLists.cursors;
  }
  if (errors.length) result.error = errors.join('；');
  return result;
}

const GITHUB_PR_REVIEW_FILTERS = new Set(['all', 'review_required', 'changes_requested', 'approved', 'draft', 'conflicting']);
const GITHUB_ISSUE_QUICK_FILTERS = new Set(['all', 'assigned', 'unassigned', 'milestone', 'labeled', 'unlabeled']);

function normalizeGithubListKind(value) {
  if (!['prs', 'issues', 'runs'].includes(value)) {
    throw httpError(400, '列表类型不合法', 'INVALID_LIST_KIND');
  }
  return value;
}

function cleanGithubListSearch(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (text.length > 200 || /[\u0000-\u001f\u007f]/.test(text)) {
    throw httpError(400, '搜索内容不合法', 'INVALID_SEARCH');
  }
  return text;
}

function normalizeGithubListPaging(offset, limit) {
  const pageLimit = Math.max(1, Math.min(GITHUB_PAGED_LIST_MAX_PAGE, Math.floor(Number(limit) || 20)));
  const start = Math.max(0, Math.min(GITHUB_PAGED_LIST_SCAN_MAX, Math.floor(Number(offset) || 0)));
  return { pageLimit, start };
}

function githubPullRequestMatchesReviewFilter(pr, filter) {
  if (filter === 'all') return true;
  if (!pr) return false;
  if (filter === 'draft') return Boolean(pr.draft);
  if (filter === 'conflicting') return String(pr.mergeable || '').trim().toLowerCase() === 'conflicting';
  return String(pr.reviewDecision || '').trim().toLowerCase() === filter;
}

function githubIssueMatchesQuickFilter(issue, filter) {
  if (filter === 'all') return true;
  if (!issue) return false;
  const hasAssignees = Array.isArray(issue.assignees) && issue.assignees.length > 0;
  const hasLabels = Array.isArray(issue.labels) && issue.labels.length > 0;
  const hasMilestone = Boolean(String(issue.milestone || '').trim());
  if (filter === 'assigned') return hasAssignees;
  if (filter === 'unassigned') return !hasAssignees;
  if (filter === 'milestone') return hasMilestone;
  if (filter === 'labeled') return hasLabels;
  if (filter === 'unlabeled') return !hasLabels;
  return true;
}

function githubRunMatchesSearch(run, searchText) {
  const needle = searchText.toLocaleLowerCase();
  const haystack = [run.title, run.workflow, run.branch, run.id, run.status, run.conclusion, run.url]
    .filter((part) => part !== null && part !== undefined && String(part).trim())
    .join(' ')
    .toLocaleLowerCase();
  return haystack.includes(needle);
}

function runGithubGraphql(gh, query, variables, { env, run, cwd }) {
  const args = ['api', 'graphql', '-f', `query=${query}`];
  for (const [key, value] of Object.entries(variables || {})) {
    if (value === undefined || value === null || value === '') continue;
    args.push(typeof value === 'number' || typeof value === 'boolean' ? '-F' : '-f', `${key}=${value}`);
  }
  return run(gh, args, { env, cwd, timeout: 20000 }).then((res) => {
    let parsed;
    try {
      parsed = JSON.parse(res.stdout || '{}');
    } catch {
      throw new Error('无法解析 GraphQL 响应');
    }
    if (Array.isArray(parsed.errors) && parsed.errors.length) {
      const message = parsed.errors
        .map((error) => String(error?.message || '').trim())
        .filter(Boolean)
        .join('；');
      throw new Error(message || 'GraphQL 请求失败');
    }
    if (!parsed.data) throw new Error('GraphQL 响应缺少 data');
    return parsed.data;
  });
}

function githubPullRequestConnectionQuery(states) {
  const statesArg = states ? `,states:[${states}]` : '';
  return `query($owner:String!,$name:String!,$first:Int!,$after:String){repository(owner:$owner,name:$name){pullRequests(first:$first,after:$after${statesArg},orderBy:{field:CREATED_AT,direction:DESC}){pageInfo{hasNextPage endCursor} edges{cursor node{__typename number title url isDraft author{login} headRefName updatedAt labels(first:20){nodes{name}} reviewDecision additions deletions changedFiles mergeable}}}}}`;
}

function githubIssueConnectionQuery(states) {
  const statesArg = states ? `,states:[${states}]` : '';
  return `query($owner:String!,$name:String!,$first:Int!,$after:String){repository(owner:$owner,name:$name){issues(first:$first,after:$after${statesArg},orderBy:{field:CREATED_AT,direction:DESC}){pageInfo{hasNextPage endCursor} edges{cursor node{__typename number title url author{login} labels(first:20){nodes{name}} assignees(first:20){nodes{login}} milestone{title} updatedAt}}}}}`;
}

const GITHUB_PULL_REQUEST_SEARCH_QUERY =
  'query($q:String!,$first:Int!,$after:String){search(query:$q,type:ISSUE,first:$first,after:$after){pageInfo{hasNextPage endCursor} edges{cursor node{... on PullRequest{__typename number title url isDraft author{login} headRefName updatedAt labels(first:20){nodes{name}} reviewDecision additions deletions changedFiles mergeable}}}}}';

const GITHUB_ISSUE_SEARCH_QUERY =
  'query($q:String!,$first:Int!,$after:String){search(query:$q,type:ISSUE,first:$first,after:$after){pageInfo{hasNextPage endCursor} edges{cursor node{... on Issue{__typename number title url author{login} labels(first:20){nodes{name}} assignees(first:20){nodes{login}} milestone{title} updatedAt}}}}}';

function normalizeGraphqlPullRequest(node) {
  if (!node || node.__typename !== 'PullRequest') return null;
  return normalizePullRequest({
    ...node,
    labels: Array.isArray(node.labels?.nodes) ? node.labels.nodes.map((label) => label?.name).filter(Boolean) : [],
  });
}

function normalizeGraphqlIssue(node) {
  if (!node || node.__typename !== 'Issue') return null;
  return normalizeIssue({
    ...node,
    labels: Array.isArray(node.labels?.nodes) ? node.labels.nodes.map((label) => label?.name).filter(Boolean) : [],
    assignees: Array.isArray(node.assignees?.nodes) ? node.assignees.nodes.map((person) => person?.login).filter(Boolean) : [],
  });
}

async function fetchGithubGraphqlConnection(listKind, repo, { cursor, first, state, search, env, run, cwd, gh }) {
  const [owner, name] = String(repo.fullName || '').split('/');
  if (!owner || !name) throw new Error('仓库名不合法');
  const after = cursor || null;
  if (search) {
    const stateQualifier = state === 'closed' ? ' is:closed' : state === 'all' ? '' : ' is:open';
    const q = `repo:${repo.fullName} is:${listKind === 'prs' ? 'pr' : 'issue'}${stateQualifier} ${search}`.trim();
    const query = listKind === 'prs' ? GITHUB_PULL_REQUEST_SEARCH_QUERY : GITHUB_ISSUE_SEARCH_QUERY;
    const data = await runGithubGraphql(gh, query, { q, first, after }, { env, run, cwd });
    const connection = data.search;
    if (!connection || !Array.isArray(connection.edges)) throw new Error('无效的 GraphQL 搜索响应');
    return connection;
  }
  if (listKind === 'prs') {
    const states = state === 'closed' ? 'CLOSED,MERGED' : state === 'all' ? '' : 'OPEN';
    const data = await runGithubGraphql(
      gh,
      githubPullRequestConnectionQuery(states),
      { owner, name, first, after },
      { env, run, cwd },
    );
    const connection = data.repository?.pullRequests;
    if (!connection || !Array.isArray(connection.edges)) throw new Error('无效的 GraphQL PR 响应');
    return connection;
  }
  const states = state === 'closed' ? 'CLOSED' : state === 'all' ? '' : 'OPEN';
  const data = await runGithubGraphql(
    gh,
    githubIssueConnectionQuery(states),
    { owner, name, first, after },
    { env, run, cwd },
  );
  const connection = data.repository?.issues;
  if (!connection || !Array.isArray(connection.edges)) throw new Error('无效的 GraphQL Issue 响应');
  return connection;
}

async function listGithubGraphqlItems(
  listKind,
  repo,
  { pageLimit, start = 0, cursor = '', state = 'open', search = '', filter = 'all', env, run, cwd, gh },
) {
  const filterActive =
    (listKind === 'prs' && filter !== 'all') || (listKind === 'issues' && filter !== 'all');
  const requestSize = filterActive ? GITHUB_GRAPHQL_MAX_PAGE_SIZE : pageLimit;
  if (
    cursor &&
    (String(cursor).startsWith(RUN_PAGE_CURSOR_PREFIX) ||
      String(cursor).startsWith(RUN_SEARCH_CURSOR_PREFIX) ||
      String(cursor).startsWith(RUN_OFFSET_CURSOR_PREFIX))
  ) {
    throw new Error('Actions 游标不能用于 PR / Issue 列表');
  }
  let after = cursor || null;
  let skip = after ? 0 : Math.max(0, Math.floor(Number(start) || 0));
  let first = requestSize;
  if (!after && skip > 0) {
    if (filterActive) {
      first = GITHUB_GRAPHQL_MAX_PAGE_SIZE;
    } else {
      if (skip + pageLimit > GITHUB_GRAPHQL_MAX_PAGE_SIZE) throw new Error('offset 超出游标引导范围');
      first = skip + pageLimit;
    }
  }
  const items = [];
  let scanned = 0;
  let pages = 0;
  while (pages < GITHUB_GRAPHQL_PAGES_PER_LIST) {
    const connection = await fetchGithubGraphqlConnection(listKind, repo, {
      cursor: after,
      first,
      state,
      search,
      env,
      run,
      cwd,
      gh,
    });
    const edges = Array.isArray(connection.edges) ? connection.edges : [];
    const pageInfo = connection.pageInfo || {};
    scanned += edges.length;
    for (let index = 0; index < edges.length; index += 1) {
      if (skip > 0) {
        skip -= 1;
        continue;
      }
      const edge = edges[index];
      const item =
        listKind === 'prs' ? normalizeGraphqlPullRequest(edge?.node) : normalizeGraphqlIssue(edge?.node);
      if (!item) continue;
      if (listKind === 'prs' && !githubPullRequestMatchesReviewFilter(item, filter)) continue;
      if (listKind === 'issues' && !githubIssueMatchesQuickFilter(item, filter)) continue;
      items.push(item);
      if (items.length >= pageLimit) {
        const remaining = index < edges.length - 1 || Boolean(pageInfo.hasNextPage);
        const nextCursor = remaining ? edge?.cursor || pageInfo.endCursor || null : null;
        if (remaining && !nextCursor) throw new Error('GraphQL 响应缺少游标');
        return { items, hasMore: Boolean(remaining && nextCursor), nextCursor, scanned };
      }
    }
    const nextAfter = pageInfo.endCursor || '';
    if (pageInfo.hasNextPage && nextAfter && nextAfter !== after) {
      after = nextAfter;
      pages += 1;
      first = requestSize;
      if (pages >= GITHUB_GRAPHQL_PAGES_PER_LIST) {
        return { items, hasMore: true, nextCursor: after, scanned };
      }
      continue;
    }
    return { items, hasMore: false, nextCursor: null, scanned };
  }
  return { items, hasMore: false, nextCursor: null, scanned };
}

function normalizeRestWorkflowRun(item) {
  if (!item || typeof item !== 'object') return null;
  return normalizeWorkflowRun({
    databaseId: item.id,
    workflowName: item.name,
    displayTitle: item.display_title,
    status: item.status,
    conclusion: item.conclusion,
    headBranch: item.head_branch,
    event: item.event,
    createdAt: item.created_at,
    url: item.html_url,
  });
}

function encodeRunSearchCursor(page, index) {
  return `${RUN_SEARCH_CURSOR_PREFIX}${Buffer.from(JSON.stringify({ page, index }), 'utf8').toString('base64url')}`;
}

function decodeRunCursor(cursor) {
  const text = String(cursor || '');
  if (text.startsWith(RUN_OFFSET_CURSOR_PREFIX)) {
    const offset = Math.floor(Number(text.slice(RUN_OFFSET_CURSOR_PREFIX.length)));
    return Number.isFinite(offset) && offset >= 0 ? { mode: 'offset', offset, page: 1, index: 0 } : null;
  }
  if (text.startsWith(RUN_PAGE_CURSOR_PREFIX)) {
    const page = Math.floor(Number(text.slice(RUN_PAGE_CURSOR_PREFIX.length)));
    return Number.isFinite(page) && page > 0 ? { mode: 'page', page, index: 0 } : null;
  }
  if (text.startsWith(RUN_SEARCH_CURSOR_PREFIX)) {
    try {
      const value = JSON.parse(Buffer.from(text.slice(RUN_SEARCH_CURSOR_PREFIX.length), 'base64url').toString('utf8'));
      const page = Math.floor(Number(value?.page));
      const index = Math.floor(Number(value?.index));
      if (Number.isFinite(page) && page > 0 && Number.isFinite(index) && index >= 0) {
        return { mode: 'search', page, index };
      }
    } catch {
      return null;
    }
  }
  return null;
}

async function fetchGithubActionsRestPage(repo, { page, perPage, actionStatus, env, run, cwd, gh }) {
  const params = new URLSearchParams({
    per_page: String(perPage),
    page: String(page),
  });
  if (actionStatus !== 'all') params.set('status', actionStatus);
  const endpoint = `repos/${repo.fullName}/actions/runs?${params.toString()}`;
  const res = await run(gh, ['api', endpoint], { env, cwd, timeout: 20000 });
  let parsed;
  try {
    parsed = JSON.parse(res.stdout || '{}');
  } catch {
    throw new Error('无法解析 Actions REST 响应');
  }
  if (!parsed || !Array.isArray(parsed.workflow_runs)) throw new Error('无效的 Actions REST 响应');
  return {
    runs: parsed.workflow_runs.map(normalizeRestWorkflowRun).filter(Boolean),
    rawCount: parsed.workflow_runs.length,
    total: Math.max(0, Number(parsed.total_count) || 0),
  };
}

async function listGithubActionsRest(
  repo,
  { pageLimit, start = 0, cursor = '', runStatus = 'all', search = '', env, run, cwd, gh },
) {
  const actionStatus = normalizeGithubRunStatus(runStatus);
  const searchText = String(search || '').trim();
  const decoded = decodeRunCursor(cursor);
  if (cursor && !decoded) throw new Error('无效的 Actions 游标');
  if (!searchText) {
    // Offset-based pagination always fetches fixed 100-run pages from GitHub
    // so page boundaries never drift with the caller's `limit`; a partially
    // consumed page is handled by skipping `offset % 100` and continuing with
    // an exact `runoffset:` cursor. Legacy `runpage:` cursors stay supported.
    const legacyPage = decoded?.mode === 'page' ? decoded.page : null;
    const effectiveStart =
      legacyPage !== null
        ? (legacyPage - 1) * GITHUB_GRAPHQL_MAX_PAGE_SIZE
        : decoded?.mode === 'offset'
          ? decoded.offset
          : start;
    const page = legacyPage !== null ? legacyPage : Math.floor(effectiveStart / GITHUB_GRAPHQL_MAX_PAGE_SIZE) + 1;
    const perPage = GITHUB_GRAPHQL_MAX_PAGE_SIZE;
    const skipInPage = effectiveStart - (page - 1) * perPage;
    const data = await fetchGithubActionsRestPage(repo, {
      page,
      perPage,
      actionStatus,
      env,
      run,
      cwd,
      gh,
    });
    const items = data.runs.slice(skipInPage, skipInPage + pageLimit);
    const consumedEnd = effectiveStart + items.length;
    const hasMore = data.rawCount > 0 && consumedEnd < data.total;
    return {
      items,
      hasMore,
      nextCursor: hasMore ? `${RUN_OFFSET_CURSOR_PREFIX}${consumedEnd}` : null,
      scanned: data.rawCount,
      total: data.total,
    };
  }
  let page = decoded?.mode === 'search' ? decoded.page : 1;
  let index = decoded?.mode === 'search' ? decoded.index : 0;
  if (!decoded && start > 0) {
    page = Math.floor(start / GITHUB_GRAPHQL_MAX_PAGE_SIZE) + 1;
    index = start % GITHUB_GRAPHQL_MAX_PAGE_SIZE;
  }
  const items = [];
  let scanned = 0;
  let pages = 0;
  while (pages < GITHUB_GRAPHQL_PAGES_PER_LIST) {
    const data = await fetchGithubActionsRestPage(repo, {
      page,
      perPage: GITHUB_GRAPHQL_MAX_PAGE_SIZE,
      actionStatus,
      env,
      run,
      cwd,
      gh,
    });
    scanned += data.rawCount;
    for (let cursorIndex = index; cursorIndex < data.runs.length; cursorIndex += 1) {
      const item = data.runs[cursorIndex];
      if (!githubRunMatchesSearch(item, searchText)) continue;
      items.push(item);
      if (items.length >= pageLimit) {
        const nextIndex = cursorIndex + 1;
        const hasMore = nextIndex < data.runs.length || page * GITHUB_GRAPHQL_MAX_PAGE_SIZE < data.total;
        return {
          items,
          hasMore,
          nextCursor: hasMore ? encodeRunSearchCursor(page, nextIndex) : null,
          scanned,
          total: data.total,
        };
      }
    }
    const morePages = page * GITHUB_GRAPHQL_MAX_PAGE_SIZE < data.total && data.rawCount > 0;
    page += 1;
    index = 0;
    pages += 1;
    if (!morePages) return { items, hasMore: false, nextCursor: null, scanned, total: data.total };
    if (pages >= GITHUB_GRAPHQL_PAGES_PER_LIST) {
      return {
        items,
        hasMore: true,
        nextCursor: encodeRunSearchCursor(page, 0),
        scanned,
        total: data.total,
      };
    }
  }
  return { items, hasMore: false, nextCursor: null, scanned };
}

async function fetchProjectGithubListsCursor(
  repo,
  { count, listState, actionStatus, env, run, cwd, gh },
) {
  const [prs, issues, runs] = await Promise.all([
    listGithubGraphqlItems('prs', repo, {
      pageLimit: count,
      start: 0,
      cursor: '',
      state: listState,
      search: '',
      filter: 'all',
      env,
      run,
      cwd,
      gh,
    }),
    listGithubGraphqlItems('issues', repo, {
      pageLimit: count,
      start: 0,
      cursor: '',
      state: listState,
      search: '',
      filter: 'all',
      env,
      run,
      cwd,
      gh,
    }),
    listGithubActionsRest(repo, {
      pageLimit: count,
      start: 0,
      cursor: '',
      runStatus: actionStatus,
      search: '',
      env,
      run,
      cwd,
      gh,
    }),
  ]);
  return {
    prs: prs.items,
    issues: issues.items,
    runs: runs.items,
    hasMore: { prs: prs.hasMore, issues: issues.hasMore, runs: runs.hasMore },
    cursors: { prs: prs.nextCursor, issues: issues.nextCursor, runs: runs.nextCursor },
  };
}

/**
 * Cursor-paginated PR / Issue / Actions queries with server-side text search and
 * dashboard quick filters. GraphQL cursors are used for PR / Issue and REST page
 * cursors for Actions; CLI offset paging remains as a fallback when GraphQL/REST
 * is unavailable.
 */
export async function listProjectGithubItems(
  kind,
  rawPath,
  {
    env = process.env,
    run = defaultRun,
    limit = 20,
    offset = 0,
    cursor = '',
    state = 'open',
    runStatus = 'all',
    search = '',
    filter = 'all',
  } = {},
) {
  const listKind = normalizeGithubListKind(kind);
  const searchText = cleanGithubListSearch(search);
  const { pageLimit, start } = normalizeGithubListPaging(offset, limit);
  const listState = ['open', 'closed', 'all'].includes(state) ? state : 'open';
  const actionStatus = normalizeGithubRunStatus(runStatus);
  const filterValue =
    listKind === 'prs'
      ? GITHUB_PR_REVIEW_FILTERS.has(filter)
        ? filter
        : 'all'
      : listKind === 'issues'
        ? GITHUB_ISSUE_QUICK_FILTERS.has(filter)
          ? filter
          : 'all'
        : 'all';
  const { gitRoot, repo } = await projectGithubContext(rawPath, env, run);
  const gh = ghCommand(env);
  const auth = await checkGhAuth({ env, run, gh });
  if (!auth.authenticated) {
    throw httpError(401, auth.reason || '未登录 GitHub CLI', 'GH_AUTH_REQUIRED');
  }
  const cursorText = String(cursor || '').trim();
  if (cursorText || start + pageLimit <= GITHUB_GRAPHQL_MAX_PAGE_SIZE) {
    try {
      const cursorPage =
        listKind === 'runs'
          ? await listGithubActionsRest(repo, {
              pageLimit,
              start,
              cursor: cursorText,
              runStatus: actionStatus,
              search: searchText,
              env,
              run,
              cwd: gitRoot,
              gh,
            })
          : await listGithubGraphqlItems(listKind, repo, {
              pageLimit,
              start,
              cursor: cursorText,
              state: listState,
              search: searchText,
              filter: filterValue,
              env,
              run,
              cwd: gitRoot,
              gh,
            });
      return {
        kind: listKind,
        items: cursorPage.items,
        engine: listKind === 'runs' ? 'rest' : 'graphql',
        offset: start,
        limit: pageLimit,
        nextOffset: cursorPage.nextCursor,
        nextCursor: cursorPage.nextCursor,
        hasMore: cursorPage.hasMore,
        scanned: cursorPage.scanned,
        scanLimit: null,
        scanLimited: false,
        search: searchText,
        filter: filterValue,
      };
    } catch (err) {
      if (cursorText) {
        throw httpError(502, `读取列表失败：${commandFailure(err)}`, 'GITHUB_LIST_FAILED');
      }
    }
  }
  const scanMax = GITHUB_PAGED_LIST_SCAN_MAX;
  const emptyResult = (scanLimited = false) => ({
    kind: listKind,
    items: [],
    offset: start,
    limit: pageLimit,
    nextOffset: start,
    hasMore: false,
    scanned: 0,
    scanLimit: scanMax,
    scanLimited,
    search: searchText,
    filter: filterValue,
  });
  if (start >= scanMax) return emptyResult(false);

  const fetchList = async (args, label) => {
    let res;
    try {
      res = await run(gh, args, { env, cwd: gitRoot, timeout: 20000 });
    } catch (err) {
      throw httpError(502, `读取${label}失败：${commandFailure(err)}`, 'GITHUB_LIST_FAILED');
    }
    try {
      const parsed = JSON.parse(res.stdout || '[]');
      if (!Array.isArray(parsed)) throw new Error('not an array');
      return parsed;
    } catch {
      throw httpError(502, `无法解析${label}`, 'GITHUB_LIST_FAILED');
    }
  };

  if (listKind === 'runs' && searchText) {
    const raw = await fetchList(
      [
        'run',
        'list',
        '-R',
        repo.fullName,
        ...(actionStatus === 'all' ? [] : ['--status', actionStatus]),
        '--limit',
        String(scanMax),
        '--json',
        'databaseId,workflowName,displayTitle,status,conclusion,headBranch,event,createdAt,url',
      ],
      ' Actions 运行记录',
    );
    const normalized = raw.map(normalizeWorkflowRun).filter(Boolean);
    const matched = normalized.filter((item) => githubRunMatchesSearch(item, searchText));
    const items = matched.slice(start, start + pageLimit);
    const end = start + pageLimit;
    const hasMore = matched.length > end;
    return {
      kind: listKind,
      items,
      offset: start,
      limit: pageLimit,
      nextOffset: hasMore ? end : start + items.length,
      hasMore,
      scanned: normalized.length,
      scanLimit: scanMax,
      scanLimited: normalized.length >= scanMax,
      search: searchText,
      filter: 'all',
    };
  }

  const fetchLimit = Math.min(scanMax, start + pageLimit + 1);
  const args =
    listKind === 'prs'
      ? [
          'pr',
          'list',
          '-R',
          repo.fullName,
          '--state',
          listState,
          ...(searchText ? ['--search', searchText] : []),
          '--limit',
          String(fetchLimit),
          '--json',
          'number,title,url,isDraft,author,headRefName,updatedAt,labels,reviewDecision,additions,deletions,changedFiles,mergeable',
        ]
      : listKind === 'issues'
        ? [
            'issue',
            'list',
            '-R',
            repo.fullName,
            '--state',
            listState,
            ...(searchText ? ['--search', searchText] : []),
            '--limit',
            String(fetchLimit),
            '--json',
            'number,title,url,author,labels,assignees,milestone,updatedAt',
          ]
        : [
            'run',
            'list',
            '-R',
            repo.fullName,
            ...(actionStatus === 'all' ? [] : ['--status', actionStatus]),
            '--limit',
            String(fetchLimit),
            '--json',
            'databaseId,workflowName,displayTitle,status,conclusion,headBranch,event,createdAt,url',
          ];
  const raw = await fetchList(args, listKind === 'prs' ? ' PR 列表' : listKind === 'issues' ? ' Issue 列表' : ' Actions 运行记录');
  const normalized =
    listKind === 'prs'
      ? raw.map(normalizePullRequest).filter(Boolean)
      : listKind === 'issues'
        ? raw.map(normalizeIssue).filter(Boolean)
        : raw.map(normalizeWorkflowRun).filter(Boolean);
  const windowItems = normalized.slice(start, start + pageLimit);
  const filteredWindow =
    listKind === 'prs'
      ? windowItems.filter((item) => githubPullRequestMatchesReviewFilter(item, filterValue))
      : listKind === 'issues'
        ? windowItems.filter((item) => githubIssueMatchesQuickFilter(item, filterValue))
        : windowItems;
  const consumed = Math.max(0, Math.min(pageLimit, normalized.length - start));
  const end = start + pageLimit;
  const hasMore = end < scanMax && normalized.length > end;
  return {
    kind: listKind,
    items: filteredWindow,
    engine: 'cli',
    offset: start,
    limit: pageLimit,
    nextOffset: hasMore ? end : Math.min(scanMax, start + consumed),
    hasMore,
    scanned: normalized.length,
    scanLimit: scanMax,
    scanLimited: false,
    search: searchText,
    filter: filterValue,
  };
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
    let failure = githubFailureDetails(err);
    failure = await resolveGithubRateLimit(run, gh, env, failure);
    throw httpError(
      502,
      `读取 Pull Request 失败：${githubFailureText(failure)}`,
      failure.rateLimited ? 'RATE_LIMITED' : 'PR_VIEW_FAILED',
    );
  }
  let diff = '';
  let truncated = false;
  let diffError = null;
  const safeCall = (fn) =>
    Promise.resolve()
      .then(fn)
      .then(
        (res) => ({ ok: true, res }),
        (err) => ({ ok: false, err }),
      );
  const restOptions = { env: { ...env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' }, timeout: 20000 };
  const [diffResult, inlineResult, labelsResult, threadsResult] = await Promise.all([
    safeCall(() => runForTruncatedOutput(run, gh, ['pr', 'diff', String(prNumber)], ghOptions(env, gitRoot), maxDiffBytes)),
    safeCall(() => fetchGithubRestList(run, gh, `repos/${repo.fullName}/pulls/${prNumber}/comments`, restOptions)),
    safeCall(() => fetchGithubRestList(run, gh, `repos/${repo.fullName}/labels`, restOptions)),
    safeCall(() => fetchGithubReviewThreads(run, gh, repo, prNumber, env, gitRoot)),
  ]);
  const failures = [];
  const recordFailure = (area, label, err) => {
    const failure = githubFailureDetails(err);
    failures.push({ area, label, failure });
    return failure;
  };
  let diffFailure = null;
  if (diffResult.ok) {
    const cut = truncateUtf8(diffResult.res.stdout, maxDiffBytes);
    diff = cut.text;
    truncated = cut.truncated || diffResult.res.overflow;
  } else {
    diffFailure = recordFailure('diff', 'Diff', diffResult.err);
  }
  let inlineComments = [];
  let inlineCommentsTruncated = false;
  if (inlineResult.ok) {
    inlineCommentsTruncated = Boolean(inlineResult.res.truncated);
    inlineComments = (Array.isArray(inlineResult.res.items) ? inlineResult.res.items : [])
      .map((item) => {
        if (!item || typeof item !== 'object') return null;
        const activeLine = item.line !== null && item.line !== undefined ? Number(item.line) : NaN;
        const origLine = item.original_line !== null && item.original_line !== undefined ? Number(item.original_line) : NaN;
        const line = Number.isFinite(activeLine) ? activeLine : origLine;
        const body = String(item.body || '').trim();
        const filePath = String(item.path || '').trim();
        if (!body || !filePath || !Number.isFinite(line)) return null;
        const rawStart = item.start_line ?? item.original_start_line;
        const startLine = rawStart !== null && rawStart !== undefined && Number.isFinite(Number(rawStart)) ? Number(rawStart) : null;
        const rawStartSide = item.start_side;
        const side = String(item.side || 'RIGHT').toUpperCase() === 'LEFT' ? 'LEFT' : 'RIGHT';
        const startSide = rawStartSide ? (String(rawStartSide).toUpperCase() === 'LEFT' ? 'LEFT' : 'RIGHT') : null;
        return {
          id: item.id || null,
          inReplyToId: item.in_reply_to_id || null,
          author: item.user?.login || '',
          body: body.slice(0, 4000),
          path: filePath.slice(0, 500),
          line,
          originalLine: Number.isFinite(origLine) ? origLine : null,
          outdated: !Number.isFinite(activeLine) && Number.isFinite(origLine),
          startLine,
          startSide,
          side,
          diffHunk: typeof item.diff_hunk === 'string' ? item.diff_hunk.slice(-1200) : '',
          createdAt: item.created_at || null,
          url: item.html_url || null,
        };
      })
      .filter(Boolean);
  } else {
    recordFailure('inlineComments', '行内评论', inlineResult.err);
  }
  let graphqlThreads = [];
  let reviewThreadsTruncated = false;
  if (threadsResult.ok) {
    graphqlThreads = Array.isArray(threadsResult.res.nodes) ? threadsResult.res.nodes : [];
    reviewThreadsTruncated = Boolean(threadsResult.res.truncated);
  } else {
    recordFailure('reviewThreads', '审阅线程', threadsResult.err);
  }
  const reviewThreads = buildPullRequestReviewThreads(inlineComments, graphqlThreads);
  let repoLabels = [];
  let repoLabelsTruncated = false;
  if (labelsResult.ok) {
    repoLabelsTruncated = Boolean(labelsResult.res.truncated);
    repoLabels = (Array.isArray(labelsResult.res.items) ? labelsResult.res.items : [])
      .map((item) => (typeof item === 'string' ? item : item?.name))
      .filter(Boolean);
  } else {
    recordFailure('labels', '仓库标签', labelsResult.err);
  }
  const firstRateLimited = failures.find((item) => item.failure.rateLimited);
  if (firstRateLimited) {
    const resolved = await resolveGithubRateLimit(run, gh, env, firstRateLimited.failure);
    if (resolved.resetAt) {
      for (const item of failures) {
        if (item.failure.rateLimited && !item.failure.resetAt) item.failure.resetAt = resolved.resetAt;
      }
    }
  }
  if (diffFailure) diffError = githubFailureText(diffFailure);
  const apiErrors = failures.map((item) => ({
    area: item.area,
    label: item.label,
    message: githubFailureText(item.failure),
    code: item.failure.rateLimited ? 'RATE_LIMITED' : 'GITHUB_API_FAILED',
    rateLimited: Boolean(item.failure.rateLimited),
    resetAt: item.failure.resetAt ?? null,
  }));
  const rateLimited = apiErrors.some((item) => item.rateLimited);
  const rateLimitResetAt = apiErrors.find((item) => item.rateLimited && item.resetAt)?.resetAt ?? null;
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
  return {
    repo,
    gitRoot,
    number: prNumber,
    pr,
    diff,
    truncated,
    diffError,
    inlineComments,
    reviewThreads,
    repoLabels,
    apiErrors,
    rateLimited,
    rateLimitResetAt,
    inlineCommentsTruncated,
    repoLabelsTruncated,
    reviewThreadsTruncated,
  };
}

/** Group REST inline PR comments into review threads and enrich with GraphQL thread state. */
export function buildPullRequestReviewThreads(inlineComments = [], graphqlThreads = []) {
  const comments = Array.isArray(inlineComments) ? inlineComments : [];
  const metaByRootId = new Map();
  const unmatchedMeta = [];
  for (const node of Array.isArray(graphqlThreads) ? graphqlThreads : []) {
    if (!node || typeof node !== 'object') continue;
    const rootDbId = node?.comments?.nodes?.[0]?.databaseId;
    if (rootDbId !== null && rootDbId !== undefined) {
      metaByRootId.set(String(rootDbId), node);
    } else {
      unmatchedMeta.push(node);
    }
  }
  const groups = new Map();
  const order = [];
  for (let idx = 0; idx < comments.length; idx += 1) {
    const comment = comments[idx];
    if (!comment || typeof comment !== 'object') continue;
    const rootKey =
      comment.inReplyToId !== null && comment.inReplyToId !== undefined
        ? `id:${comment.inReplyToId}`
        : comment.id !== null && comment.id !== undefined
          ? `id:${comment.id}`
          : `idx:${idx}`;
    if (!groups.has(rootKey)) {
      groups.set(rootKey, []);
      order.push(rootKey);
    }
    groups.get(rootKey).push(comment);
  }
  return order.map((key, idx) => {
    const threadComments = groups
      .get(key)
      .slice()
      .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    const root = threadComments[0];
    const rootId = root.inReplyToId ?? root.id ?? null;
    let meta = rootId !== null ? metaByRootId.get(String(rootId)) || null : null;
    if (!meta && unmatchedMeta.length) {
      const matchIdx = unmatchedMeta.findIndex(
        (node) =>
          String(node.path || '') === root.path &&
          Number(node.line ?? node.originalLine) === Number(root.line) &&
          String(node.diffSide || 'RIGHT').toUpperCase() === root.side,
      );
      if (matchIdx !== -1) meta = unmatchedMeta.splice(matchIdx, 1)[0];
    }
    const threadId = typeof meta?.id === 'string' && meta.id ? meta.id : null;
    const outdated = meta && typeof meta.isOutdated === 'boolean' ? meta.isOutdated : Boolean(root.outdated);
    const resolved = Boolean(meta?.isResolved);
    return {
      key: threadId || (rootId !== null ? `comment-${rootId}` : `thread-${idx}`),
      threadId,
      rootCommentId: rootId !== null && Number.isInteger(Number(rootId)) ? Number(rootId) : null,
      path: root.path,
      line: root.line,
      originalLine: root.originalLine ?? null,
      side: root.side || 'RIGHT',
      startLine: root.startLine ?? (Number.isFinite(Number(meta?.startLine)) ? Number(meta.startLine) : null),
      startSide:
        root.startSide ||
        (meta?.startDiffSide ? (String(meta.startDiffSide).toUpperCase() === 'LEFT' ? 'LEFT' : 'RIGHT') : null),
      outdated,
      resolved,
      canResolve: Boolean(threadId),
      diffHunk: root.diffHunk || '',
      comments: threadComments,
    };
  });
}

function validateReviewCommentDraft(item = {}) {
  const cleanBody = String(item.body ?? '').trim();
  if (!cleanBody || cleanBody.length > 10000) {
    throw httpError(400, '行内评论不能为空且最多 10000 个字符', 'INVALID_BODY');
  }
  const cleanFile = String(item.path ?? item.file ?? '').trim();
  if (!cleanFile || cleanFile.length > 500 || /[\u0000-\u001f\u007f]/.test(cleanFile)) {
    throw httpError(400, '评论文件路径不合法', 'INVALID_FILE');
  }
  const lineNo = Number(item.line);
  if (!Number.isInteger(lineNo) || lineNo < 1 || lineNo > 1000000) {
    throw httpError(400, '评论行号不合法', 'INVALID_LINE');
  }
  const cleanSide = String(item.side || 'RIGHT').trim().toUpperCase();
  if (cleanSide !== 'LEFT' && cleanSide !== 'RIGHT') {
    throw httpError(400, '评论 side 必须为 LEFT 或 RIGHT', 'INVALID_SIDE');
  }
  let startLineNo = null;
  let cleanStartSide = null;
  if (item.startLine !== undefined && item.startLine !== null && item.startLine !== '') {
    const parsedStart = Number(item.startLine);
    if (!Number.isInteger(parsedStart) || parsedStart < 1 || parsedStart > 1000000) {
      throw httpError(400, '起始行号不合法', 'INVALID_LINE');
    }
    if (parsedStart > lineNo) {
      throw httpError(400, '起始行号不能大于结束行号', 'INVALID_LINE');
    }
    if (parsedStart < lineNo) {
      startLineNo = parsedStart;
      cleanStartSide = String(item.startSide || cleanSide).trim().toUpperCase();
      if (cleanStartSide !== 'LEFT' && cleanStartSide !== 'RIGHT') {
        throw httpError(400, '起始行 side 必须为 LEFT 或 RIGHT', 'INVALID_SIDE');
      }
    }
  }
  return {
    body: cleanBody,
    path: cleanFile,
    line: lineNo,
    side: cleanSide,
    startLine: startLineNo,
    startSide: cleanStartSide,
  };
}

/** Add one single-line or multi-line inline review comment on a Pull Request. */
export async function addPullRequestLineComment(
  rawPath,
  number,
  { body, path: filePath, line, side = 'RIGHT', startLine, startSide, commitId = '' } = {},
  { env = process.env, run = defaultRun, timeoutMs = 30000 } = {},
) {
  const prNumber = validatePrNumber(number);
  const draft = validateReviewCommentDraft({ body, path: filePath, line, side, startLine, startSide });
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
  const args = [
    'api',
    '--method',
    'POST',
    endpoint,
    '-f',
    `body=${draft.body}`,
    '-f',
    `path=${draft.path}`,
    '-F',
    `line=${draft.line}`,
    '-f',
    `side=${draft.side}`,
    '-f',
    `commit_id=${commit}`,
  ];
  if (draft.startLine !== null) {
    args.push('-F', `start_line=${draft.startLine}`, '-f', `start_side=${draft.startSide}`);
  }
  let stdout = '';
  try {
    const res = await run(gh, args, ghOptions(env, gitRoot, timeoutMs));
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
    path: draft.path,
    line: draft.line,
    side: draft.side,
    ...(draft.startLine !== null ? { startLine: draft.startLine, startSide: draft.startSide } : {}),
    id,
    url,
  };
}

/** Reply to an existing inline review comment thread on a Pull Request. */
export async function replyPullRequestComment(
  rawPath,
  number,
  { commentId, body } = {},
  { env = process.env, run = defaultRun, timeoutMs = 30000 } = {},
) {
  const prNumber = validatePrNumber(number);
  const cleanCommentId = Number(commentId);
  if (!Number.isInteger(cleanCommentId) || cleanCommentId <= 0 || cleanCommentId > 1e15) {
    throw httpError(400, '行内评论 ID 不合法', 'INVALID_COMMENT');
  }
  const cleanBody = String(body ?? '').trim();
  if (!cleanBody || cleanBody.length > 10000) {
    throw httpError(400, '回复内容不能为空且最多 10000 个字符', 'INVALID_BODY');
  }
  const { gitRoot, repo } = await projectGithubContext(rawPath, env, run);
  const endpoint = `repos/${repo.fullName}/pulls/${prNumber}/comments/${cleanCommentId}/replies`;
  let stdout = '';
  try {
    const res = await run(
      ghCommand(env),
      ['api', '--method', 'POST', endpoint, '-f', `body=${cleanBody}`],
      ghOptions(env, gitRoot, timeoutMs),
    );
    stdout = res.stdout || '';
  } catch (err) {
    throw httpError(502, `回复行内评论失败：${commandFailure(err)}`, 'PR_COMMENT_REPLY_FAILED');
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
    commentId: cleanCommentId,
    id,
    url,
  };
}

/** Resolve or unresolve a Pull Request review thread using GitHub GraphQL API. */
export async function setPullRequestThreadResolved(
  rawPath,
  { threadId, resolved } = {},
  { env = process.env, run = defaultRun, timeoutMs = 30000 } = {},
) {
  const cleanThreadId = String(threadId ?? '').trim();
  if (!/^[A-Za-z0-9_=-]{4,128}$/.test(cleanThreadId)) {
    throw httpError(400, '审查线程 ID 不合法', 'INVALID_THREAD');
  }
  if (typeof resolved !== 'boolean') {
    throw httpError(400, 'resolved 必须为布尔值', 'INVALID_RESOLVED');
  }
  const { gitRoot, repo } = await projectGithubContext(rawPath, env, run);
  const mutation = resolved ? 'resolveReviewThread' : 'unresolveReviewThread';
  const query = `mutation($threadId:ID!){${mutation}(input:{threadId:$threadId}){thread{id isResolved}}}`;
  let stdout = '';
  try {
    const res = await run(
      ghCommand(env),
      ['api', 'graphql', '-f', `threadId=${cleanThreadId}`, '-f', `query=${query}`],
      ghOptions(env, gitRoot, timeoutMs),
    );
    stdout = res.stdout || '';
  } catch (err) {
    throw httpError(
      502,
      `${resolved ? '解决' : '重新打开'}审查线程失败：${commandFailure(err)}`,
      'PR_THREAD_RESOLVE_FAILED',
    );
  }
  let parsed = null;
  try {
    parsed = JSON.parse(stdout || '{}');
  } catch {
    parsed = null;
  }
  if (Array.isArray(parsed?.errors) && parsed.errors.length) {
    const msg = parsed.errors.map((item) => item?.message).filter(Boolean).join(' | ') || 'GraphQL 错误';
    throw httpError(502, `${resolved ? '解决' : '重新打开'}审查线程失败：${msg.slice(0, 600)}`, 'PR_THREAD_RESOLVE_FAILED');
  }
  const threadNode = parsed?.data?.[mutation]?.thread;
  return {
    ok: true,
    repo: repo.fullName,
    threadId: cleanThreadId,
    resolved: typeof threadNode?.isResolved === 'boolean' ? threadNode.isResolved : resolved,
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
    fetchGithubRestList(run, gh, `repos/${repo.fullName}/labels`, ghOptions(env, gitRoot, 20000)),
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
  let repoLabelsTruncated = false;
  if (labelsResult.status === 'fulfilled') {
    repoLabels = pickNames(Array.isArray(labelsResult.value.items) ? labelsResult.value.items : [], Infinity);
    repoLabelsTruncated = Boolean(labelsResult.value.truncated);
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
  return { repo, gitRoot, number: issueNumber, issue, repoLabels, repoLabelsTruncated };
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
    let failure = githubFailureDetails(err);
    failure = await resolveGithubRateLimit(run, gh, env, failure);
    return {
      available: true,
      authenticated: true,
      notifications: [],
      unreadCount: 0,
      error: `读取 GitHub 通知失败：${githubFailureText(failure)}`,
      code: failure.rateLimited ? 'RATE_LIMITED' : 'GITHUB_API_FAILED',
      rateLimited: Boolean(failure.rateLimited),
      rateLimitResetAt: failure.resetAt ?? null,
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

/**
 * Submit a Pull Request review (`comment`, `approve` or `request-changes`),
 * optionally bundling queued inline review comments into one atomic review.
 */
export async function submitPullRequestReview(
  rawPath,
  number,
  { action, body, comments, commitId = '' } = {},
  { env = process.env, run = defaultRun, timeoutMs = 30000 } = {},
) {
  const prNumber = validatePrNumber(number);
  const flag = { comment: '--comment', approve: '--approve', 'request-changes': '--request-changes' }[action];
  if (!flag) throw httpError(400, '不支持的审查操作', 'INVALID_ACTION');
  const cleanBody = String(body ?? '').trim();
  if (cleanBody.length > 20000) throw httpError(400, '审查内容最多 20000 个字符', 'INVALID_BODY');
  if (comments !== undefined && !Array.isArray(comments)) {
    throw httpError(400, '待提交行内评论列表格式不正确', 'INVALID_COMMENTS');
  }
  const rawComments = Array.isArray(comments) ? comments : [];
  if (rawComments.length > 50) {
    throw httpError(400, '单次审查最多包含 50 条行内评论', 'INVALID_COMMENTS');
  }
  const cleanComments = rawComments.map((item) => {
    if (!item || typeof item !== 'object') {
      throw httpError(400, '待提交行内评论格式不正确', 'INVALID_COMMENTS');
    }
    const draft = validateReviewCommentDraft(item);
    return {
      path: draft.path,
      line: draft.line,
      side: draft.side,
      ...(draft.startLine !== null ? { start_line: draft.startLine, start_side: draft.startSide } : {}),
      body: draft.body,
    };
  });
  const cleanCommit = String(commitId || '').trim();
  if (cleanCommit && !/^[0-9a-fA-F]{7,40}$/.test(cleanCommit)) {
    throw httpError(400, 'commitId 不合法', 'INVALID_COMMIT');
  }
  if (!cleanComments.length && (action === 'comment' || action === 'request-changes') && !cleanBody) {
    throw httpError(400, '评论或请求修改时必须填写审查内容', 'INVALID_BODY');
  }
  const { gitRoot, repo } = await projectGithubContext(rawPath, env, run);
  if (cleanComments.length) {
    const event = { comment: 'COMMENT', approve: 'APPROVE', 'request-changes': 'REQUEST_CHANGES' }[action];
    const payload = {
      event,
      body: cleanBody,
      ...(cleanCommit ? { commit_id: cleanCommit } : {}),
      comments: cleanComments,
    };
    let stdout = '';
    try {
      const res = await run(
        ghCommand(env),
        ['api', '--method', 'POST', `repos/${repo.fullName}/pulls/${prNumber}/reviews`, '--input', '-'],
        { ...ghOptions(env, gitRoot, timeoutMs), input: JSON.stringify(payload) },
      );
      stdout = res.stdout || '';
    } catch (err) {
      throw httpError(502, `提交 Pull Request 审查失败：${commandFailure(err)}`, 'PR_REVIEW_FAILED');
    }
    let id = null;
    let url = null;
    try {
      const parsed = JSON.parse(stdout || '{}');
      id = parsed.id || null;
      url = parsed.html_url || null;
    } catch {
      // ignore non-JSON output
    }
    return {
      ok: true,
      number: prNumber,
      action,
      commentCount: cleanComments.length,
      repo: repo.fullName,
      id,
      url,
      output: stdout.trim().slice(0, 2000),
    };
  }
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
    commentCount: 0,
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
