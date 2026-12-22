import fsp from 'node:fs/promises';
import path from 'node:path';

const MAX_CONFIG_BYTES = 512 * 1024;
const MAX_SCRIPTS = 100;
const SCRIPT_NAME_RE = /^[A-Za-z0-9:_./][A-Za-z0-9:_./-]{0,99}$/;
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

async function readRegularConfig(file, { maxBytes = MAX_CONFIG_BYTES } = {}) {
  let stat;
  try {
    stat = await fsp.lstat(file);
  } catch (err) {
    if (err?.code === 'ENOENT') return { missing: true };
    return { invalid: true };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return { invalid: true };
  if (stat.size > maxBytes) return { tooLarge: true };
  try {
    return { text: await fsp.readFile(file, 'utf8') };
  } catch {
    return { invalid: true };
  }
}

async function findRecipeFile(root, candidates) {
  for (const name of candidates) {
    const file = path.join(root, name);
    const result = await readRegularConfig(file);
    if (result.text !== undefined) return { file, name, text: result.text };
  }
  return null;
}

function stripJsonComments(text) {
  let stripped = '';
  let inString = false;
  let escape = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      stripped += ch;
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      stripped += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i += 1;
      i -= 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    stripped += ch;
  }
  let out = '';
  inString = false;
  escape = false;
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i];
    if (inString) {
      out += ch;
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < stripped.length && /\s/.test(stripped[j])) j += 1;
      if (stripped[j] === '}' || stripped[j] === ']') continue;
    }
    out += ch;
  }
  return out;
}

function parseMakefile(text, fileName) {
  const scripts = [];
  let skipped = 0;
  const seen = new Set();
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    if (!rawLine || /^\s/.test(rawLine) || rawLine.startsWith('#')) continue;
    const line = rawLine.trimEnd();
    if (line.startsWith('.')) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_.-]{0,79})\s*::?(?!=)/.exec(line);
    if (!match) continue;
    const name = match[1];
    if (seen.has(name)) continue;
    seen.add(name);
    if (scripts.length >= MAX_SCRIPTS || !SCRIPT_NAME_RE.test(name)) {
      skipped += 1;
      continue;
    }
    scripts.push({
      id: `make:${name}`,
      name,
      command: '',
      runCommand: `make ${name}`,
      source: fileName,
      runner: 'make',
    });
  }
  return { scripts, skipped };
}

function parseJustfile(text, fileName) {
  const scripts = [];
  let skipped = 0;
  const seen = new Set();
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    if (!rawLine || /^\s/.test(rawLine) || rawLine.trimStart().startsWith('#')) continue;
    const line = rawLine.trimEnd();
    if (!line || line.includes(':=')) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_-]{0,79})(?:\s+[^:]*)?:(?!=)/.exec(line);
    if (!match) continue;
    const name = match[1];
    if (seen.has(name)) continue;
    seen.add(name);
    if (scripts.length >= MAX_SCRIPTS || !SCRIPT_NAME_RE.test(name)) {
      skipped += 1;
      continue;
    }
    scripts.push({
      id: `just:${name}`,
      name,
      command: '',
      runCommand: `just ${name}`,
      source: fileName,
      runner: 'just',
    });
  }
  return { scripts, skipped };
}

function parseDenoTasks(text, fileName) {
  let parsed;
  try {
    parsed = JSON.parse(stripJsonComments(String(text || '')));
  } catch {
    return { scripts: [], skipped: 0, invalid: true };
  }
  const tasks = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.tasks : null;
  if (!tasks || typeof tasks !== 'object' || Array.isArray(tasks)) return { scripts: [], skipped: 0 };
  const scripts = [];
  let skipped = 0;
  for (const [rawName, rawTask] of Object.entries(tasks)) {
    if (scripts.length >= MAX_SCRIPTS) {
      skipped += 1;
      continue;
    }
    const name = String(rawName || '').trim();
    let command = '';
    if (typeof rawTask === 'string') command = rawTask.trim();
    else if (Array.isArray(rawTask)) {
      command = rawTask.filter((item) => typeof item === 'string').map((item) => item.trim()).filter(Boolean).join(' && ');
    } else if (rawTask && typeof rawTask === 'object' && typeof rawTask.command === 'string') {
      command = rawTask.command.trim();
    }
    if (!SCRIPT_NAME_RE.test(name) || !command || command.length > 4000) {
      skipped += 1;
      continue;
    }
    scripts.push({
      id: `deno:${name}`,
      name,
      command: command.slice(0, 1000),
      runCommand: `deno task ${name}`,
      source: fileName,
      runner: 'deno',
    });
  }
  return { scripts, skipped };
}

/**
 * Read runnable project tasks from package.json, Deno config, Makefile or
 * justfile. Existing package.json behavior is preserved while additional
 * task runners are merged with prefixed IDs so duplicate task names stay
 * addressable from the UI and API.
 */
