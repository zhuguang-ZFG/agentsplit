import fs from 'node:fs';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';

export const ENGINE_VERSION = 3;

const STATE_VALUES = new Set(['unknown', 'idle', 'working', 'blocked']);

function splitLines(text) {
  if (!text) return [];
  const normalized = String(text).replace(/\r\n?/g, '\n');
  if (normalized === '') return [];
  const lines = normalized.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function isHorizontalRule(line) {
  const trimmed = line.trim();
  let count = 0;
  while (count < trimmed.length && trimmed[count] === '─') count++;
  if (count === 0) return false;
  const suffix = trimmed.slice(count).trimStart();
  return suffix === '' || count >= 3;
}

function promptLine(line) {
  return line === '›' || line.startsWith('› ');
}

function blockMarkerLine(line) {
  return line.startsWith('•') || line.startsWith('■') || line.startsWith('✗') || line.startsWith('✓');
}

function currentPromptIndex(lines) {
  let i = -1;
  for (let k = lines.length - 1; k >= 0; k--) {
    if (promptLine(lines[k])) {
      i = k;
      break;
    }
  }
  if (i < 0) return null;
  for (let k = i + 1; k < lines.length; k++) {
    if (blockMarkerLine(lines[k])) return null;
  }
  return i;
}

function promptBoxTop(lines) {
  let seen = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (isHorizontalRule(lines[i])) {
      seen++;
      if (seen === 2) return i;
    }
  }
  return null;
}

function lastNonEmptyLine(text) {
  const lines = splitLines(text);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim()) return lines[i];
  }
  return '';
}

const regionCache = new Map();

function parseRegion(spec) {
  const key = String(spec || 'whole_recent').trim();
  if (regionCache.has(key)) return regionCache.get(key);
  const counted = (name) => {
    const prefix = `${name}(`;
    if (!key.startsWith(prefix) || !key.endsWith(')')) return null;
    const digits = key.slice(prefix.length, -1);
    if (!/^[1-9][0-9]*$/.test(digits)) return null;
    const n = Number(digits);
    return Number.isSafeInteger(n) && n <= 65535 ? n : null;
  };
  const fixed = new Set([
    'osc_title',
    'osc_progress',
    'whole_recent',
    'after_last_prompt_marker',
    'before_current_prompt_marker',
    'whole_recent_without_current_prompt_marker',
    'current_prompt_block_marker',
    'after_current_prompt_block_marker',
    'prompt_box_body',
    'above_prompt_box',
    'last_non_empty_above_prompt_box',
    'after_last_horizontal_rule',
  ]);
  let region;
  if (fixed.has(key)) {
    region = { kind: key };
  } else if (counted('bottom_lines') != null) {
    region = { kind: 'bottom_lines', n: counted('bottom_lines') };
  } else if (counted('bottom_non_empty_lines') != null) {
    region = { kind: 'bottom_non_empty_lines', n: counted('bottom_non_empty_lines') };
  } else if (counted('top_non_empty_lines') != null) {
    region = { kind: 'top_non_empty_lines', n: counted('top_non_empty_lines') };
  } else {
    throw new Error(`unknown region ${JSON.stringify(key)}`);
  }
  regionCache.set(key, region);
  return region;
}

/**
 * Return the text a rule's region selects from the visible screen, title and
 * progress payload. Semantics mirror herdr's manifest regions.
 */
