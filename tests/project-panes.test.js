import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadRuntime } from '../src/config.js';
import { PaneManager } from '../src/pane-manager.js';

function stubManager(configDir) {
  // Tests must not inherit the host AgentSplit daemon's environment: a pane
  // cap such as AGENTSPLIT_MAX_PANES=12 would change the limits under test,
  // and AGENTSPLIT_HOME would pull in the developer's real agent config.
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (
      upper === 'AGENTSPLIT' ||
      upper.startsWith('AGENTSPLIT_') ||
      upper === 'ELECTRON_RUN_AS_NODE' ||
      upper === 'OMPCODE'
    ) {
      delete env[key];
    }
  }
  const runtime = loadRuntime({ env, configDir });
  const manager = new PaneManager({
    runtime,
    env,
    processScan: false,
    herdrBridge: false,
    logger: { warn() {} },
  });
  manager._startPaneProcess = (pane) => {
    pane.running = true;
    pane.rootPid = 4242;
    pane.term = { dispose() {} };
  };
  manager._scheduleEval = () => {};
  manager._schedulePersist = () => {};
  return manager;
}

test('paneManager enforces maxPanes per project while allowing background projects', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-project-panes-'));
  const manager = stubManager(path.join(root, 'config'));
  try {
    const projectA = path.join(root, 'project-a');
    const projectB = path.join(root, 'project-b');
    fs.mkdirSync(projectA);
    fs.mkdirSync(projectB);
    const idsA = [];
    for (let i = 0; i < 6; i++) {
      const pane = manager.spawn({ adapterId: 'shell', cwd: projectA, projectPath: projectA });
      idsA.push(pane.id);
      assert.equal(pane.projectPath, path.resolve(projectA));
    }
    assert.equal(new Set(idsA).size, 6);
    assert.throws(
      () => manager.spawn({ adapterId: 'shell', cwd: projectA, projectPath: projectA }),
      (err) => err.status === 409 && err.code === 'MAX_PANES',
    );
    const paneB = manager.spawn({ adapterId: 'shell', cwd: projectB, projectPath: projectB });
    assert.equal(paneB.projectPath, path.resolve(projectB));
    assert.equal(manager.count(), 7);
    assert.equal(manager.getMeta(paneB.id).projectPath, path.resolve(projectB));

    // Persisted panes keep their project ownership for restart restoration.
    const entries = manager._persistedPaneEntries();
    assert.equal(entries.length, 7);
    assert.ok(entries.some((entry) => entry.projectPath === path.resolve(projectB)));
    assert.ok(entries.filter((entry) => entry.projectPath === path.resolve(projectA)).length === 6);
  } finally {
    manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('paneManager keeps legacy no-project limit and global hard cap', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-project-legacy-'));
  const manager = stubManager(path.join(root, 'config'));
  try {
    for (let i = 0; i < 6; i++) {
      manager.spawn({ adapterId: 'shell', cwd: root });
    }
    assert.throws(
      () => manager.spawn({ adapterId: 'shell', cwd: root }),
      (err) => err.status === 409 && err.code === 'MAX_PANES',
    );
  } finally {
    manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