export async function readProjectScripts(rawPath) {
  const target = path.resolve(String(rawPath || '.'));
  let stat;
  try {
    stat = await fsp.stat(target);
  } catch {
    throw httpError(400, `目录不存在：${target}`, 'INVALID_DIR');
  }
  if (!stat.isDirectory()) throw httpError(400, `不是目录：${target}`, 'INVALID_DIR');

  const scripts = [];
  const sources = [];
  let skipped = 0;
  let isNodeProject = false;
  let packageName = '';
  let packageManager = null;

  const packageJsonPath = path.join(target, 'package.json');
  let pkgStat = null;
  try {
    pkgStat = await fsp.lstat(packageJsonPath);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (pkgStat) {
    if (pkgStat.isSymbolicLink() || !pkgStat.isFile()) {
      throw httpError(400, 'package.json 不是普通文件', 'INVALID_PACKAGE_JSON');
    }
    if (pkgStat.size > MAX_CONFIG_BYTES) {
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
    isNodeProject = true;
    packageName = typeof parsed.name === 'string' ? parsed.name.slice(0, 200) : '';
    packageManager = await detectPackageManager(target, parsed.packageManager);
    let packageCount = 0;
    if (parsed.scripts && typeof parsed.scripts === 'object' && !Array.isArray(parsed.scripts)) {
      for (const [rawName, rawCommand] of Object.entries(parsed.scripts)) {
        if (scripts.length >= MAX_SCRIPTS) {
          skipped += 1;
          continue;
        }
        const name = String(rawName || '').trim();
        const command = typeof rawCommand === 'string' ? rawCommand.trim() : '';
        if (!SCRIPT_NAME_RE.test(name) || !command || command.length > 4000) {
          skipped += 1;
          continue;
        }
        scripts.push({
          id: name,
          name,
          command: command.slice(0, 1000),
          runCommand: `${packageManager} run ${name}`,
          source: 'package.json',
          runner: packageManager,
        });
        packageCount += 1;
      }
    }
    sources.push({
      id: 'package.json',
      file: 'package.json',
      label: `package.json · ${packageManager}`,
      runner: packageManager,
      count: packageCount,
    });
  }

  const addSource = (sourceInfo, parsed) => {
    const remaining = Math.max(0, MAX_SCRIPTS - scripts.length);
    const kept = parsed.scripts.slice(0, remaining);
    skipped += parsed.skipped + Math.max(0, parsed.scripts.length - kept.length);
    if (kept.length) scripts.push(...kept);
    sources.push({
      id: sourceInfo.file,
      file: sourceInfo.file,
      label: `${sourceInfo.label}${parsed.invalid ? '（解析失败）' : ''}`,
      runner: sourceInfo.runner,
      count: kept.length,
    });
  };

  for (const fileName of ['deno.json', 'deno.jsonc']) {
    const result = await readRegularConfig(path.join(target, fileName));
    if (result.text === undefined) continue;
    const parsed = parseDenoTasks(result.text, fileName);
    addSource({ file: fileName, label: fileName, runner: 'deno' }, parsed);
    break;
  }

  const makefile = await findRecipeFile(target, ['GNUmakefile', 'Makefile', 'makefile']);
  if (makefile) {
    addSource({ file: makefile.name, label: makefile.name, runner: 'make' }, parseMakefile(makefile.text, makefile.name));
  }

  const justfile = await findRecipeFile(target, ['justfile', 'Justfile', '.justfile']);
  if (justfile) {
    addSource({ file: justfile.name, label: justfile.name, runner: 'just' }, parseJustfile(justfile.text, justfile.name));
  }

  return {
    projectPath: target,
    isNodeProject,
    packageName,
    packageManager,
    sources,
    scripts,
    skipped,
  };
}

/** Resolve one script ID (or legacy script name) into a safe shell command. */
export async function resolveProjectScript(rawPath, name) {
  const cleanName = String(name ?? '').trim();
  if (!SCRIPT_NAME_RE.test(cleanName)) {
    throw httpError(400, '脚本名称不合法', 'INVALID_SCRIPT_NAME');
  }
  const info = await readProjectScripts(rawPath);
  if (!info.sources.length) {
    throw httpError(
      400,
      '当前工程没有 package.json、Makefile、justfile 或 deno.json 任务配置',
      'NO_PACKAGE_JSON',
    );
  }
  const script =
    info.scripts.find((item) => item.id === cleanName) ||
    info.scripts.find((item) => item.name === cleanName);
  if (!script) {
    throw httpError(404, `脚本不存在：${cleanName}`, 'SCRIPT_NOT_FOUND');
  }
  return {
    ...info,
    script,
    command: script.runCommand,
  };
}