export function regionText(regionSpec, input = {}) {
  const region = typeof regionSpec === 'string' ? parseRegion(regionSpec) : regionSpec;
  const screen = input.screen || '';
  const lines = splitLines(screen);
  const joinFrom = (index) => (index >= lines.length ? '' : lines.slice(index).join('\n'));

  switch (region.kind) {
    case 'osc_title':
      return input.title || '';
    case 'osc_progress':
      return input.progress || '';
    case 'whole_recent':
      return screen;
    case 'bottom_lines':
      return joinFrom(Math.max(0, lines.length - region.n));
    case 'bottom_non_empty_lines': {
      let lastStart = -1;
      let seen = 0;
      for (let i = lines.length - 1; i >= 0 && seen < region.n; i--) {
        if (lines[i].trim()) {
          lastStart = i;
          seen++;
        }
      }
      return lastStart < 0 ? '' : joinFrom(lastStart);
    }
    case 'top_non_empty_lines': {
      let end = -1;
      let seen = 0;
      for (let i = 0; i < lines.length && seen < region.n; i++) {
        if (lines[i].trim()) {
          end = i;
          seen++;
        }
      }
      return end < 0 ? '' : lines.slice(0, end + 1).join('\n');
    }
    case 'after_last_prompt_marker': {
      let i = -1;
      for (let k = lines.length - 1; k >= 0; k--) {
        if (promptLine(lines[k])) {
          i = k;
          break;
        }
      }
      return i < 0 ? screen : joinFrom(i + 1);
    }
    case 'before_current_prompt_marker': {
      const i = currentPromptIndex(lines);
      return i == null ? screen : lines.slice(0, i).join('\n');
    }
    case 'whole_recent_without_current_prompt_marker':
      return currentPromptIndex(lines) == null ? screen : '';
    case 'current_prompt_block_marker': {
      const prompt = currentPromptIndex(lines);
      if (prompt == null) return '';
      for (let i = prompt - 1; i >= 0; i--) {
        if (blockMarkerLine(lines[i])) return lines[i];
      }
      return '';
    }
    case 'after_current_prompt_block_marker': {
      const prompt = currentPromptIndex(lines);
      if (prompt == null) return '';
      for (let i = prompt - 1; i >= 0; i--) {
        if (blockMarkerLine(lines[i])) return joinFrom(i);
      }
      return '';
    }
    case 'prompt_box_body': {
      const top = promptBoxTop(lines);
      if (top == null) return '';
      let end = lines.length;
      for (let i = top + 1; i < lines.length; i++) {
        if (isHorizontalRule(lines[i])) {
          end = i;
          break;
        }
      }
      return lines.slice(top + 1, end).join('\n');
    }
    case 'above_prompt_box': {
      const top = promptBoxTop(lines);
      return top == null ? screen : lines.slice(0, top).join('\n');
    }
    case 'last_non_empty_above_prompt_box': {
      const top = promptBoxTop(lines);
      return lastNonEmptyLine(top == null ? screen : lines.slice(0, top).join('\n'));
    }
    case 'after_last_horizontal_rule': {
      let i = -1;
      for (let k = lines.length - 1; k >= 0; k--) {
        if (isHorizontalRule(lines[k])) {
          i = k;
          break;
        }
      }
      return i < 0 ? screen : joinFrom(i + 1);
    }
    default:
      return screen;
  }
}

/**
 * Translate a Rust-regex pattern from a herdr manifest into a JavaScript
 * RegExp. Handles inline (?i)/(?m)/(?s), \A, \z, \x{...} and Unicode
 * property escapes.
 */
function stripExtendedPattern(pattern) {
  let out = '';
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      out += ch + (pattern[i + 1] ?? '');
      i++;
      continue;
    }
    if (inClass) {
      out += ch;
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      out += ch;
      continue;
    }
    if (ch === '#') {
      while (i < pattern.length && pattern[i] !== '\n') i++;
      continue;
    }
    if (/\s/.test(ch)) continue;
    out += ch;
  }
  return out;
}

export function compileManifestRegex(source) {
  let pattern = String(source);
  let flags = 'u';
  const inlineFlags = new Set();
  pattern = pattern.replace(/\(\?([imsx]+)\)/g, (_, f) => {
    for (const ch of f) inlineFlags.add(ch);
    return '';
  });
  if (inlineFlags.has('x')) pattern = stripExtendedPattern(pattern);
  if (inlineFlags.has('i')) flags += 'i';
  if (inlineFlags.has('m')) flags += 'm';
  if (inlineFlags.has('s')) flags += 's';
  pattern = pattern
    .replaceAll('\\A', '(?<![\\s\\S])')
    .replaceAll('\\z', '(?![\\s\\S])')
    .replace(/\\x\{([0-9A-Fa-f]+)\}/g, (_, hex) => `\\u{${hex}}`);
  try {
    return new RegExp(pattern, flags);
  } catch (firstError) {
    // Some patterns use escapes that are only valid without the u flag.
    try {
      const withoutUnicode = pattern.replace(/\\u\{([0-9A-Fa-f]+)\}/g, (_, hex) => {
        const cp = Number.parseInt(hex, 16);
        return cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
      });
      const fallbackFlags = [...inlineFlags].filter((f) => 'ims'.includes(f)).join('');
      return new RegExp(withoutUnicode, fallbackFlags);
    } catch {
      throw new Error(`cannot compile regex ${JSON.stringify(source)}: ${firstError.message}`);
    }
  }
}

