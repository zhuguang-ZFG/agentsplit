import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  deleteProjectWorkspace,
  getProjectWorkspace,
  readProjectWorkspaces,
  saveProjectWorkspace,
  workspaceKey,
} from '../src/project-workspaces.js';

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-workspaces-'));
  return { dir, file: path.join(dir, 'workspaces.json') };
}

test('workspaceKey normalizes Windows case and POSIX paths', () => {
  assert.equal(workspaceKey('D:/Work/Proj/', 'win32'), 'd:\\work\\proj');
  assert.equal(workspaceKey('/Work/Proj///', 'linux'), '/Work/Proj');
  assert.equal(workspaceKey('', 'linux'), '');
});

test('saveProjectWorkspace sanitizes panes/layout and isolates projects', async () => {
  const { dir, file } = tempFile();
  try {
    const savedA = await saveProjectWorkspace(
      file,
      'D:/Work/A',
      {
        panes: [
          { id: 'p1', title: 'Shell', cwd: 'D:/Work/A', adapterId: 'shell', shellProfileId: 'pwsh', initialCommand: 'npm run dev' },
          { id: 'p2', title: 'Agent', cwd: 'D:/Work/A/sub', adapterId: 'pi', resumeSession: { agent: 'pi', id: 's1', path: 'C:/s.jsonl' } },
          { id: 'bad', title: 'missing cwd' },
          { id: 'p1', title: 'duplicate', cwd: 'D:/Work/A' },
        ],
        layout: {
          type: 'split',
          dir: 'row',
          ratio: 0.4,
          a: { type: 'leaf', paneId: 'p1' },
          b: { type: 'leaf', paneId: 'p2' },
        },
        focusedPaneId: 'p2',
      },
      { platform: 'win32' },
    );
    assert.equal(savedA.panes.length, 2);
    assert.equal(savedA.layout.ratio, 0.4);
    assert.equal(savedA.focusedPaneId, 'p2');
    await saveProjectWorkspace(file, 'D:/Work/B', { panes: [], layout: null }, { platform: 'win32' });
    const loadedA = await getProjectWorkspace(file, 'd:\\work\\a', { platform: 'win32' });
    assert.equal(loadedA.panes.length, 2);
    assert.equal(loadedA.panes[0].shellProfileId, 'pwsh');
    assert.equal(loadedA.panes[1].resumeSession.id, 's1');
    const all = await readProjectWorkspaces(file, { platform: 'win32' });
    assert.equal(Object.keys(all).length, 2);
    const deleted = await deleteProjectWorkspace(file, 'D:/Work/B', { platform: 'win32' });
    assert.match(deleted.deleted, /work\\b/);
    assert.equal(await getProjectWorkspace(file, 'D:/Work/B', { platform: 'win32' }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('invalid workspace payloads are rejected and corrupt files recover empty', async () => {
  const { dir, file } = tempFile();
  try {
    await assert.rejects(() => saveProjectWorkspace(file, '', { panes: [] }), /路径不能为空/);
    fs.writeFileSync(file, '{not json');
    assert.deepEqual(await readProjectWorkspaces(file), {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('saveProjectWorkspace preserves vertical layouts and the full pane limit', async () => {
  const { dir, file } = tempFile();
  try {
    const panes = Array.from({ length: 16 }, (_, index) => ({
      id: `p${index + 1}`,
      cwd: 'D:/Work/Vertical',
      adapterId: 'shell',
    }));
    const layout = {
      type: 'split',
      dir: 'row',
      ratio: 0.5,
      a: { type: 'leaf', paneId: 'p1' },
      b: {
        type: 'split',
        dir: 'col',
        ratio: 0.4,
        a: { type: 'leaf', paneId: 'p2' },
        b: { type: 'leaf', paneId: 'p3' },
      },
    };
    const saved = await saveProjectWorkspace(
      file,
      'D:/Work/Vertical',
      { panes, layout },
      { platform: 'win32' },
    );
    assert.equal(saved.panes.length, 16);
    assert.deepEqual(saved.layout, layout);
    const loaded = await getProjectWorkspace(file, 'd:\\work\\vertical', { platform: 'win32' });
    assert.equal(loaded.panes.length, 16);
    assert.deepEqual(loaded.layout, layout);

    let deepLayout = { type: 'leaf', paneId: 'p1' };
    for (let index = 2; index <= 16; index += 1) {
      deepLayout = {
        type: 'split',
        dir: index % 2 === 0 ? 'col' : 'row',
        ratio: 0.5,
        a: deepLayout,
        b: { type: 'leaf', paneId: `p${index}` },
      };
    }
    const deep = await saveProjectWorkspace(
      file,
      'D:/Work/Deep',
      { panes, layout: deepLayout },
      { platform: 'win32' },
    );
    assert.deepEqual(deep.layout, deepLayout);

    const legacy = await saveProjectWorkspace(
      file,
      'D:/Work/Legacy',
      {
        panes: panes.slice(0, 2),
        layout: {
          type: 'split',
          dir: 'column',
          ratio: 0.5,
          a: { type: 'leaf', paneId: 'p1' },
          b: { type: 'leaf', paneId: 'p2' },
        },
      },
      { platform: 'win32' },
    );
    assert.equal(legacy.layout.dir, 'col');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('saveProjectWorkspace persists remote pane targets and drops invalid remote panes', async () => {
  const { dir, file } = tempFile();
  try {
    const saved = await saveProjectWorkspace(
      file,
      'D:/Work/Remote',
      {
        panes: [
          {
            id: 'p1',
            title: 'SSH',
            cwd: 'D:/Work/Remote',
            adapterId: 'shell',
            remote: {
              kind: 'ssh',
              host: 'example.com',
              user: 'deploy',
              port: 2222,
              identityFile: 'C:/keys/id',
              cwd: '/srv/app',
              forwards: [{ type: 'local', bind: '127.0.0.1', port: 8080, host: 'localhost', targetPort: 80 }],
            },
          },
          {
            id: 'p2',
            cwd: 'D:/Work/Remote',
            adapterId: 'shell',
            remote: { kind: 'docker', container: 'dev-box', shell: 'bash', user: 'root', workdir: '/workspace' },
          },
          {
            id: 'bad-host',
            cwd: 'D:/Work/Remote',
            adapterId: 'shell',
            remote: { kind: 'ssh', host: 'bad host' },
          },
          {
            id: 'bad-agent',
            cwd: 'D:/Work/Remote',
            adapterId: 'claude',
            remote: { kind: 'ssh', host: 'example.com' },
          },
        ],
        layout: null,
      },
      { platform: 'win32' },
    );
    assert.equal(saved.panes.length, 2);
    assert.deepEqual(saved.panes[0].remote, {
      kind: 'ssh',
      host: 'example.com',
      user: 'deploy',
      port: 2222,
      identityFile: 'C:/keys/id',
      cwd: '/srv/app',
      forwards: [{ type: 'local', bind: '127.0.0.1', port: 8080, host: 'localhost', targetPort: 80 }],
    });
    assert.deepEqual(saved.panes[1].remote, {
      kind: 'docker', container: 'dev-box', shell: 'bash', user: 'root', workdir: '/workspace',
    });
    const loaded = await getProjectWorkspace(file, 'D:/Work/Remote', { platform: 'win32' });
    assert.deepEqual(loaded.panes, saved.panes);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent saveProjectWorkspace calls serialize writes without losing updates or leaving temp files', async () => {
  const { dir, file } = tempFile();
  try {
    const projects = Array.from({ length: 10 }, (_, idx) => `D:/Work/Proj-${idx}`);
    await Promise.all(
      projects.map((projectPath, idx) =>
        saveProjectWorkspace(
          file,
          projectPath,
          {
            panes: [{ id: `p${idx + 1}`, title: `Pane ${idx + 1}`, cwd: projectPath, adapterId: 'shell' }],
            layout: { type: 'leaf', paneId: `p${idx + 1}` },
            focusedPaneId: `p${idx + 1}`,
          },
          { platform: 'win32' },
        ),
      ),
    );
    const all = await readProjectWorkspaces(file, { platform: 'win32' });
    assert.equal(Object.keys(all).length, projects.length);
    for (let idx = 0; idx < projects.length; idx++) {
      const loaded = await getProjectWorkspace(file, projects[idx], { platform: 'win32' });
      assert.equal(loaded?.panes?.[0]?.id, `p${idx + 1}`);
    }
    const leftoverTmp = fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual(leftoverTmp, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
