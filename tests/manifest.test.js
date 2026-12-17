import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCatalog } from '../src/catalog.js';
import {
  createManifestStore,
  detectState,
  compileManifest,
  compileManifestRegex,
  regionText,
  ENGINE_VERSION,
} from '../src/manifest.js';
import { BUNDLED_MANIFEST_DIR } from '../src/config.js';

const catalog = buildCatalog();
const store = createManifestStore({
  bundledDir: BUNDLED_MANIFEST_DIR,
  adapters: catalog.adapters,
});

test('all vendored herdr manifests compile with no errors', () => {
  assert.deepEqual(store.errors, []);
  assert.equal(store.byFile.size, 23);
  const withManifest = catalog.adapters.filter((a) => a.manifestDef);
  assert.equal(withManifest.length, 23);
  const totalRules = withManifest.reduce((sum, adapter) => sum + adapter.manifestDef.rules.length, 0);
  assert.equal(totalRules, 152);
  assert.ok(ENGINE_VERSION >= 3);
});

test('Embit uses the Kimi TUI rules with its own manifest id', () => {
  const embit = catalog.byId.get('embit');
  assert.equal(embit.manifestDef.id, 'embit');
  const working = detectState(embit.manifestDef, { title: '', screen: 'Embit thinking [2 agents running]', progress: '' });
  assert.equal(working.state, 'working');
  assert.equal(working.rule, 'background_agent_status_working');
  const blocked = detectState(embit.manifestDef, {
    title: '',
    screen: ['Do you want to run this command?', '❯ 1. Approve once', '  2. Reject', 'Press ↵ confirm to choose'].join('\n'),
    progress: '',
  });
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.rule, 'current_approval_panel');
  const trust = detectState(embit.manifestDef, {
    title: '',
    screen: ['Trust this project?', '↑↓ navigate · Enter select · Esc exit', '❯ Trust and continue', '  Exit'].join('\n'),
    progress: '',
  });
  assert.equal(trust.state, 'blocked');
  assert.equal(trust.rule, 'project_trust_prompt');
  assert.equal(trust.visible, true);
  const login = detectState(embit.manifestDef, {
    title: '',
    screen: ['Welcome to Embit!', 'Run /login or /provider to get started.', 'Model: not set, run /login or /provider'].join('\n'),
    progress: '',
  });
  assert.equal(login.state, 'blocked');
  assert.equal(login.rule, 'model_login_required');
  assert.equal(login.visible, true);
});

test('every adapter with a manifest has an identity and launcher', () => {
  for (const adapter of catalog.adapters) {
    if (!adapter.manifest) continue;
    assert.ok(adapter.manifestDef, `${adapter.id} should have a compiled manifest`);
    assert.ok(adapter.command, `${adapter.id} should have a command`);
    assert.ok(adapter.manifestDef.rules.length > 0, `${adapter.id} should have rules`);
  }
});

test('Claude Code: spinner title is working, permission prompt is blocked, prompt box is idle', () => {
  const claude = catalog.byId.get('claude');
  const manifest = claude.manifestDef;

  const working = detectState(manifest, { title: '⠋ Claude Code', screen: '', progress: '' });
  assert.equal(working.state, 'working');
  assert.equal(working.rule, 'osc_title_working');
  assert.equal(working.visible, true);

  const blockedScreen = ['Do you want to proceed?', '❯ 1. Yes', '  2. No', 'esc to cancel'].join('\n');
  const blocked = detectState(manifest, { title: '✳ Claude Code', screen: blockedScreen, progress: '' });
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.rule, 'generic_permission_prompt');
  assert.equal(blocked.visible, true);

  const box = ['────────────────────────────────────────', '❯ ', '────────────────────────────────────────'].join('\n');
  const idle = detectState(manifest, { title: '✳ Claude Code', screen: box, progress: '' });
  assert.equal(idle.state, 'idle');
  assert.equal(idle.rule, 'live_prompt_box');
  assert.equal(idle.visible, true);
});

test('Claude Code: fallback idle is not marked visible', () => {
  const manifest = catalog.byId.get('claude').manifestDef;
  const fallback = detectState(manifest, { title: 'Claude Code', screen: 'bash-5.1$ echo hi\nhi', progress: '' });
  assert.equal(fallback.state, 'idle');
  assert.equal(fallback.rule, null);
  assert.equal(fallback.visible, false);
});

