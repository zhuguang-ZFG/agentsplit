#!/usr/bin/env node
// Verify WCAG 2.1 AA contrast (>= 4.5:1) for ink and status tokens in both themes.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIGHT = fs.readFileSync(path.join(ROOT, 'public/tokens.css'), 'utf8');
const DARK = fs.readFileSync(path.join(ROOT, 'public/theme-dark.css'), 'utf8');

function parseTokens(css) {
  const out = {};
  for (const match of css.matchAll(/^\s*(--[a-z0-9-]+):\s*([^;]+);/gm)) {
    out[match[1]] = match[2].trim();
  }
  return out;
}

function luminance(hex) {
  const value = hex.replace('#', '');
  if (!/^[0-9a-f]{6}$/i.test(value)) throw new Error(`not a 6-digit hex colour: ${hex}`);
  const channels = [0, 2, 4]
    .map((i) => parseInt(value.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrast(a, b) {
  const l1 = luminance(a);
  const l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

const FOREGROUNDS = ['--text', '--text-dim', '--text-faint', '--accent', '--working', '--blocked', '--idle', '--unknown', '--exited', '--danger', '--warning', '--success', '--info'];
const BACKGROUNDS = ['--bg', '--surface'];
const failures = [];

for (const [label, css] of [['light', LIGHT], ['dark', DARK]]) {
  const tokens = parseTokens(css);
  for (const fg of FOREGROUNDS) {
    for (const bg of BACKGROUNDS) {
      const ratio = contrast(tokens[fg], tokens[bg]);
      if (ratio < 4.5) failures.push(`${label}: ${fg} (${tokens[fg]}) on ${bg} (${tokens[bg]}) = ${ratio.toFixed(2)}:1 < 4.5:1`);
    }
  }
}

if (failures.length) {
  console.error('Token contrast check failed:\n' + failures.join('\n'));
  process.exit(1);
}
console.log('Token contrast check passed (light + dark, all ink/status >= 4.5:1).');
