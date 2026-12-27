import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MCP_TOOLS } from '../src/agent-mcp.js';
import { prepareRemoteExecution } from '../src/remote-command.js';
import { importRemoteNodes, parseNodesCatalog, parseSshConfig } from '../src/remote-node-import.js';
import {
  acquireRemoteSlot,
  beginRemoteActivity,
  finishRemoteActivity,
  remoteRuntimeStatus,
  resetRemoteRuntime,
  setRemoteHealth,
} from '../src/remote-node-runtime.js';
import { remoteRunInvocation, sshInvocation } from '../src/remote-ssh.js';
import { listRemoteWorkspaces, saveRemoteWorkspace } from '../src/remote-workspaces.js';
import { matchingRemoteWorkspaces, selectRemoteWorkspace } from '../src/remote-workspace-select.js';
import { cleanLocalProjectPath, cleanRemoteProjectPath } from '../src/remote-sync.js';

const tools = new Map(MCP_TOOLS.map((tool) => [tool.name, tool]));

function makeDir(prefix = 'agentsplit-fleet-') {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('remote workspaces persist role, maxConcurrent and project mappings with validation', async () => {
  const root = makeDir();
  try {
    const file = path.join(root, 'remote-workspaces.json');
    const first = await saveRemoteWorkspace(file, {
      name: 'build-box',
      role: 'build',
      maxConcurrent: 2,
      localProjectPath: '/tmp/project',
      remoteProjectPath: '/srv/project',
      remote: { kind: 'ssh', host: 'example.com', user: 'deploy', cwd: '/home/deploy' },
    }, { log: { warn() {} } });
    assert.equal(first.workspace.role, 'build');
    assert.equal(first.workspace.maxConcurrent, 2);
    assert.equal(first.workspace.localProjectPath, '/tmp/project');
    assert.equal(first.workspace.remoteProjectPath, '/srv/project');

    const preserved = await saveRemoteWorkspace(file, {
      id: first.workspace.id,
      name: 'build-box renamed',
      remote: first.workspace.remote,
    }, { log: { warn() {} } });
    assert.equal(preserved.workspace.role, 'build');
    assert.equal(preserved.workspace.maxConcurrent, 2);
    assert.equal(preserved.workspace.localProjectPath, '/tmp/project');
    assert.equal(preserved.workspace.remoteProjectPath, '/srv/project');

    const cleared = await saveRemoteWorkspace(file, {
      id: first.workspace.id,
      name: 'build-box renamed',
      role: '',
      maxConcurrent: '',
      localProjectPath: '',
      remoteProjectPath: '',
      remote: first.workspace.remote,
    }, { log: { warn() {} } });
    assert.equal('role' in cleared.workspace, false);
    assert.equal('maxConcurrent' in cleared.workspace, false);
    assert.equal('localProjectPath' in cleared.workspace, false);
    assert.equal('remoteProjectPath' in cleared.workspace, false);

    await assert.rejects(
      saveRemoteWorkspace(file, { role: 'bad role!', remote: { kind: 'ssh', host: 'example.com' } }),
      (error) => error.code === 'INVALID_WORKSPACE_ROLE',
    );
    await assert.rejects(
      saveRemoteWorkspace(file, { maxConcurrent: 17, remote: { kind: 'ssh', host: 'example.com' } }),
      (error) => error.code === 'INVALID_MAX_CONCURRENT',
    );
    await assert.rejects(
      saveRemoteWorkspace(file, { localProjectPath: 'relative/path', remote: { kind: 'ssh', host: 'example.com' } }),
      (error) => error.code === 'INVALID_WORKSPACE_PATH',
    );
    await assert.rejects(
      saveRemoteWorkspace(file, { remoteProjectPath: 'relative/path', remote: { kind: 'ssh', host: 'example.com' } }),
      (error) => error.code === 'INVALID_WORKSPACE_PATH',
    );
    assert.equal((await listRemoteWorkspaces(file, { log: { warn() {} } })).workspaces.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('remote runtime enforces per-node concurrency and FIFO queue timeouts', async () => {
  resetRemoteRuntime();
  try {
    const id = 'rw_queue_test';
    const first = await acquireRemoteSlot(id, 1, { queueTimeoutMs: 1000 });
    assert.equal(first.queuedMs, 0);
    await assert.rejects(
      acquireRemoteSlot(id, 1, { queueTimeoutMs: 40 }),
      (error) => error.code === 'REMOTE_NODE_BUSY' && error.status === 429,
    );
    let secondResolved = false;
    const secondPromise = acquireRemoteSlot(id, 1, { queueTimeoutMs: 1000 }).then((lease) => {
      secondResolved = true;
      return lease;
    });
    assert.equal(secondResolved, false);
    const statusBusy = remoteRuntimeStatus({ id, maxConcurrent: 1 });
    assert.equal(statusBusy.busy, true);
    assert.equal(statusBusy.active, 1);
    first.release();
    const second = await secondPromise;
    assert.equal(secondResolved, true);
    second.release();
    const statusIdle = remoteRuntimeStatus({ id, maxConcurrent: 1 });
    assert.equal(statusIdle.busy, false);
    assert.equal(statusIdle.active, 0);

    const runs = await Promise.all([
      acquireRemoteSlot('rw_queue_parallel', 2, { queueTimeoutMs: 1000 }),
      acquireRemoteSlot('rw_queue_parallel', 2, { queueTimeoutMs: 1000 }),
    ]);
    assert.equal(remoteRuntimeStatus({ id: 'rw_queue_parallel', maxConcurrent: 2 }).active, 2);
    runs.forEach((lease) => lease.release());
  } finally {
    resetRemoteRuntime();
  }
});

test('remote runtime records activity summaries and lastRun without command bodies', () => {
  resetRemoteRuntime();
  try {
    const workspace = { id: 'rw_activity', maxConcurrent: 1 };
    const activity = beginRemoteActivity(workspace.id, { kind: 'exec', role: 'build' });
    const summary = finishRemoteActivity(workspace.id, activity.id, {
      ok: false,
      exitCode: 7,
      timedOut: false,
      truncated: false,
      error: 'command failed',
    });
    assert.equal(summary.ok, false);
    assert.equal(summary.exitCode, 7);
    const status = remoteRuntimeStatus(workspace);
    assert.equal(status.lastRun.id, summary.id);
    assert.equal(status.lastRun.ok, false);
    assert.equal('command' in status.lastRun, false);
  } finally {
    resetRemoteRuntime();
  }
});

test('remote workspace selection fails over to healthy nodes and reports all-unhealthy', async () => {
  resetRemoteRuntime();
  try {
    const workspaces = [
      { id: 'rw_a', name: 'bad', role: 'build', maxConcurrent: 1, remote: { kind: 'ssh', host: 'a' } },
      { id: 'rw_b', name: 'good', role: 'build', maxConcurrent: 1, remote: { kind: 'ssh', host: 'b' } },
    ];
    assert.equal(matchingRemoteWorkspaces(workspaces, { role: 'build' }).length, 2);
    assert.throws(() => matchingRemoteWorkspaces(workspaces, {}), (error) => error.code === 'INVALID_ARGUMENTS');
    setRemoteHealth('rw_a', { status: 'unhealthy', latencyMs: 50, error: 'connection refused', failureKind: 'network' });
    setRemoteHealth('rw_b', { status: 'healthy', latencyMs: 120, load1: 0.2 });
    const picked = await selectRemoteWorkspace(workspaces, { role: 'build' }, { env: {} });
    assert.equal(picked.workspace.id, 'rw_b');
    assert.equal(picked.selectedBy, 'failover');
    assert.equal(picked.probed, false);

    setRemoteHealth('rw_b', { status: 'unhealthy', latencyMs: 50, error: 'auth failed', failureKind: 'auth' });
    await assert.rejects(
      selectRemoteWorkspace(workspaces, { role: 'build' }, { env: {} }),
      (error) => error.code === 'REMOTE_NODES_UNAVAILABLE' && error.status === 502,
    );
    const exact = await selectRemoteWorkspace(workspaces, { workspaceId: 'rw_a' }, { env: {} });
    assert.equal(exact.workspace.id, 'rw_a');
    assert.equal(exact.selectedBy, 'exact');
  } finally {
    resetRemoteRuntime();
  }
});

test('SSH and Docker invocations validate targets and keep argv separate', () => {
  const ssh = sshInvocation({ kind: 'ssh', host: 'example.com', user: 'deploy', port: 2222, identityFile: '/tmp/key' }, {});
  assert.equal(ssh.args.includes('IdentitiesOnly=yes'), true);
  assert.equal(ssh.args.includes('-i'), true);
  assert.equal(ssh.args.at(-1), 'deploy@example.com');

  const docker = remoteRunInvocation({
    kind: 'docker', container: 'dev-box', user: 'root', workdir: '/workspace', shell: '/bin/bash',
  }, 'echo ok', { AGENTSPLIT_DOCKER: '/usr/bin/docker' });
  assert.equal(docker.command, '/usr/bin/docker');
  assert.deepEqual(docker.args, ['exec', '-i', '-u', 'root', '-w', '/workspace', 'dev-box', '/bin/bash', '-c', 'echo ok']);

  const prepared = prepareRemoteExecution({
    id: 'rw_docker', name: 'docker', remote: { kind: 'docker', container: 'dev-box', workdir: '/workspace', shell: '/bin/sh' },
  }, { command: 'printf ok', cwd: '/other', env: {} });
  assert.equal(prepared.cwd, '/other');
  assert.equal(prepared.invocation.args.includes('/other'), true);
  assert.throws(
    () => prepareRemoteExecution({
      id: 'rw_win', name: 'win', remote: { kind: 'docker', container: 'dev-box', shell: 'powershell' },
    }, { command: 'echo ok', env: {} }),
    (error) => error.code === 'REMOTE_TYPE_UNSUPPORTED',
  );
});

test('manual nodes.json + SSH config import creates, updates and skips workspaces', async () => {
  const root = makeDir();
  try {
    const nodesFile = path.join(root, 'nodes.json');
    const sshFile = path.join(root, 'ssh_config');
    fs.writeFileSync(nodesFile, JSON.stringify({
      schemaVersion: 1,
      nodes: [
        { id: 'box', sshAlias: 'box', role: 'build', maxConcurrent: 2 },
        { id: 'skip', sshAlias: 'absent', role: 'test', maxConcurrent: 1 },
      ],
    }));
    fs.writeFileSync(sshFile, [
      'Host box',
      '  HostName 203.0.113.20',
      '  User deploy',
      '  Port 2222',
      '  IdentityFile ~/.ssh/id_ed25519',
    ].join('\n'));
    const parsedNodes = parseNodesCatalog(fs.readFileSync(nodesFile, 'utf8'));
    assert.equal(parsedNodes.length, 2);
    const parsedHosts = parseSshConfig(fs.readFileSync(sshFile, 'utf8'), { homeDir: root });
    assert.equal(parsedHosts.get('box').hostName, '203.0.113.20');
    assert.equal(parsedHosts.get('box').identityFile, path.join(root, '.ssh', 'id_ed25519'));

    const configDir = path.join(root, 'config');
    const first = await importRemoteNodes({ configDir, filePath: nodesFile, sshConfigPath: sshFile, homeDir: root, log: { warn() {} } });
    assert.equal(first.imported, 1);
    assert.equal(first.unchanged, 0);
    assert.equal(first.skipped.length, 1);
    const workspace = first.workspaces.find((item) => item.name === 'box · build');
    assert.equal(workspace.role, 'build');
    assert.equal(workspace.maxConcurrent, 2);
    assert.equal(workspace.remote.host, '203.0.113.20');
    assert.equal(workspace.remote.port, 2222);
    assert.equal(workspace.remote.cwd, '/home/deploy');

    const second = await importRemoteNodes({ configDir, filePath: nodesFile, sshConfigPath: sshFile, homeDir: root, log: { warn() {} } });
    assert.equal(second.unchanged, 1);
    assert.equal(second.imported, 0);
    assert.equal(second.updated, 0);

    fs.writeFileSync(nodesFile, JSON.stringify({
      schemaVersion: 1,
      nodes: [{ id: 'box', sshAlias: 'box', role: 'review', maxConcurrent: 1 }],
    }));
    const third = await importRemoteNodes({ configDir, filePath: nodesFile, sshConfigPath: sshFile, homeDir: root, log: { warn() {} } });
    assert.equal(third.updated, 1);
    assert.equal(third.workspaces.find((item) => item.role === 'review').name, 'box · build');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('remote sync path validation rejects relative paths, root destination and missing directories', () => {
  const root = makeDir();
  try {
    assert.equal(cleanLocalProjectPath(root), path.resolve(root));
    assert.throws(() => cleanLocalProjectPath('relative/path'), (error) => error.code === 'INVALID_ARGUMENTS');
    assert.throws(() => cleanLocalProjectPath(path.join(root, 'missing')), (error) => error.code === 'INVALID_ARGUMENTS');
    assert.equal(cleanRemoteProjectPath('/srv/app/./sub'), '/srv/app/sub');
    assert.throws(() => cleanRemoteProjectPath('/'), (error) => error.code === 'INVALID_ARGUMENTS');
    assert.throws(() => cleanRemoteProjectPath('relative'), (error) => error.code === 'INVALID_ARGUMENTS');
    assert.throws(() => cleanRemoteProjectPath(''), (error) => error.code === 'INVALID_ARGUMENTS');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('MCP remote_probe, remote_job and remote_sync map to their REST routes', async () => {
  const calls = [];
  const api = async (method, pathname, options = {}) => {
    calls.push({ method, pathname, query: options.query, body: options.body });
    return { ok: true, jobs: [] };
  };
  const probe = tools.get('remote_probe');
  const job = tools.get('remote_job');
  const sync = tools.get('remote_sync');
  const exec = tools.get('remote_exec');
  assert.ok(probe && job && sync && exec);

  await probe.handler({ role: 'build', timeoutMs: 5000 }, { api });
  await job.handler({ action: 'list', workspaceId: 'rw_1', limit: 5 }, { api });
  await job.handler({ action: 'status', jobId: 'rj_abc12345' }, { api });
  await job.handler({ action: 'logs', jobId: 'rj_abc12345', stream: 'stdout', offset: 10, limit: 100 }, { api });
  await job.handler({ action: 'cancel', jobId: 'rj_abc12345' }, { api });
  await sync.handler({ role: 'test', localPath: '/tmp/project', remotePath: '/srv/project' }, { api });
  await exec.handler({ role: 'build', command: 'echo ok', background: true, timeoutMs: 60000 }, { api });
  await assert.rejects(exec.handler({ role: 'build', command: 'echo ok', timeoutMs: 3600000 }, { api }), /1000–600000/);
  await assert.rejects(job.handler({ action: 'logs' }, { api }), /jobId/);

  assert.equal(calls[0].pathname, '/api/remote-probe');
  assert.equal(calls[0].query.role, 'build');
  assert.equal(calls[1].pathname, '/api/remote-jobs');
  assert.equal(calls[2].pathname, '/api/remote-jobs/rj_abc12345');
  assert.equal(calls[3].pathname, '/api/remote-jobs/rj_abc12345/logs');
  assert.equal(calls[3].query.offset, 10);
  assert.equal(calls[4].method, 'POST');
  assert.equal(calls[4].pathname, '/api/remote-jobs/rj_abc12345/cancel');
  assert.equal(calls[5].pathname, '/api/remote-sync');
  assert.equal(calls[5].body.role, 'test');
  assert.equal(calls[6].pathname, '/api/remote-exec');
  assert.equal(calls[6].body.background, true);
});
