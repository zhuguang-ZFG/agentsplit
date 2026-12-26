import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { runCommandCapture } from '../command-launch.js';

const MAX_TARGETS = 40;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30000;
const JS_EXTS = new Set(['.js', '.mjs', '.cjs', '.jsx']);
const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts']);

function relativeInside(root, candidate) {
  const resolved = path.resolve(candidate);
  const relative = path.relative(root, resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return '';
  return relative.replace(/\\/g, '/');
}

function normalizedCommandResult(error) {
  return {
    stdout: String(error?.stdout || ''),
    stderr: String(error?.stderr || ''),
    code: typeof error?.code === 'number' ? error.code : null,
    timedOut: Boolean(error?.killed),
    unavailable: error?.code === 'ENOENT',
  };
}

async function runCapture(command, args, { cwd, env, timeoutMs, maxBuffer = 2 * 1024 * 1024 }) {
  const started = Date.now();
  try {
    const result = await runCommandCapture(command, args, { cwd, env, timeoutMs, maxBuffer });
    return { ...result, code: 0, timedOut: false, unavailable: false, durationMs: Date.now() - started };
  } catch (error) {
    const result = normalizedCommandResult(error);
    return { ...result, durationMs: Date.now() - started };
  }
}

function lineFromOutput(text) {
  const match = /(?:\(|:)(\d+)(?:[:,)]|\s)/.exec(String(text || ''));
  return match ? Number(match[1]) : 0;
}

function parseTscOutput(stdout, stderr, cwd) {
  const diagnostics = [];
  const text = `${stdout || ''}\n${stderr || ''}`;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let match = /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s*(.*)$/.exec(trimmed);
    if (!match) match = /^(.+?):(\d+):(\d+)\s+-\s+(error|warning)\s+(TS\d+):\s*(.*)$/.exec(trimmed);
    if (!match) continue;
    const file = relativeInside(cwd, path.resolve(cwd, match[1])) || match[1];
    diagnostics.push({
      file,
      line: Number(match[2]),
      column: Number(match[3]),
      severity: match[4] === 'error' ? 'error' : 'warning',
      source: 'tsc',
      rule: match[5],
      message: match[6].slice(0, 1000),
    });
  }
  return diagnostics;
}

function parseEslintOutput(stdout, stderr, cwd) {
  const diagnostics = [];
  try {
    const parsed = JSON.parse(String(stdout || ''));
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        const file = relativeInside(cwd, path.resolve(cwd, String(item?.filePath || ''))) || String(item?.filePath || '');
        for (const message of Array.isArray(item?.messages) ? item.messages : []) {
          diagnostics.push({
            file,
            line: Number(message?.line) || 0,
            column: Number(message?.column) || 0,
            severity: Number(message?.severity) >= 2 ? 'error' : 'warning',
            source: 'eslint',
            rule: String(message?.ruleId || ''),
            message: String(message?.message || '').slice(0, 1000),
          });
        }
      }
      return diagnostics;
    }
  } catch {
    // fall back to plain text
  }
  for (const line of `${stdout || ''}\n${stderr || ''}`.split(/\r?\n/)) {
    const match = /^(.+?):(\d+):(\d+):\s+(error|warning)\s+(.+?)(?:\s+([A-Za-z0-9_/@.-]+))?$/.exec(line.trim());
    if (!match) continue;
    diagnostics.push({
      file: relativeInside(cwd, path.resolve(cwd, match[1])) || match[1],
      line: Number(match[2]), column: Number(match[3]),
      severity: match[4], source: 'eslint', rule: match[6] || '', message: match[5].slice(0, 1000),
    });
  }
  return diagnostics;
}

export function parseCommandDiagnostics(output, _command = '') {
  const text = String(output || '');
  const diagnostics = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^(.+?):(\d+):(\d+)[:\s-]+(error|warning|fatal)(?:\s+([^:]+))?:\s*(.*)$/i.exec(trimmed);
    if (!match) continue;
    diagnostics.push({
      file: match[1].replace(/\\/g, '/'),
      line: Number(match[2]), column: Number(match[3]),
      severity: match[4].toLowerCase() === 'warning' ? 'warning' : 'error',
      source: /tsc|TS\d+/i.test(trimmed) ? 'tsc' : 'command',
      rule: String(match[5] || '').trim(),
      message: String(match[6] || '').slice(0, 1000),
    });
  }
  return diagnostics.slice(0, 200);
}

