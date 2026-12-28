import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProtocolError } from './protocol.js';
import { decorateRemoteWorkspaces } from './remote-node-runtime.js';
import { planWorkspaceImport } from './remote-workspaces.js';

const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ROLE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

function expandHome(value, homeDir) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (text === '~' || text.startsWith('~/') || text.startsWith('~\\')) {
    return path.join(homeDir, text.slice(1));
  }
  return text;
}

function readTextFile(filePath, label) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    throw createProtocolError('INVALID_ARGUMENTS', `${label}不存在：${filePath}`, 400);
  }
  if (!stat.isFile()) throw createProtocolError('INVALID_ARGUMENTS', `${label}不是文件：${filePath}`, 400);
  if (stat.size > MAX_CONFIG_BYTES) throw createProtocolError('INVALID_ARGUMENTS', `${label}超过 ${MAX_CONFIG_BYTES} 字节上限`, 413);
  return fs.readFileSync(filePath, 'utf8');
}

/** Parse the subset of ~/.ssh/config needed to resolve exact Host aliases. */
export function parseSshConfig(text, { homeDir = os.homedir() } = {}) {
  const hosts = new Map();
  let current = null;
  const finishBlock = () => {
    if (!current) return;
    for (const alias of current.aliases) {
      hosts.set(alias.toLowerCase(), { alias, ...current.options });
    }
    current = null;
  };
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const match = /^([A-Za-z0-9_]+)(?:\s*=\s*|\s+)(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = match[2].trim().replace(/^"|"$/g, '');
    if (key === 'host') {
      finishBlock();
      const aliases = value.split(/\s+/).filter((item) => item && !/[*?!]/.test(item));
      current = { aliases, options: {} };
      continue;
    }
    if (!current) continue;
    if (key === 'hostname') current.options.hostName = value;
    else if (key === 'user') current.options.user = value;
    else if (key === 'port') current.options.port = value;
    else if (key === 'identityfile' && !current.options.identityFile) current.options.identityFile = value;
    else if (key === 'proxyjump') current.options.proxyJump = value;
    else if (key === 'proxycommand') current.options.proxyCommand = value;
  }
  finishBlock();
  const resolved = new Map();
  for (const [alias, entry] of hosts.entries()) {
    const identityRaw = expandHome(entry.identityFile, homeDir);
    const identityFile = identityRaw && /^(\/|[A-Za-z]:[\\/]|\\\\)/.test(identityRaw)
      ? identityRaw
      : identityRaw ? path.resolve(homeDir, identityRaw) : '';
    const port = Number(entry.port);
    resolved.set(alias, {
      alias: entry.alias,
      hostName: entry.hostName || '',
      user: entry.user || '',
      port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null,
      identityFile,
      proxyJump: entry.proxyJump || '',
      proxyCommand: entry.proxyCommand || '',
    });
  }
  return resolved;
}

export function parseNodesCatalog(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw createProtocolError('INVALID_ARGUMENTS', `nodes.json 不是有效 JSON：${error.message}`, 400);
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.nodes)) {
    throw createProtocolError('INVALID_ARGUMENTS', 'nodes.json 缺少 nodes 数组', 400);
  }
  const nodes = [];
  for (const raw of parsed.nodes) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const id = String(raw.id || '').trim();
    const sshAlias = String(raw.sshAlias || raw.ssh_alias || '').trim();
    const role = String(raw.role || raw.role || '').trim();
    if (!ID_RE.test(id) || !ID_RE.test(sshAlias)) continue;
    if (role && !ROLE_RE.test(role)) continue;
    const maxConcurrent = Number.isInteger(Number(raw.maxConcurrent)) && Number(raw.maxConcurrent) >= 1 && Number(raw.maxConcurrent) <= 16
      ? Number(raw.maxConcurrent)
      : 1;
    nodes.push({ id, sshAlias, role, maxConcurrent });
  }
  return nodes;
}

function sameTarget(workspace, remote) {
  const current = workspace?.remote || {};
  if (!current || current.kind !== 'ssh' || remote.kind !== 'ssh' || !workspace?.remote) return false;
  return current.host === remote.host
    && (current.user || '') === (remote.user || '')
    && (current.port || 22) === (remote.port || 22);
}

function findExistingWorkspace(workspaces, node, remote) {
  const prefixes = [`${node.id} ·`, `${node.id} `, `${node.sshAlias} ·`, `${node.sshAlias} `];
  return workspaces.find((ws) => ws.name === node.id || ws.name === node.sshAlias || prefixes.some((prefix) => ws.name.startsWith(prefix)))
    || workspaces.find((ws) => sameTarget(ws, remote));
}

