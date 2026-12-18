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