export function isSupportedSourceFile(file) {
  const ext = path.extname(String(file || '').toLowerCase());
  return JS_EXTS.has(ext) || TS_EXTS.has(ext);
}

async function normalizeTargets(cwd, paths) {
  const input = Array.isArray(paths) ? paths : (paths ? [paths] : []);
  const seen = new Set();
  const targets = [];
  const rootReal = await fsp.realpath(cwd).catch(() => path.resolve(cwd));
  for (const raw of input.slice(0, MAX_TARGETS * 2)) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const candidate = path.resolve(cwd, raw);
    const rel = relativeInside(cwd, candidate);
    if (!rel) throw Object.assign(new Error(`路径越出项目目录：${raw}`), { status: 400, code: 'DIAGNOSTICS_PATH_OUTSIDE' });
    if (seen.has(rel)) continue;
    let stat;
    try { stat = await fsp.lstat(candidate); } catch { continue; }
    if (stat.isSymbolicLink()) {
      throw Object.assign(new Error(`不支持检查符号链接：${raw}`), { status: 400, code: 'DIAGNOSTICS_PATH_OUTSIDE' });
    }
    if (!stat.isFile()) continue;
    const real = await fsp.realpath(candidate).catch(() => '');
    if (!real || !relativeInside(rootReal, real)) {
      throw Object.assign(new Error(`路径越出项目目录：${raw}`), { status: 400, code: 'DIAGNOSTICS_PATH_OUTSIDE' });
    }
    if (stat.size > MAX_FILE_BYTES) continue;
    seen.add(rel);
    targets.push({ abs: candidate, rel });
    if (targets.length >= MAX_TARGETS) break;
  }
  return targets;
}

function localBin(cwd, packagePath) {
  const candidate = path.join(cwd, 'node_modules', ...packagePath.split('/'));
  return fs.existsSync(candidate) ? candidate : '';
}