function defaultRemoteCwd(user) {
  if (!user) return '';
  return user === 'root' ? '/root' : `/home/${user}`;
}

/**
 * Import/refresh SSH workspaces from an external nodes.json catalog plus the
 * local SSH config aliases. Existing workspaces keep their display name,
 * remote cwd, forwards and project mappings unless fields come from the catalog.
 */
export async function importRemoteNodes({
  configDir, filePath, sshConfigPath = '', homeDir = os.homedir(), log = console, preview = false, expectedRevision, expectedSource,
}) {
  if (typeof configDir !== 'string' || !configDir.trim()) {
    throw createProtocolError('INVALID_ARGUMENTS', '未配置数据目录，无法导入远程节点', 503);
  }
  const catalogPath = path.resolve(expandHome(filePath, homeDir));
  if (!path.isAbsolute(catalogPath)) throw createProtocolError('INVALID_ARGUMENTS', 'nodes.json 路径必须是绝对路径', 400);
  const sshPath = sshConfigPath ? path.resolve(expandHome(sshConfigPath, homeDir)) : path.join(homeDir, '.ssh', 'config');
  const catalog = readTextFile(catalogPath, 'nodes.json');
  const ssh = readTextFile(sshPath, 'SSH 配置');
  const source = crypto.createHash('sha256').update(JSON.stringify([catalog, ssh])).digest('hex');
  if (expectedSource !== undefined && source !== expectedSource) {
    throw createProtocolError('IMPORT_CHANGED', '导入文件已更改，请重新预览', 409);
  }
  const nodes = parseNodesCatalog(catalog);
  const sshHosts = parseSshConfig(ssh, { homeDir });
  const workspaceFile = path.join(configDir, 'remote-workspaces.json');
  const plan = await planWorkspaceImport(workspaceFile, { log, preview, expectedRevision }, (workspaces, save) => {
    const skipped = [];
    let imported = 0;
    let updated = 0;
    let unchanged = 0;
    for (const node of nodes) {
      const resolved = sshHosts.get(node.sshAlias.toLowerCase());
      if (!resolved) {
        skipped.push({ id: node.id, sshAlias: node.sshAlias, reason: 'SSH 配置中未找到该 Host 别名' });
        continue;
      }
      if (!resolved.hostName) {
        skipped.push({ id: node.id, sshAlias: node.sshAlias, reason: 'SSH 配置缺少 HostName' });
        continue;
      }
      if (resolved.proxyJump || resolved.proxyCommand) {
        skipped.push({ id: node.id, sshAlias: node.sshAlias, reason: 'SSH 配置使用了 ProxyJump / ProxyCommand，AgentSplit 远程目标暂不支持' });
        continue;
      }
      const existing = findExistingWorkspace(workspaces, node, {
        kind: 'ssh',
        host: resolved.hostName,
        user: resolved.user,
        port: resolved.port,
      });
      const remote = {
        kind: 'ssh',
        host: resolved.hostName,
        ...(resolved.user ? { user: resolved.user } : {}),
        ...(resolved.port ? { port: resolved.port } : {}),
        identityFile: resolved.identityFile || existing?.remote?.identityFile || '',
        ...(existing?.remote?.cwd ? { cwd: existing.remote.cwd } : { cwd: defaultRemoteCwd(resolved.user) }),
        ...(Array.isArray(existing?.remote?.forwards) && existing.remote.forwards.length ? { forwards: existing.remote.forwards } : {}),
      };
      const name = existing?.name || `${node.id} · ${node.role || 'ssh'}`;
      if (existing) {
        const sameRole = (existing.role || '') === (node.role || '');
        const sameMax = (existing.maxConcurrent || 1) === node.maxConcurrent;
        const sameRemote = sameTarget(existing, remote)
          && (existing.remote?.cwd || '') === (remote.cwd || '')
          && (existing.remote?.identityFile || '') === (remote.identityFile || '');
        if (sameRole && sameMax && sameRemote) {
          unchanged += 1;
          continue;
        }
        save({
          id: existing.id,
          name,
          role: node.role || undefined,
          maxConcurrent: node.maxConcurrent,
          remote,
        });
        updated += 1;
      } else {
        save({
          name,
          role: node.role || undefined,
          maxConcurrent: node.maxConcurrent,
          remote,
        });
        imported += 1;
      }
    }
    return { imported, updated, unchanged, skipped };
  });
  return {
    ...plan, ok: true, preview, source, filePath: catalogPath, sshConfigPath: sshPath,
    workspaces: decorateRemoteWorkspaces(plan.workspaces),
  };
}
