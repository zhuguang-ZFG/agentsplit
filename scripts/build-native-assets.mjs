import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const destination = path.join(root, 'dist/native-assets');
await fs.rm(path.join(destination, 'magpie'), { recursive: true, force: true });
await fs.mkdir(destination, { recursive: true });
await fs.cp(path.join(root, 'public'), path.join(destination, 'public'), { recursive: true });
for (const [name, directory, file] of [
  ['xterm', 'lib', 'xterm.js'], ['xterm', 'css', 'xterm.css'],
  ...['fit', 'webgl', 'search', 'web-links', 'unicode11', 'image'].map((name) => [`addon-${name}`, 'lib', `addon-${name}.js`]),
]) {
  const relative = path.join('node_modules/@xterm', name, directory, file);
  const target = path.join(destination, relative);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.copyFile(path.join(root, relative), target);
}
console.log('Native web assets prepared in dist/native-assets (no Node runtime required).');