export async function getDiagnostics({
  cwd,
  paths = [],
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  commands,
  includeTests = false,
} = {}) {
  const root = path.resolve(String(cwd || ''));
  let rootStat;
  try { rootStat = await fsp.stat(root); } catch { /* handled below */ }
  if (!rootStat?.isDirectory()) throw Object.assign(new Error(`诊断目录不存在：${root}`), { status: 400, code: 'DIAGNOSTICS_DIR_INVALID' });
  const budget = Math.max(1000, Math.min(120000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
  const started = Date.now();
  const targets = await normalizeTargets(root, paths);
  const targetRels = targets.map((item) => item.rel);
  const checks = [];
  const diagnostics = [];

  const nodeTargets = targets.filter((item) => JS_EXTS.has(path.extname(item.rel).toLowerCase()));
  if (nodeTargets.length) {
    const issues = [];
    for (const target of nodeTargets.slice(0, 20)) {
      const result = await runCapture(process.execPath, ['--check', target.abs], { cwd: root, env, timeoutMs: Math.min(budget, 10000) });
      if (result.unavailable) {
        checks.push({ name: 'syntax', kind: 'syntax', status: 'unavailable', message: 'Node.js --check 不可用' });
        break;
      }
      if (result.code !== 0) {
        const message = `${result.stderr || result.stdout || '语法检查失败'}`.split(/\r?\n/).find(Boolean) || '语法检查失败';
        issues.push({ file: target.rel, line: lineFromOutput(result.stderr), column: 0, severity: 'error', source: 'node', rule: 'syntax', message: String(message).slice(0, 1000) });
      }
    }
    diagnostics.push(...issues);
    checks.push({ name: 'syntax', kind: 'syntax', status: issues.length ? 'failed' : 'passed', diagnosticCount: issues.length, targetCount: nodeTargets.length });
  } else {
    checks.push({ name: 'syntax', kind: 'syntax', status: 'skipped', message: '没有可检查的 JavaScript 文件' });
  }

  const eslintBin = localBin(root, 'eslint/bin/eslint.js');
  let eslintTargets = targetRels;
  if (!eslintTargets.length) eslintTargets = ['.'];
  const eslintArgs = ['--format', 'json', '--no-warn-ignored', '--', ...eslintTargets];
  const eslintResult = eslintBin
    ? await runCapture(process.execPath, [eslintBin, ...eslintArgs], { cwd: root, env, timeoutMs: Math.min(budget, 30000) })
    : await runCapture('eslint', eslintArgs, { cwd: root, env, timeoutMs: Math.min(budget, 30000) });
  if (eslintResult.unavailable) {
    checks.push({ name: 'eslint', kind: 'lint', status: 'unavailable', message: '未找到 ESLint' });
  } else {
    const parsed = parseEslintOutput(eslintResult.stdout, eslintResult.stderr, root);
    const errors = parsed.filter((item) => item.severity === 'error');
    diagnostics.push(...parsed);
    checks.push({
      name: 'eslint', kind: 'lint',
      status: eslintResult.timedOut ? 'timed_out' : errors.length ? 'failed' : eslintResult.code === 0 ? 'passed' : 'failed',
      exitCode: eslintResult.code, timedOut: eslintResult.timedOut, durationMs: eslintResult.durationMs,
      diagnosticCount: parsed.length,
      message: eslintResult.code !== 0 && !parsed.length ? String(eslintResult.stderr || eslintResult.stdout || '').trim().slice(0, 500) : undefined,
    });
  }

  const hasTsconfig = fs.existsSync(path.join(root, 'tsconfig.json'));
  const tsTargets = targets.filter((item) => TS_EXTS.has(path.extname(item.rel).toLowerCase()));
  if (hasTsconfig || tsTargets.length) {
    const tscBin = localBin(root, 'typescript/bin/tsc');
    const tscArgs = ['--noEmit', '--pretty', 'false'];
    if (!hasTsconfig && tsTargets.length) tscArgs.push('--skipLibCheck', ...tsTargets.map((item) => item.abs));
    const tscResult = tscBin
      ? await runCapture(process.execPath, [tscBin, ...tscArgs], { cwd: root, env, timeoutMs: Math.min(budget, 60000) })
      : await runCapture('tsc', tscArgs, { cwd: root, env, timeoutMs: Math.min(budget, 60000) });
    if (tscResult.unavailable) {
      checks.push({ name: 'tsc', kind: 'type', status: 'unavailable', message: '未找到 TypeScript 编译器' });
    } else {
      const parsed = parseTscOutput(tscResult.stdout, tscResult.stderr, root);
      const errors = parsed.filter((item) => item.severity === 'error');
      diagnostics.push(...parsed);
      checks.push({
        name: 'tsc', kind: 'type',
        status: tscResult.timedOut ? 'timed_out' : errors.length ? 'failed' : tscResult.code === 0 ? 'passed' : 'failed',
        exitCode: tscResult.code, timedOut: tscResult.timedOut, durationMs: tscResult.durationMs,
        diagnosticCount: parsed.length,
        message: tscResult.code !== 0 && !parsed.length ? String(tscResult.stderr || tscResult.stdout || '').trim().slice(0, 500) : undefined,
      });
    }
  } else {
    checks.push({ name: 'tsc', kind: 'type', status: 'skipped', message: '项目没有 tsconfig.json 或 TypeScript 文件' });
  }

  if (Array.isArray(commands) && commands.length) {
    const { runVerification } = await import('./verify.js');
    const verified = await runVerification({ cwd: root, commands, env, timeoutMs: budget });
    for (const check of verified.checks || []) {
      const parsed = parseCommandDiagnostics(check.outputTail, check.command);
      diagnostics.push(...parsed);
      checks.push({
        name: check.command, kind: 'verify', status: check.ok ? 'passed' : 'failed',
        exitCode: check.exitCode, timedOut: check.timedOut, durationMs: check.durationMs,
        diagnosticCount: parsed.length, message: check.outputTail?.slice(-500),
      });
    }
  } else if (includeTests) {
    checks.push({ name: 'tests', kind: 'test', status: 'skipped', message: '未指定测试命令' });
  }

  const errors = diagnostics.filter((item) => item.severity === 'error');
  const failedChecks = checks.filter((item) => item.status === 'failed' || item.status === 'timed_out');
  return {
    ok: errors.length === 0 && failedChecks.length === 0,
    cwd: root,
    durationMs: Date.now() - started,
    files: targetRels,
    diagnostics: diagnostics.slice(0, 500),
    checks,
  };
}

export async function afterWrite({ cwd, paths = [], env = process.env, timeoutMs = 12000 } = {}) {
  try {
    const result = await getDiagnostics({ cwd, paths, env, timeoutMs: Math.min(Number(timeoutMs) || 12000, 20000) });
    return { ...result, status: result.ok ? 'passed' : 'failed', automatic: true };
  } catch (error) {
    return {
      ok: false, status: 'unverified', automatic: true,
      error: error?.message || String(error), code: error?.code || 'DIAGNOSTICS_FAILED',
      diagnostics: [], checks: [], durationMs: 0,
    };
  }
}
