import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { findExecutable } from './catalog.js';
import { writeFileAtomicSync } from './file-store.js';

function shellScript(name) {
  return fs.readFileSync(new URL(`./shell-integration/${name}`, import.meta.url), 'utf8');
}
const POWERSHELL_SCRIPT = shellScript('agentsplit-powershell.ps1');
const POSIX_SCRIPT = shellScript('agentsplit-posix.sh');
const FISH_SCRIPT = shellScript('agentsplit-fish.fish');
const BASH_BOOTSTRAP = shellScript('agentsplit-bash-bootstrap.sh');
const ZSH_ZSHENV = shellScript('zshenv');
const ZSH_ZPROFILE = shellScript('zprofile');
const ZSH_ZSHRC = shellScript('zshrc');
const CLINK_SCRIPT = `-- AgentSplit OSC 133 prompt integration for Clink / cmd. [agentsplit-managed]
if not clink or not clink.promptfilter or not clink.onendedit then return end
local esc, bel, active = string.char(27), string.char(7), false
local function osc(payload) return esc .. ']133;' .. payload .. bel end
local function osc7(payload) return esc .. ']7;' .. payload .. bel end
local function cwd_uri()
  local p = os.getcwd and os.getcwd() or ''
  if not p or p == '' then return nil end
  p = p:gsub('\\\\', '/')
  if p:match('^%a:/') then return 'file:///' .. p end
  if p:sub(1, 1) == '/' then return 'file://localhost' .. p end
  return 'file:///' .. p
end
local prompt = clink.promptfilter(80)
function prompt:filter(text)
  local prefix = ''
  if active then
    local code = 0
    if os.geterrorlevel then local ok, value = pcall(os.geterrorlevel); if ok then code = tonumber(value) or 0 end end
    prefix, active = osc('D;' .. tostring(code)), false
  end
  local cwd = cwd_uri()
  return prefix .. (cwd and osc7(cwd) or '') .. osc('A') .. text .. osc('B')
end
clink.onendedit(function(line) if line and line:match('%S') then clink.print(osc('C'), NONL); active = true end end)
`;
const SCRIPTS = [
  { name: 'agentsplit-powershell.ps1', content: POWERSHELL_SCRIPT },
  { name: 'agentsplit-posix.sh', content: POSIX_SCRIPT },
  { name: 'agentsplit-fish.fish', content: FISH_SCRIPT },
];
export function ensureShellIntegrationScripts(configDir) {
  const base = configDir || path.join(os.homedir(), '.agentsplit');
  const dir = path.join(base, 'shell-integration');
  const files = [];
  try {
    fs.mkdirSync(dir, { recursive: true });
    const writeIfChanged = (target, content) => {
      let current = '';
      try { current = fs.readFileSync(target, 'utf8'); } catch {}
      if (current !== content) writeFileAtomicSync(target, content, { encoding: 'utf8' });
      return target;
    };
    for (const script of SCRIPTS) files.push(writeIfChanged(path.join(dir, script.name), script.content));
    const bashBootstrap = writeIfChanged(path.join(dir, 'agentsplit-bash-bootstrap.sh'), BASH_BOOTSTRAP);
    const zshDir = path.join(dir, 'zsh'); fs.mkdirSync(zshDir, { recursive: true });
    writeIfChanged(path.join(zshDir, '.zshenv'), ZSH_ZSHENV);
    writeIfChanged(path.join(zshDir, '.zprofile'), ZSH_ZPROFILE);
    writeIfChanged(path.join(zshDir, '.zshrc'), ZSH_ZSHRC);
    const clinkScript = writeIfChanged(path.join(dir, 'agentsplit-clink.lua'), CLINK_SCRIPT);
    return { dir, files, bashBootstrap, zshDir, clinkScript, fishScript: path.join(dir, 'agentsplit-fish.fish') };
  } catch { return { dir: '', files: [], bashBootstrap: '', zshDir: '', clinkScript: '', fishScript: '' }; }
}
export function clinkScriptDirectory(env = process.env, home = os.homedir()) {
  const profile = String(env.CLINK_PROFILE || '').trim();
  if (profile) return path.resolve(profile);
  const base = env.LOCALAPPDATA ? path.resolve(env.LOCALAPPDATA) : path.join(env.USERPROFILE || home, 'AppData', 'Local');
  return path.join(base, 'clink');
}
export function detectClink({ env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  const candidates = [
    env.AGENTSPLIT_CLINK,
    env.CLINK_PATH,
    env.USERPROFILE && path.join(env.USERPROFILE, 'scoop', 'apps', 'clink', 'current', 'clink.bat'),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'Clink', 'clink.bat'),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'clink', 'clink.bat'),
    env.ProgramFiles && path.join(env.ProgramFiles, 'Clink', 'clink.bat'),
    path.join(home, 'scoop', 'apps', 'clink', 'current', 'clink.bat'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return path.resolve(candidate);
  }
  if (platform === 'win32') {
    for (const name of ['clink.bat', 'clink.cmd', 'clink.exe']) {
      try {
        const found = findExecutable(name, { env, platform });
        if (found) return path.resolve(found);
      } catch {
        // keep looking
      }
    }
  }
  return '';
}
const clinkAutorunCache = new Map();

/**
 * True when Clink's cmd AutoRun entry is already configured, in which case a
 * plain `cmd.exe` pane loads Clink (and our profile Lua script) by itself.
 */
export function isClinkAutorunActive(launcher, { env = process.env, platform = process.platform, run = execFileSync } = {}) {
  if (!launcher || (platform !== 'win32' && env.AGENTSPLIT_FORCE_CLINK !== '1')) return false;
  const useCache = run === execFileSync;
  const key = `${path.resolve(launcher)}:${env.ComSpec || 'cmd.exe'}`;
  const cached = useCache ? clinkAutorunCache.get(key) : null;
  if (cached && Date.now() - cached.at < 10000) return cached.active;
  let active = false;
  try {
    const comspec = env.ComSpec || 'cmd.exe';
    const output = run(
      comspec,
      ['/D', '/C', 'call %AGENTSPLIT_CLINK_LAUNCHER% autorun show'],
      {
        encoding: 'utf8',
        timeout: 1800,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...env, AGENTSPLIT_CLINK_LAUNCHER: `"${String(launcher).replace(/"/g, '')}"` },
      },
    );
    active = /inject\s+--autorun/i.test(String(output || ''));
  } catch (err) {
    active = /inject\s+--autorun/i.test(String(err?.stdout || ''));
  }
  if (useCache) clinkAutorunCache.set(key, { at: Date.now(), active });
  return active;
}

export function syncClinkUserScript({ enabled = true, env = process.env, home = os.homedir() } = {}) {
  if (process.platform !== 'win32' && env.AGENTSPLIT_FORCE_CLINK !== '1') return '';
  const dir = clinkScriptDirectory(env, home), target = path.join(dir, 'agentsplit-osc133.lua');
  if (!enabled) {
    try { const current = fs.readFileSync(target, 'utf8'); if (current.includes('[agentsplit-managed]')) fs.rmSync(target, { force: true }); } catch {}
    return '';
  }
  try {
    if (!fs.existsSync(dir)) return '';
    const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
    if (current !== CLINK_SCRIPT) writeFileAtomicSync(target, CLINK_SCRIPT, { encoding: 'utf8' });
    return target;
  } catch { return ''; }
}
