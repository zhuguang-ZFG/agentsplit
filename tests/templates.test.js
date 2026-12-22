import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeTemplateLayout,
  listTemplates,
  saveTemplate,
  deleteTemplate,
} from '../src/templates.js';

test('normalizeTemplateLayout validates nodes, clamps ratios and enforces pane and adapter limits', () => {
  const layout = normalizeTemplateLayout(
    {
      type: 'split',
      dir: 'row',
      ratio: 0.99,
      a: { type: 'leaf', adapterId: 'claude', cwd: ' /proj ', title: ' A ' },
      b: { type: 'leaf', adapterId: 'shell' },
    },
    { allowedAdapters: new Set(['claude', 'shell']) },
  );
  assert.equal(layout.ratio, 0.88);
  assert.deepEqual(layout.a, { type: 'leaf', adapterId: 'claude', cwd: '/proj', title: 'A' });
  assert.deepEqual(layout.b, { type: 'leaf', adapterId: 'shell', cwd: '', title: '' });

  const withShellProfile = normalizeTemplateLayout(
    { type: 'leaf', adapterId: 'shell', shellProfileId: 'git-bash' },
    { allowedShellProfiles: new Set(['default', 'git-bash']) },
  );
  assert.deepEqual(withShellProfile, {
    type: 'leaf',
    adapterId: 'shell',
    cwd: '',
    title: '',
    shellProfileId: 'git-bash',
  });
  const withCommand = normalizeTemplateLayout(
    {
      type: 'leaf',
      adapterId: 'shell',
      shellProfileId: 'git-bash',
      initialCommand: '  npm run dev\x07  ',
    },
    { allowedShellProfiles: new Set(['default', 'git-bash']) },
  );
  assert.deepEqual(withCommand, {
    type: 'leaf',
    adapterId: 'shell',
    cwd: '',
    title: '',
    shellProfileId: 'git-bash',
    initialCommand: 'npm run dev',
  });
  const agentCommand = normalizeTemplateLayout(
    { type: 'leaf', adapterId: 'claude', initialCommand: 'ignored' },
    { allowedAdapters: new Set(['claude', 'shell']) },
  );
  assert.equal(agentCommand.initialCommand, undefined);
  const longCommand = normalizeTemplateLayout({
    type: 'leaf',
    adapterId: 'shell',
    initialCommand: 'x'.repeat(3000),
  });
  assert.equal(longCommand.initialCommand.length, 2000);
  assert.throws(
    () =>
      normalizeTemplateLayout(
        { type: 'leaf', adapterId: 'shell', shellProfileId: 'wsl' },
        { allowedShellProfiles: new Set(['default']) },
      ),
    (err) => err.status === 400 && /未知的 Shell 类型/.test(err.message),
  );
  assert.throws(
    () => normalizeTemplateLayout({ type: 'leaf', adapterId: 'shell', shellProfileId: 'bad id!' }),
    (err) => err.status === 400 && err.code === 'INVALID_TEMPLATE',
  );

  const clamped = normalizeTemplateLayout({ type: 'split', dir: 'col', ratio: 0.01, a: { type: 'leaf' }, b: { type: 'leaf' } });
  assert.equal(clamped.ratio, 0.12);
  assert.equal(clamped.a.adapterId, 'shell');

  assert.throws(
    () => normalizeTemplateLayout({ type: 'leaf', adapterId: 'unknown' }, { allowedAdapters: new Set(['shell']) }),
    (err) => err.status === 400 && /未知智能体/.test(err.message),
  );
  assert.throws(
    () => normalizeTemplateLayout({ type: 'leaf', adapterId: 'bad id!' }),
    (err) => err.status === 400 && err.code === 'INVALID_TEMPLATE',
  );
  assert.throws(
    () =>
      normalizeTemplateLayout({
        type: 'split',
        dir: 'diag',
        ratio: 0.5,
        a: { type: 'leaf' },
        b: { type: 'leaf' },
      }),
    (err) => err.status === 400,
  );
  assert.throws(() => normalizeTemplateLayout(null), (err) => err.status === 400);

  let seven = { type: 'leaf', adapterId: 'shell' };
  for (let i = 0; i < 6; i++) {
    seven = { type: 'split', dir: 'row', ratio: 0.5, a: seven, b: { type: 'leaf', adapterId: 'shell' } };
  }
  assert.throws(
    () => normalizeTemplateLayout(seven),
    (err) => err.status === 400 && /最多包含 6 个窗格/.test(err.message),
  );

  let deep = { type: 'leaf', adapterId: 'shell' };
  for (let i = 0; i < 15; i++) {
    deep = { type: 'split', dir: 'row', ratio: 0.5, a: deep, b: { type: 'leaf', adapterId: 'shell' } };
  }
  const normalizedDeep = normalizeTemplateLayout(deep, { maxPanes: 16 });
  const countLeaves = (node) => (node.type === 'leaf' ? 1 : countLeaves(node.a) + countLeaves(node.b));
  assert.equal(countLeaves(normalizedDeep), 16);
});

