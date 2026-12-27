import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectPaneDescriptors,
  descriptorsInProject,
  formatPaneResource,
  isPathInsideProjectClient,
  mapLayoutPaneIds,
  normalizeProjectKeyClient,
  paneDescriptorFromMeta,
} from '../public/src/workspace-model.js';

test('normalizeProjectKeyClient normalizes Windows and POSIX paths', () => {
  assert.equal(normalizeProjectKeyClient('D:/Work/Proj/', 'win32'), 'd:\\work\\proj');
  assert.equal(normalizeProjectKeyClient('/Work/Proj/', 'linux'), '/Work/Proj');
  assert.equal(normalizeProjectKeyClient('  ', 'linux'), '');
});

test('paneDescriptorFromMeta preserves restore fields and drops missing cwd', () => {
  const meta = {
    id: 'p2',
    title: 'Agent',
    cwd: 'D:/work/proj',
    requestedAdapterId: 'omp',
    shellProfileId: 'default',
    scriptCommand: 'npm run dev',
    agentSession: { agent: 'omp', path: 'C:/sessions/a.jsonl', id: 's1', source: 'extension' },
  };
  assert.deepEqual(paneDescriptorFromMeta(meta), {
    id: 'p2',
    title: 'Agent',
    cwd: 'D:/work/proj',
    adapterId: 'omp',
    shellProfileId: 'default',
    initialCommand: 'npm run dev',
    resumeSession: { agent: 'omp', path: 'C:/sessions/a.jsonl', id: 's1', source: 'extension' },
  });
  assert.equal(paneDescriptorFromMeta({ id: 'p1', cwd: '' }), null);
  const list = collectPaneDescriptors(new Map([['p1', meta], ['bad', { id: 'bad' }]]));
  assert.equal(list.length, 1);

  // Right after restore, before the agent extension reports a live session,
  // the saved resume pointer must survive the workspace snapshot.
  const restoring = paneDescriptorFromMeta({
    id: 'p3',
    title: 'Oh My Pi',
    cwd: 'D:/work/proj',
    requestedAdapterId: 'omp',
    agentSession: null,
    resumeSession: { agent: 'omp', path: 'C:/sessions/old.jsonl', id: 'old-1', source: 'herdr:omp' },
  });
  assert.deepEqual(restoring.resumeSession, {
    agent: 'omp',
    path: 'C:/sessions/old.jsonl',
    id: 'old-1',
    source: 'herdr:omp',
  });

  // A live extension-reported session still wins over the initial pointer.
  const both = paneDescriptorFromMeta({
    id: 'p4',
    cwd: 'D:/work/proj',
    requestedAdapterId: 'omp',
    agentSession: { agent: 'omp', path: 'C:/sessions/new.jsonl', id: 'new-1', source: 'herdr:omp' },
    resumeSession: { agent: 'omp', path: 'C:/sessions/old.jsonl', id: 'old-1', source: 'herdr:omp' },
  });
  assert.equal(both.resumeSession.path, 'C:/sessions/new.jsonl');
});

test('paneDescriptorFromMeta preserves remote targets and omits invalid ones', () => {
  const ssh = {
    kind: 'ssh',
    host: 'example.com',
    user: 'deploy',
    port: 2222,
    identityFile: 'C:/keys/id',
    cwd: '/srv/app',
    forwards: [{ type: 'local', bind: '127.0.0.1', port: 8080, host: 'localhost', targetPort: 80 }],
  };
  const sshDescriptor = paneDescriptorFromMeta({
    id: 'p5', title: 'SSH', cwd: 'D:/work/proj', requestedAdapterId: 'shell', remote: ssh,
  });
  assert.deepEqual(sshDescriptor.remote, ssh);
  const dockerDescriptor = paneDescriptorFromMeta({
    id: 'p6',
    cwd: 'D:/work/proj',
    requestedAdapterId: 'shell',
    remote: { kind: 'docker', container: 'dev-box', shell: 'bash', user: 'root', workdir: '/workspace' },
  });
  assert.deepEqual(dockerDescriptor.remote, {
    kind: 'docker', container: 'dev-box', shell: 'bash', user: 'root', workdir: '/workspace',
  });
  const localDescriptor = paneDescriptorFromMeta({ id: 'p7', cwd: 'D:/work/proj', remote: null });
  assert.equal('remote' in localDescriptor, false);
  const invalidDescriptor = paneDescriptorFromMeta({ id: 'p8', cwd: 'D:/work/proj', remote: { kind: 'ssh' } });
  assert.equal('remote' in invalidDescriptor, false);
});

test('mapLayoutPaneIds remaps leaves and collapses unmatched splits', () => {
  const layout = {
    type: 'split',
    dir: 'row',
    ratio: 0.5,
    a: { type: 'leaf', paneId: 'p1' },
    b: {
      type: 'split',
      dir: 'col',
      ratio: 0.6,
      a: { type: 'leaf', paneId: 'p2' },
      b: { type: 'leaf', paneId: 'p3' },
    },
  };
  const mapped = mapLayoutPaneIds(layout, new Map([['p1', 'p5'], ['p2', 'p6'], ['p3', 'p7']]));
  assert.deepEqual(mapped.a, { type: 'leaf', paneId: 'p5' });
  assert.equal(mapped.b.a.paneId, 'p6');
  assert.equal(mapLayoutPaneIds(layout, new Map([['p1', 'p5']])).type, 'leaf');
  assert.equal(mapLayoutPaneIds(layout, new Map()), null);
});

test('isPathInsideProjectClient and descriptorsInProject filter by project boundary', () => {
  assert.equal(isPathInsideProjectClient('D:/Work/Proj/sub', 'D:/work/proj', 'win32'), true);
  assert.equal(isPathInsideProjectClient('D:/Work/Proj2', 'D:/work/proj', 'win32'), false);
  assert.equal(isPathInsideProjectClient('/work/proj/sub', '/work/proj', 'linux'), true);
  assert.equal(isPathInsideProjectClient('/work/proj2', '/work/proj', 'linux'), false);
  const descriptors = [
    { id: 'p1', cwd: '/work/proj' },
    { id: 'p2', cwd: '/work/other' },
  ];
  assert.deepEqual(descriptorsInProject(descriptors, '/work/proj', 'linux').map((item) => item.id), ['p1']);
});

test('formatPaneResource renders CPU and memory compactly', () => {
  assert.equal(formatPaneResource(null), '');
  assert.equal(formatPaneResource({ processCount: 0 }), '');
  assert.equal(formatPaneResource({ processCount: 2, cpuPercent: 3.24, memoryBytes: 12 * 1024 * 1024 }), '3.2% · 12 MB');
});