test('Codex: title rules and OSC progress rules work', () => {
  const manifest = catalog.byId.get('codex').manifestDef;
  const blocked = detectState(manifest, { title: 'Action Required', screen: '', progress: '' });
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.rule, 'osc_title_blocked');

  const working = detectState(manifest, { title: '⠋ Codex', screen: '', progress: '' });
  assert.equal(working.state, 'working');
  assert.equal(working.rule, 'osc_title_working');

  const idle = detectState(manifest, { title: 'Codex', screen: '', progress: '4;0;0' });
  assert.equal(idle.state, 'idle');
  assert.equal(idle.visible, true);
});

test('Gemini and OpenCode blockers from vendored manifests', () => {
  const gemini = catalog.byId.get('gemini').manifestDef;
  const g = detectState(gemini, {
    title: '',
    screen: '│ Apply this change\n│ Allow execution\n',
    progress: '',
  });
  assert.equal(g.state, 'blocked');
  assert.equal(g.rule, 'apply_or_allow_change');

  const opencode = catalog.byId.get('opencode').manifestDef;
  const o = detectState(opencode, {
    title: '',
    screen: '△ Permission required\nenter confirm  esc dismiss',
    progress: '',
  });
  assert.equal(o.state, 'blocked');
  assert.equal(o.rule, 'permission_required');

  const working = detectState(opencode, { title: '', screen: 'esc to interrupt', progress: '' });
  assert.equal(working.state, 'working');
  assert.equal(working.rule, 'interrupt_hint_working');
});

test('regex translation handles inline flags, \\A, \\z and \\x{...}', () => {
  assert.ok(compileManifestRegex('(?i)^hello\\s*\\z').test('HeLLo   '));
  assert.ok(!compileManifestRegex('(?i)^hello\\s*\\z').test('hello world'));
  assert.ok(compileManifestRegex('\\A> You are in C:\\\\work').test('> You are in C:\\work\nmore'));
  assert.ok(compileManifestRegex('(?m)^foo$').test('x\nfoo\ny'));
  assert.ok(compileManifestRegex('^[\\x{2800}-\\x{28FF}] ').test('⠋ rest'));
});

test('regions follow herdr semantics', () => {
  assert.equal(regionText('osc_title', { title: 'T' }), 'T');
  assert.equal(regionText('osc_progress', { progress: '4;1;50' }), '4;1;50');
  const screen = 'one\n\ntwo\nthree\n\n';
  assert.equal(regionText('bottom_non_empty_lines(2)', { screen }), 'two\nthree\n');
  assert.equal(regionText('top_non_empty_lines(2)', { screen }), 'one\n\ntwo');
  assert.equal(regionText('bottom_lines(2)', { screen }), 'three\n');
});

test('custom manifest overrides and drop-in manifests attach to adapters', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-manifest-'));
  try {
    const overrideDir = path.join(temp, 'manifests');
    fs.mkdirSync(overrideDir, { recursive: true });
    fs.writeFileSync(
      path.join(overrideDir, 'aider.toml'),
      `id = "aider"
version = "test.1"
[[rules]]
id = "custom_busy"
state = "working"
priority = 10
region = "whole_recent"
contains = ["Aider is working"]
visible_working = true
`,
    );
    const customCatalog = buildCatalog({
      customAgents: [
        {
          id: 'mybot',
          name: 'My Bot',
          command: 'mybot',
          packageHints: ['@example/mybot'],
          launch: 'mybot --tui',
        },
      ],
    });
    const customStore = createManifestStore({
      bundledDir: BUNDLED_MANIFEST_DIR,
      overrideDir,
      adapters: customCatalog.adapters,
    });
    assert.deepEqual(customStore.errors, []);
    const aider = customCatalog.byId.get('aider');
    assert.ok(aider.manifestDef, 'override should attach by adapter id');
    assert.equal(aider.manifestDef.rules[0].id, 'custom_busy');
    assert.equal(detectState(aider.manifestDef, { screen: 'Aider is working', title: '', progress: '' }).state, 'working');

    // Invalid override must not break bundled manifests.
    fs.writeFileSync(path.join(overrideDir, 'claude.toml'), 'id = "claude"\nrules = [');
    const secondStore = createManifestStore({
      bundledDir: BUNDLED_MANIFEST_DIR,
      overrideDir,
      adapters: customCatalog.adapters,
    });
    assert.ok(secondStore.errors.length >= 1);
    assert.ok(customCatalog.byId.get('claude').manifestDef, 'bundled claude manifest should still load');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('compileManifest rejects unsupported engine versions', () => {
  assert.throws(
    () => compileManifest('id = "x"\nmin_engine_version = 99\nrules = []\n'),
    /needs detection engine 99/,
  );
});
