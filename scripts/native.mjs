import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const executable = process.platform === 'win32' ? 'cargo.exe' : 'cargo';
const candidates = [process.env.CARGO, ...[os.homedir(), process.env.USERPROFILE].filter(Boolean).map((home) => path.join(home, '.cargo/bin', executable))];
const cargo = candidates.find((file) => file && fs.existsSync(file)) || 'cargo';
const env = { ...process.env, CARGO_TARGET_DIR: path.join(root, 'target') };
const pathKeys = Object.keys(env).filter((key) => key.toUpperCase() === 'PATH');
const inheritedPath = pathKeys.map((key) => env[key]).filter(Boolean).join(path.delimiter);
for (const key of pathKeys) delete env[key];
env.PATH = [path.dirname(process.execPath), ...(path.isAbsolute(cargo) ? [path.dirname(cargo)] : []), inheritedPath].join(path.delimiter);
const localCache = path.join(root, 'tmp/rust-cargo');
if (!env.CARGO_HOME && fs.existsSync(localCache)) env.CARGO_HOME = localCache;
function run(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}
const command = process.argv[2] || 'check';
const additional = process.argv.slice(3);
const targetIndex = additional.indexOf('--target');
const triple = additional.find((argument) => argument.startsWith('--target='))?.slice('--target='.length)
  || (targetIndex >= 0 ? additional[targetIndex + 1] : '') || env.CARGO_BUILD_TARGET || '';
const output = path.join(root, 'target', triple, 'release');
function prepareAssets(bundleGateway) {
  run(process.execPath, ['scripts/build-native-assets.mjs']);
  if (!bundleGateway) return;
  const platform = !triple ? process.platform : triple.includes('windows') ? 'win32'
    : triple.includes('apple-darwin') ? 'darwin' : triple.includes('linux') ? 'linux' : '';
  const arch = !triple ? process.arch : { aarch64: 'arm64', x86_64: 'x64' }[triple.split('-')[0]];
  if (!platform || !arch) throw new Error('Unsupported Magpie target: ' + triple);
  run(process.execPath, ['scripts/fetch-magpie.mjs', '--platform', platform, '--arch', arch]);
  const source = path.join(root, 'assets/magpie');
  const dest = path.join(root, 'dist/native-assets/magpie');
  const metadata = JSON.parse(fs.readFileSync(path.join(source, 'version.json'), 'utf8'));
  const binary = metadata.binaries[platform + '-' + arch];
  fs.mkdirSync(path.dirname(path.join(dest, binary)), { recursive: true });
  for (const name of ['version.json', 'LICENSE', binary]) {
    fs.copyFileSync(path.join(source, name), path.join(dest, name));
  }
}
function copyReleaseAssets() {
  const dest = path.join(output, 'native-assets');
  fs.rmSync(path.join(dest, 'magpie'), { recursive: true, force: true });
  fs.cpSync(path.join(root, 'dist/native-assets'), dest, { recursive: true });
}
function buildSidecars(binaryDir) {
  if (triple === 'universal-apple-darwin') throw new Error('Universal macOS sidecars require a separate per-architecture packaging build.');
  run(cargo, ['build', '-p', 'agentsplit-server', '--bins', '--release', '--locked', ...(triple ? ['--target', triple] : [])]);
  fs.mkdirSync(binaryDir, { recursive: true });
  for (const name of ['agentsplit-native', 'agentsplit-mcp-native']) {
    const file = name + ((triple ? triple.includes('windows') : process.platform === 'win32') ? '.exe' : '');
    fs.copyFileSync(path.join(output, file), path.join(binaryDir, file));
  }
}
switch (command) {
  case 'check':
    run(process.execPath, ['scripts/export-native-data.mjs', '--check']);
    run(cargo, ['fmt', '--all', '--', '--check']);
    run(cargo, ['clippy', '--workspace', '--all-targets', '--locked', '--', '-D', 'warnings']);
    run(cargo, ['test', '--workspace', '--locked']);
    break;
  case 'test': run(cargo, ['test', '--workspace', '--locked', ...additional]); break;
  case 'build':
    prepareAssets(true);
    run(cargo, ['build', '-p', 'agentsplit-server', '--release', '--locked', ...additional]);
    copyReleaseAssets();
    break;
  case 'serve': run(cargo, ['run', '-p', 'agentsplit-server', '--bin', 'agentsplit-native', '--locked', '--', ...additional]); break;
  case 'mcp': run(cargo, ['run', '-p', 'agentsplit-server', '--bin', 'agentsplit-mcp-native', '--locked', '--', ...additional]); break;
  case 'dist': {
    const cli = path.join(root, 'node_modules/@tauri-apps/cli/tauri.js');
    if (!fs.existsSync(cli)) throw new Error('Tauri CLI is missing. Run npm ci first.');
    prepareAssets(true);
    buildSidecars(path.join(root, 'dist/native-bin'));
    const config = JSON.stringify({ build: { beforeBuildCommand: '' }, bundle: { resources: { '../../dist/native-bin/': 'bin/' } } });
    run(process.execPath, [cli, 'build', '--runner', cargo, '--features', 'desktop', '--ci', '--config', config, ...additional, '--', '--locked'], path.join(root, 'crates/desktop'));
    break;
  }
  case 'desktop':
  case 'desktop-check':
  case 'desktop-build':
    prepareAssets(command === 'desktop-build');
    run(cargo, [command === 'desktop' ? 'run' : command === 'desktop-build' ? 'build' : 'clippy', '-p', 'agentsplit-desktop', '--features', 'desktop', '--locked', ...(command === 'desktop-build' ? ['--release'] : []), ...additional, ...(command === 'desktop-check' ? ['--all-targets', '--', '-D', 'warnings'] : [])]);
    if (command === 'desktop-build') {
      buildSidecars(path.join(output, 'bin'));
      copyReleaseAssets();
      console.log('Native desktop executable and resources prepared in ' + output);
    }
    break;
  default: throw new Error('Unknown native command: ' + command);
}
