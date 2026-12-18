#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// node-pty 1.1.0 ships prebuilt macOS spawn-helper binaries as mode 0644 in
// its npm tarball. Unix posix_spawnp requires the helper to be executable.
if (process.platform === 'win32') process.exit(0);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ptyRoot = path.join(root, 'node_modules', 'node-pty');
const candidates = [];
const prebuilds = path.join(ptyRoot, 'prebuilds');
try {
  for (const entry of fs.readdirSync(prebuilds, { withFileTypes: true })) {
    if (entry.isDirectory()) candidates.push(path.join(prebuilds, entry.name, 'spawn-helper'));
  }
} catch {
  // prebuilds directory may not exist when node-pty was built from source
}
candidates.push(path.join(ptyRoot, 'build', 'Release', 'spawn-helper'));

for (const helper of candidates) {
  try {
    if (!fs.existsSync(helper)) continue;
    const mode = fs.statSync(helper).mode & 0o777;
    if ((mode & 0o111) !== 0o111) fs.chmodSync(helper, mode | 0o755);
  } catch {
    // Best-effort; packaging will surface a real load failure if needed.
  }
}
