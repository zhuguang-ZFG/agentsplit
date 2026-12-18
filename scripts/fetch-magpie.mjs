#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const metaFile = path.join(ROOT, 'assets', 'magpie', 'version.json');
const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
const platformKey = `${process.platform}-${process.arch}`;
const relativeBinary = meta.binaries?.[platformKey];
if (!relativeBinary) {
  console.error(`Magpie binary is not bundled for ${platformKey} in assets/magpie/version.json`);
  process.exit(1);
}
const expected = meta.sha256?.[relativeBinary];
if (!expected) {
  console.error(`Missing sha256 for ${relativeBinary} in assets/magpie/version.json`);
  process.exit(1);
}
const target = path.join(ROOT, 'assets', 'magpie', relativeBinary);
const digest = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

if (fs.existsSync(target)) {
  const current = fs.readFileSync(target);
  if (digest(current) === expected) {
    console.log(`Magpie ${meta.version} already present at ${target}`);
    process.exit(0);
  }
}

const version = String(meta.version || '').replace(/^v/i, '');
const assetNames = {
  'win32-x64': 'magpie-cli-windows-amd64.exe',
  'win32-arm64': 'magpie-cli-windows-arm64.exe',
  'darwin-x64': 'magpie-cli-darwin-amd64',
  'darwin-arm64': 'magpie-cli-darwin-arm64',
  'linux-x64': 'magpie-cli-linux-amd64',
  'linux-arm64': 'magpie-cli-linux-arm64',
};
const assetName = assetNames[platformKey] || path.basename(relativeBinary);
const url = `https://github.com/yetone/magpie-releases/releases/download/v${version}/${assetName}`;
console.log(`Downloading ${url}`);
const response = await fetch(url, { redirect: 'follow' });
if (!response.ok) {
  console.error(`Download failed: HTTP ${response.status}`);
  process.exit(1);
}
const buffer = Buffer.from(await response.arrayBuffer());
const actual = digest(buffer);
if (actual !== expected) {
  console.error(`SHA256 mismatch: expected ${expected}, got ${actual}`);
  process.exit(1);
}
fs.mkdirSync(path.dirname(target), { recursive: true });
const tmp = `${target}.download`;
fs.writeFileSync(tmp, buffer);
if (process.platform !== 'win32') fs.chmodSync(tmp, 0o755);
fs.renameSync(tmp, target);
console.log(`Saved Magpie ${meta.version} to ${target}`);
