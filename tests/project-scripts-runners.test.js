import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readProjectScripts, resolveProjectScript } from '../src/project-scripts.js';

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-script-runners-'));
}

test('readProjectScripts merges package.json with Makefile targets and scopes duplicate IDs', async () => {
  const root = makeDir();
  try {
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'polyglot',
        packageManager: 'pnpm@9.0.0',
        scripts: { dev: 'vite', test: 'vitest' },
      }),
    );
    fs.writeFileSync(
      path.join(root, 'Makefile'),
      [
        '.PHONY: build test',
        'CC := gcc',
        '%.o: %.c',
        '\t$(CC) -c $<',
        'build: deps',
        '\tgo build ./...',
        'test::',
        '\tmake integration',
        'build: duplicate',
        'release: build',
      ].join('\n'),
    );
    const info = await readProjectScripts(root);
    assert.equal(info.isNodeProject, true);
    assert.equal(info.packageManager, 'pnpm');
    assert.deepEqual(
      info.scripts.map((script) => [script.id, script.name, script.runCommand, script.source]),
      [
        ['dev', 'dev', 'pnpm run dev', 'package.json'],
        ['test', 'test', 'pnpm run test', 'package.json'],
        ['make:build', 'build', 'make build', 'Makefile'],
        ['make:test', 'test', 'make test', 'Makefile'],
        ['make:release', 'release', 'make release', 'Makefile'],
      ],
    );
    assert.deepEqual(
      info.sources.map((source) => [source.file, source.runner, source.count]),
      [
        ['package.json', 'pnpm', 2],
        ['Makefile', 'make', 3],
      ],
    );

    const makeTest = await resolveProjectScript(root, 'make:test');
    assert.equal(makeTest.command, 'make test');
    assert.equal(makeTest.script.name, 'test');
    const legacyName = await resolveProjectScript(root, 'dev');
    assert.equal(legacyName.command, 'pnpm run dev');
    const plainMakeName = await resolveProjectScript(root, 'release');
    assert.equal(plainMakeName.command, 'make release');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readProjectScripts parses justfile recipes and Deno JSONC tasks', async () => {
  const root = makeDir();
  try {
    fs.writeFileSync(
      path.join(root, 'justfile'),
      [
        'set shell := ["bash", "-cu"]',
        'alias b := build',
        'greeting := "hello"',
        'build target="release": deps',
        '  echo build',
        'test filter="":',
        '  just --list',
        '[private]',
        'hidden:',
        '  echo hidden',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(root, 'deno.jsonc'),
      `{
        // tasks with comments and trailing commas
        "tasks": {
          "dev": "deno run --watch main.ts",
          "check": ["deno fmt --check", "deno lint",],
          "obj": { "command": "deno test", "description": "tests" },
          "bad name": "echo nope",
        },
      }`,
    );
    const info = await readProjectScripts(root);
    assert.equal(info.isNodeProject, false);
    assert.deepEqual(
      info.scripts.map((script) => [script.id, script.runCommand, script.source]),
      [
        ['deno:dev', 'deno task dev', 'deno.jsonc'],
        ['deno:check', 'deno task check', 'deno.jsonc'],
        ['deno:obj', 'deno task obj', 'deno.jsonc'],
        ['just:build', 'just build', 'justfile'],
        ['just:test', 'just test', 'justfile'],
        ['just:hidden', 'just hidden', 'justfile'],
      ],
    );
    assert.equal(info.skipped, 1);
    assert.equal(info.scripts.find((script) => script.id === 'deno:check').command, 'deno fmt --check && deno lint');
    assert.equal(info.scripts.find((script) => script.id === 'deno:obj').command, 'deno test');
    const resolved = await resolveProjectScript(root, 'just:build');
    assert.equal(resolved.command, 'just build');
    assert.equal(resolved.script.runner, 'just');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveProjectScript reports missing configs and ignores malformed extra task files', async () => {
  const root = makeDir();
  try {
    await assert.rejects(
      resolveProjectScript(root, 'build'),
      (err) => err.status === 400 && err.code === 'NO_PACKAGE_JSON',
    );
    fs.writeFileSync(path.join(root, 'deno.json'), '{ invalid json');
    fs.writeFileSync(path.join(root, 'Makefile'), 'build:\n\techo ok\n');
    const info = await readProjectScripts(root);
    assert.equal(info.scripts.length, 1);
    assert.equal(info.scripts[0].id, 'make:build');
    assert.match(info.sources.find((source) => source.file === 'deno.json').label, /解析失败/);
    const resolved = await resolveProjectScript(root, 'make:build');
    assert.equal(resolved.command, 'make build');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