test('saveTemplate, listTemplates, update by name and deleteTemplate persist to disk', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-templates-'));
  const file = path.join(root, 'home', 'templates.json');
  try {
    assert.deepEqual(await listTemplates(file), []);

    const first = await saveTemplate(
      file,
      { name: ' Claude + Codex ', layout: { type: 'leaf', adapterId: 'claude', cwd: '/p', title: 'A' } },
      { allowedAdapters: new Set(['claude', 'shell']), now: 1000, idFactory: () => 'id-1' },
    );
    assert.equal(first.id, 'id-1');
    assert.equal(first.name, 'Claude + Codex');
    assert.equal(first.createdAt, 1000);
    assert.equal(first.updatedAt, 1000);

    const second = await saveTemplate(
      file,
      {
        name: 'Shell',
        layout: { type: 'leaf', adapterId: 'shell', cwd: '/p', initialCommand: 'npm run dev' },
      },
      { now: 2000, idFactory: () => 'id-2' },
    );
    assert.equal(second.id, 'id-2');
    assert.equal(second.layout.initialCommand, 'npm run dev');
    assert.deepEqual(
      (await listTemplates(file)).map((item) => item.id),
      ['id-2', 'id-1'],
    );

    const updated = await saveTemplate(
      file,
      {
        name: 'Claude + Codex',
        layout: {
          type: 'split',
          dir: 'col',
          ratio: 0.5,
          a: { type: 'leaf', adapterId: 'claude' },
          b: { type: 'leaf', adapterId: 'shell' },
        },
      },
      { allowedAdapters: new Set(['claude', 'shell']), now: 3000, idFactory: () => 'id-3' },
    );
    assert.equal(updated.id, 'id-1');
    assert.equal(updated.createdAt, 1000);
    assert.equal(updated.updatedAt, 3000);

    const listed = await listTemplates(file);
    assert.equal(listed.length, 2);
    assert.equal(listed[0].id, 'id-1');
    assert.equal(listed[0].layout.a.adapterId, 'claude');
    assert.equal(listed.find((item) => item.id === 'id-2').layout.initialCommand, 'npm run dev');

    assert.equal(await deleteTemplate(file, 'nope'), false);
    assert.equal(await deleteTemplate(file, 'id-1'), true);
    assert.deepEqual(
      (await listTemplates(file)).map((item) => item.id),
      ['id-2'],
    );

    await assert.rejects(
      saveTemplate(file, { name: '   ', layout: { type: 'leaf', adapterId: 'shell' } }),
      (err) => err.status === 400 && /不能为空/.test(err.message),
    );
    await assert.rejects(
      saveTemplate(file, { name: 'x'.repeat(61), layout: { type: 'leaf', adapterId: 'shell' } }),
      (err) => err.status === 400,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