function compileGate(raw) {
  if (!raw || typeof raw !== 'object') {
    return { all: [], any: [], not: [], contains: [], regex: [], lineRegex: [] };
  }
  return {
    all: (raw.all || []).map(compileGate),
    any: (raw.any || []).map(compileGate),
    not: (raw.not || []).map(compileGate),
    contains: (raw.contains || []).map((s) => String(s).toLowerCase()),
    regex: (raw.regex || []).map(compileManifestRegex),
    lineRegex: (raw.line_regex || []).map(compileManifestRegex),
  };
}

function gateMatches(gate, text) {
  const lower = text.toLowerCase();
  for (const needle of gate.contains) {
    if (!lower.includes(needle)) return false;
  }
  for (const rx of gate.regex) {
    if (!rx.test(text)) return false;
  }
  if (gate.lineRegex.length) {
    const lines = text === '' ? [] : text.replace(/\r\n?/g, '\n').split('\n');
    for (const rx of gate.lineRegex) {
      let matched = false;
      for (const line of lines) {
        if (rx.test(line)) {
          matched = true;
          break;
        }
      }
      if (!matched) return false;
    }
  }
  for (const sub of gate.all) {
    if (!gateMatches(sub, text)) return false;
  }
  if (gate.any.length) {
    let matched = false;
    for (const sub of gate.any) {
      if (gateMatches(sub, text)) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  for (const sub of gate.not) {
    if (gateMatches(sub, text)) return false;
  }
  return true;
}

/**
 * Compile a parsed herdr TOML manifest object or source string.
 */
export function compileManifest(sourceOrObject, name = 'manifest') {
  const raw = typeof sourceOrObject === 'string' ? parseToml(sourceOrObject) : sourceOrObject;
  if (!raw || typeof raw !== 'object') throw new Error(`${name}: manifest is not an object`);
  const id = String(raw.id || '');
  if (!id) throw new Error(`${name}: manifest has no id`);
  const minEngine = Number(raw.min_engine_version || 1);
  if (minEngine > ENGINE_VERSION) {
    throw new Error(`${name}: needs detection engine ${minEngine}, this is ${ENGINE_VERSION}`);
  }
  const rules = (raw.rules || []).map((r) => {
    const ruleId = String(r.id || 'rule');
    const state = r.state == null ? 'unknown' : String(r.state).toLowerCase();
    if (!STATE_VALUES.has(state)) {
      throw new Error(`${name}: rule ${ruleId} has unknown state ${JSON.stringify(r.state)}`);
    }
    const region = parseRegion(r.region || 'whole_recent');
    const visible =
      state === 'idle' ? Boolean(r.visible_idle)
      : state === 'working' ? Boolean(r.visible_working)
      : state === 'blocked' ? Boolean(r.visible_blocker)
      : false;
    return {
      id: ruleId,
      state,
      priority: Number(r.priority || 0),
      region,
      regionSpec: String(r.region || 'whole_recent'),
      visible,
      skipUpdate: Boolean(r.skip_state_update),
      gate: compileGate(r),
    };
  });
  return {
    id,
    name,
    version: String(raw.version || ''),
    minEngineVersion: minEngine,
    updatedAt: String(raw.updated_at || ''),
    aliases: Array.isArray(raw.aliases) ? raw.aliases.map(String) : [],
    rules,
  };
}

export function parseManifestFile(filePath) {
  const source = fs.readFileSync(filePath, 'utf8');
  return compileManifest(source, path.basename(filePath));
}

/**
 * Evaluate a compiled manifest against the visible screen, title and OSC 9
 * progress payload. Highest-priority matching rule wins.
 */
export function detectState(manifest, input = {}) {
  let best = null;
  for (const rule of manifest.rules) {
    if (best && best.priority >= rule.priority) continue;
    const text = regionText(rule.region, input);
    if (gateMatches(rule.gate, text)) best = rule;
  }
  if (best) {
    return {
      state: best.state,
      visible: best.visible,
      skipUpdate: best.skipUpdate,
      rule: best.id,
    };
  }
  return { state: 'idle', visible: false, skipUpdate: false, rule: null };
}

/**
 * Load herdr manifests from the bundled directory, then user overrides, then
 * attach matching manifests to catalog adapters.
 */
export function createManifestStore({ bundledDir, overrideDir, adapters = [], logger = console } = {}) {
  const byFile = new Map();
  const errors = [];

  const loadDir = (dir, isOverride) => {
    if (!dir || !fs.existsSync(dir)) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      errors.push(`cannot read manifests dir ${dir}: ${err.message}`);
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.toml')) continue;
      if (entry.name.toLowerCase() === 'index.toml') continue;
      const filePath = path.join(dir, entry.name);
      try {
        const manifest = parseManifestFile(filePath);
        const key = entry.name.toLowerCase();
        if (isOverride && !byFile.has(key)) {
          // A user override with a new file name can still be referenced by
          // an adapter's explicit `manifest` field; loaded below.
        }
        byFile.set(key, { ...manifest, file: entry.name, sourcePath: filePath, custom: isOverride });
      } catch (err) {
        const msg = `manifest ${entry.name}${isOverride ? ' (override)' : ''}: ${err.message}`;
        if (isOverride) {
          errors.push(msg);
          logger.warn?.(`[agentsplit] ignoring invalid override: ${msg}`);
        } else {
          errors.push(msg);
        }
      }
    }
  };

  loadDir(bundledDir, false);
  loadDir(overrideDir, true);

  const getByFile = (file) => {
    if (!file) return null;
    const raw = String(file);
    const key = path.basename(raw).toLowerCase();
    // An explicit absolute path refers to that exact file, never to a bundled
    // or override manifest that merely shares its basename.
    if (path.isAbsolute(raw)) {
      if (!fs.existsSync(raw)) return null;
      try {
        return parseManifestFile(raw);
      } catch (err) {
        errors.push(`manifest ${raw}: ${err.message}`);
        return null;
      }
    }
    if (byFile.has(key)) return byFile.get(key);
    // Try inside the override directory for user-provided files not yet loaded.
    if (overrideDir) {
      const candidate = path.join(overrideDir, key);
      if (fs.existsSync(candidate)) {
        try {
          const manifest = parseManifestFile(candidate);
          const entry = { ...manifest, file: key, sourcePath: candidate, custom: true };
          byFile.set(key, entry);
          return entry;
        } catch (err) {
          errors.push(`manifest ${key}: ${err.message}`);
          return null;
        }
      }
    }
    return null;
  };

  for (const adapter of adapters) {
    let file = adapter.manifest;
    if (!file) {
      // Drop-in override manifest named after the adapter id.
      const candidate = `${adapter.id}.toml`.toLowerCase();
      if (byFile.has(candidate) && byFile.get(candidate).custom) file = candidate;
    }
    if (!file) {
      adapter.manifestDef = null;
      continue;
    }
    const manifest = getByFile(file);
    if (!manifest) {
      adapter.manifestDef = null;
      errors.push(`adapter ${adapter.id}: manifest ${file} not found`);
      continue;
    }
    adapter.manifest = manifest.file;
    adapter.manifestDef = manifest;
  }

  return {
    byFile,
    adapters,
    errors,
    resolve(adapterId) {
      const adapter = adapters.find((a) => a.id === adapterId);
      return adapter?.manifestDef || null;
    },
  };
}
