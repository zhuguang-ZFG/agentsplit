import fsp from 'node:fs/promises';
import path from 'node:path';

const MAX_PACKAGE_JSON_BYTES = 512 * 1024;
const MAX_SCRIPTS = 100;
const SCRIPT_NAME_RE = /^[A-Za-z0-9:_./-]{1,100}$/;
const KNOWN_PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

async function detectPackageManager(root, packageManagerField) {
  const declared = String(packageManagerField || '').split('@')[0].trim().toLowerCase();
  if (KNOWN_PACKAGE_MANAGERS.has(declared)) return declared;
  const lockfiles = [
    ['pnpm', 'pnpm-lock.yaml'],
    ['yarn', 'yarn.lock'],
    ['bun', 'bun.lockb'],
    ['bun', 'bun.lock'],
    ['npm', 'package-lock.json'],
  ];
  for (const [manager, file] of lockfiles) {
    try {
      await fsp.access(path.join(root, file));
      return manager;
    } catch {
      // try next lockfile
    }
  }
  return 'npm';
}

/** Read package.json scripts for a project. Returns isNodeProject:false when absent. */
export async function readProjectScripts(rawPath) {
  const target = path.resolve(String(rawPath || '.').trim() || '.');
  let stat;
  try {
    stat = await fsp.stat(target);
  } catch {
    throw httpError(400, `目录不存在：${target}`, 'INVALID_DIR');
  }
  if (!stat.isDirectory()) throw httpError(400, `不是目录：${target}`, 'INVALID_DIR');
  const packageJsonPath = path.join(target, 'package.json');
  let pkgStat;
  try {
    pkgStat = await fsp.lstat(packageJsonPath);
  } catch {
    return {
      projectPath: target,
      isNodeProject: false,
      packageName: '',
      packageManager: null,
      scripts: [],
    };
  }
  if (pkgStat.isSymbolicLink() || !pkgStat.isFile()) {
    throw httpError(400, 'package.json 不是普通文件', 'INVALID_PACKAGE_JSON');
  }
  if (pkgStat.size > MAX_PACKAGE_JSON_BYTES) {
    throw httpError(400, 'package.json 过大（超过 512 KB）', 'INVALID_PACKAGE_JSON');
  }
  let parsed;
  try {
    parsed = JSON.parse(await fsp.readFile(packageJsonPath, 'utf8'));
  } catch {
    throw httpError(400, 'package.json 解析失败', 'INVALID_PACKAGE_JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw httpError(400, 'package.json 内容不合法', 'INVALID_PACKAGE_JSON');
  }
  const packageManager = await detectPackageManager(target, parsed.packageManager);
  const scripts = [];
  let skipped = 0;
  if (parsed.scripts && typeof parsed.scripts === 'object' && !Array.isArray(parsed.scripts)) {
    for (const [rawName, rawCommand] of Object.entries(parsed.scripts)) {
      if (scripts.length >= MAX_SCRIPTS) break;
      const name = String(rawName || '').trim();
      const command = typeof rawCommand === 'string' ? rawCommand.trim() : '';
      if (!SCRIPT_NAME_RE.test(name) || !command || command.length > 4000) {
        skipped += 1;
        continue;
      }
      scripts.push({
        name,
        command: command.slice(0, 1000),
        runCommand: `${packageManager} run ${name}`,
      });
    }
  }
  return {
    projectPath: target,
    isNodeProject: true,
    packageName: typeof parsed.name === 'string' ? parsed.name.slice(0, 200) : '',
    packageManager,
    scripts,
    skipped,
  };
}

/** Resolve one script into a safe shell command (script names are whitelisted). */
export async function resolveProjectScript(rawPath, name) {
  const cleanName = String(name ?? '').trim();
  if (!SCRIPT_NAME_RE.test(cleanName)) {
    throw httpError(400, '脚本名称不合法', 'INVALID_SCRIPT_NAME');
  }
  const info = await readProjectScripts(rawPath);
  if (!info.isNodeProject) {
    throw httpError(400, '当前工程没有 package.json', 'NO_PACKAGE_JSON');
  }
  const script = info.scripts.find((item) => item.name === cleanName);
  if (!script) {
    throw httpError(404, `脚本不存在：${cleanName}`, 'SCRIPT_NOT_FOUND');
  }
  return {
    ...info,
    script,
    command: script.runCommand,
  };
}
