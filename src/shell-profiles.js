import fs from 'node:fs';
import path from 'node:path';
import { findExecutable } from './catalog.js';

const PROFILE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

function executableKey(executable, platform) {
  const text = String(executable || '').trim();
  if (!text) return '';
  if (platform === 'win32') return path.win32.normalize(text).toLowerCase();
  return path.posix.normalize(text);
}

function basenameOf(executable) {
  const parts = String(executable || '').split(/[\\/]/);
  return parts[parts.length - 1] || String(executable || '');
}

function gitBashCandidates(env, platform, pathApi, find, exists, cache) {
  const candidates = [];
  const override = String(env.AGENTSPLIT_GIT_BASH || '').trim();
  if (override) {
    const found = find(override, { env, platform, cache }) || (exists(override) ? override : '');
    if (found) candidates.push(found);
  }
  const roots = [
    env.ProgramFiles,
    env['ProgramFiles(x86)'],
    env.LOCALAPPDATA ? pathApi.join(env.LOCALAPPDATA, 'Programs') : '',
  ].filter(Boolean);
  for (const root of roots) {
    candidates.push(pathApi.join(root, 'Git', 'bin', 'bash.exe'));
    candidates.push(pathApi.join(root, 'Git', 'usr', 'bin', 'bash.exe'));
  }
  const git = find('git.exe', { env, platform, cache }) || find('git', { env, platform, cache });
  if (git) {
    const root = pathApi.dirname(pathApi.dirname(git));
    candidates.push(pathApi.join(root, 'bin', 'bash.exe'));
    candidates.push(pathApi.join(root, 'usr', 'bin', 'bash.exe'));
  }
  return candidates;
}

/**
 * Discover usable per-pane shell profiles. The user's resolved default shell
 * stays profile id "default"; extra profiles are only listed when the
 * executable actually exists.
 */
export function discoverShellProfiles({
  shell,
  env = process.env,
  platform = process.platform,
  find = findExecutable,
  exists = fs.existsSync,
  cache = null,
} = {}) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const profiles = [];
  const seen = new Set();
  const add = (id, label, executable, kind, extra = {}) => {
    if (!PROFILE_ID_RE.test(id)) return;
    const exe = String(executable || '').trim();
    if (!exe) return;
    const key = executableKey(exe, platform);
    if (!key || seen.has(key)) return;
    seen.add(key);
    profiles.push({
      id,
      label: String(label || id),
      kind,
      executable: exe,
      basename: basenameOf(exe),
      ...extra,
    });
  };

  add('default', shell?.label || 'Shell', shell?.executable || '', shell?.kind || 'posix', { isDefault: true });

  if (platform === 'win32') {
    const pwsh = find('pwsh.exe', { env, platform, cache }) || find('pwsh', { env, platform, cache });
    add('pwsh', 'PowerShell 7', pwsh, 'powershell');
    const powershell = find('powershell.exe', { env, platform, cache }) || find('powershell', { env, platform, cache });
    add('windows-powershell', 'Windows PowerShell', powershell, 'powershell');
    const cmd =
      find(env.ComSpec || 'cmd.exe', { env, platform, cache }) ||
      (env.ComSpec && exists(env.ComSpec) ? env.ComSpec : '') ||
      find('cmd.exe', { env, platform, cache });
    add('cmd', '命令提示符 (cmd)', cmd, 'cmd');
    const gitBash =
      gitBashCandidates(env, platform, pathApi, find, exists, cache).find((candidate) => candidate && exists(candidate)) || '';
    add('git-bash', 'Git Bash', gitBash, 'posix');
    const wslCandidate = pathApi.join(env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe');
    const wsl = find('wsl.exe', { env, platform, cache }) || (exists(wslCandidate) ? wslCandidate : '');
    add('wsl', 'WSL', wsl, 'wsl');
  } else {
    for (const [id, label, name, fallbacks] of [
      ['bash', 'Bash', 'bash', ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash']],
      ['zsh', 'Zsh', 'zsh', ['/bin/zsh', '/usr/bin/zsh', '/usr/local/bin/zsh']],
      ['fish', 'Fish', 'fish', ['/usr/bin/fish', '/usr/local/bin/fish']],
    ]) {
      const found = find(name, { env, platform, cache }) || fallbacks.find((candidate) => exists(candidate)) || '';
      add(id, label, found, 'posix');
    }
  }
  return profiles;
}

export function findShellProfile(profiles, profileId) {
  const wanted = typeof profileId === 'string' && profileId.trim() ? profileId.trim() : 'default';
  const match = (profiles || []).find((profile) => profile.id === wanted);
  return match || null;
}

export function publicShellProfile(profile) {
  if (!profile) return null;
  return {
    id: profile.id,
    label: profile.label,
    kind: profile.kind,
    command: profile.basename || basenameOf(profile.executable),
    available: true,
    isDefault: Boolean(profile.isDefault),
  };
}
