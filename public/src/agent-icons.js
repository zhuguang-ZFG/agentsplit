// Vector agent marks for the UI. The catalog keeps text glyphs for title
// detection and unknown/custom agents; known adapters render crisp SVG icons
// so sidebar rows, pane headers, launcher cards and settings lists share one
// recognisable visual language.

const ALIASES = {
  'claude-code': 'claude',
  'open-code': 'opencode',
  'cursor-agent': 'cursor',
  'github-copilot': 'copilot',
  'qwen-code': 'qwen',
  'kimi-code': 'kimi',
  'oh-my-pi': 'omp',
  'devin-cli': 'devin',
  'grok-cli': 'grok',
  'kiro-cli': 'kiro',
  'letta-code': 'letta',
  'antigravity-cli': 'antigravity',
  'truss-cli': 'truss',
  'continue-cli': 'continue',
  qoder: 'qodercli',
};

const ICON_PATHS = {
  // Terminal prompt
  shell:
    '<path d="M5 7.5l5 4.5-5 4.5"/><path d="M13 17h6"/>',
  // Auto-detect sparkle
  auto:
    '<path d="M12 3.5l1.9 5 5 1.9-5 1.9-1.9 5-1.9-5-5-1.9 5-1.9z" fill="currentColor" stroke="none"/><path d="M18.5 15.5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z" fill="currentColor" stroke="none"/>',
  // Claude Code: Anthropic starburst
  claude:
    '<path d="M12 3.2v17.6M3.8 7.6l16.4 8.8M20.2 7.6L3.8 16.4M3 12h18" stroke-width="2.1"/>',
  // Codex: interlocked OpenAI-style knot
  codex:
    '<rect x="8" y="2.9" width="8" height="18.2" rx="4" transform="rotate(30 12 12)" stroke-width="1.8"/><rect x="8" y="2.9" width="8" height="18.2" rx="4" transform="rotate(90 12 12)" stroke-width="1.8"/><rect x="8" y="2.9" width="8" height="18.2" rx="4" transform="rotate(150 12 12)" stroke-width="1.8"/>',
  // Gemini CLI: four-point sparkle
  gemini:
    '<path d="M12 2.6c.8 5.2 3.4 7.8 8.6 8.6-5.2.8-7.8 3.4-8.6 8.6-.8-5.2-3.4-7.8-8.6-8.6 5.2-.8 7.8-3.4 8.6-8.6z" fill="currentColor" stroke="none"/><path d="M18.8 15.5c.3 1.7 1.1 2.5 2.8 2.8-1.7.3-2.5 1.1-2.8 2.8-.3-1.7-1.1-2.5-2.8-2.8 1.7-.3 2.5-1.1 2.8-2.8z" fill="currentColor" stroke="none"/>',
  // OpenCode: curly braces
  opencode:
    '<path d="M9 4.2c-2.2 0-3.1 1-3.1 3v1.5c0 1.6-.7 2.6-2.2 3.3 1.5.7 2.2 1.7 2.2 3.3v1.5c0 2 .9 3 3.1 3"/><path d="M15 4.2c2.2 0 3.1 1 3.1 3v1.5c0 1.6.7 2.6 2.2 3.3-1.5.7-2.2 1.7-2.2 3.3v1.5c0 2-.9 3-3.1 3"/>',
  // Cursor: isometric cube
  cursor:
    '<path d="M12 3.2l7.6 4.4v8.8L12 20.8l-7.6-4.4V7.6z" fill="currentColor" opacity="0.16" stroke="none"/><path d="M12 3.2l7.6 4.4v8.8L12 20.8l-7.6-4.4V7.6z"/><path d="M4.4 7.6L12 12l7.6-4.4M12 12v8.8"/>',
  // GitHub Copilot: visor and headset
  copilot:
    '<rect x="3.4" y="6" width="17.2" height="12" rx="4.6"/><path d="M3.7 11.4h16.6"/><circle cx="9" cy="13.8" r="1.15" fill="currentColor" stroke="none"/><circle cx="15" cy="13.8" r="1.15" fill="currentColor" stroke="none"/><path d="M9 6V4.1M15 6V4.1"/>',
  // Amp: lightning bolt
  amp:
    '<path d="M13.4 2.7L5 13.2h5.2L9.6 21.3l8.6-11.2h-5.4z" fill="currentColor" stroke="none"/>',
  // Cline: friendly robot head
  cline:
    '<rect x="4.2" y="7.2" width="15.6" height="11.6" rx="3.4"/><path d="M12 7.2V4.4M9.4 4.4h5.2"/><circle cx="9.1" cy="12.5" r="1.25" fill="currentColor" stroke="none"/><circle cx="14.9" cy="12.5" r="1.25" fill="currentColor" stroke="none"/><path d="M9.5 16.1h5"/>',
  // Qwen: spiral Q
  qwen:
    '<path d="M12 3.6a8.4 8.4 0 1 0 6.6 13.6"/><path d="M12 7.4a4.6 4.6 0 1 0 3.6 7.4"/><path d="M15.6 15.6l4.4 4.4"/>',
  // Kimi: crescent and star
  kimi:
    '<path d="M19.4 15.7A8.6 8.6 0 0 1 8.3 4.6a8.6 8.6 0 1 0 11.1 11.1z" fill="currentColor" stroke="none"/><circle cx="17.3" cy="6.7" r="1.5" fill="currentColor" stroke="none"/>',
  // Embit: hexagon with E bars
  embit:
    '<path d="M12 2.8l8 4.6v9.2l-8 4.6-8-4.6V7.4z"/><path d="M9 8.4h6M9 12h5M9 15.6h6"/>',
  // Kilo: stacked K bars
  kilo:
    '<path d="M6 4.2v15.6M18.2 4.6l-7.4 7.4 7.4 7.4M10.8 12l-4.8 4.3"/>',
  // Aider: linked nodes
  aider:
    '<circle cx="7" cy="7" r="2.4"/><circle cx="17" cy="17" r="2.4"/><path d="M9.4 7H12a3 3 0 0 1 3 3v4.6"/>',
  // Goose: feather wing
  goose:
    '<path d="M19.6 4.4c-6.6.4-11.5 3.3-13.4 8.1-1 2.6-.1 5 2.1 6.4 2.7 1.7 6.4.4 8.1-2.5 1.8-3.2 2.6-7.5 3.2-12z"/><path d="M5.4 20c2.8-5.3 6.5-8.6 11.1-10.5"/>',
  // Crush: heart
  crush:
    '<path d="M12 20.4S4.2 15.8 4.2 10.2A4.3 4.3 0 0 1 12 7.5a4.3 4.3 0 0 1 7.8 2.7c0 5.6-7.8 10.2-7.8 10.2z" fill="currentColor" opacity="0.16" stroke="none"/><path d="M12 20.4S4.2 15.8 4.2 10.2A4.3 4.3 0 0 1 12 7.5a4.3 4.3 0 0 1 7.8 2.7c0 5.6-7.8 10.2-7.8 10.2z"/>',
  // Oh My Pi: clean Omega
  omp:
    '<path d="M8 19.6h8M10.4 19.6c-2.4-1.5-4.1-4-4.1-7a5.7 5.7 0 0 1 11.4 0c0 3-1.7 5.5-4.1 7"/>',
  // Pi: cleaned pi glyph
  pi:
    '<path d="M5 7.6h14M9.4 7.6v11.2M14.6 7.6v8.6a2.6 2.6 0 0 0 2.6 2.6"/>',
  // Droid: android head
  droid:
    '<path d="M6 12.2a6 6 0 0 1 12 0v4.2a2.6 2.6 0 0 1-2.6 2.6h-6.8A2.6 2.6 0 0 1 6 16.4z"/><path d="M8 5.4l1.5 2M16 5.4l-1.5 2"/><circle cx="9.5" cy="12.7" r="1" fill="currentColor" stroke="none"/><circle cx="14.5" cy="12.7" r="1" fill="currentColor" stroke="none"/>',
  // Devin: D monogram
  devin:
    '<path d="M7 4.4h4.4a7.6 7.6 0 0 1 0 15.2H7z"/><path d="M10.4 8.4v7.2h1a3.6 3.6 0 0 0 0-7.2z" fill="currentColor" stroke="none"/>',
  // Grok: diagonal slashes
  grok:
    '<path d="M5 18.6L19 5.4M5.4 5.4l4.2 4.2M14.4 14.4l4.2 4.2"/>',
  // Hermes: wing
  hermes:
    '<path d="M4.4 18c4.2-.2 7.2-1.8 9.1-5 1.7-3 4.1-4.8 7.2-5.4-1 3.4-2.8 5.7-5.4 7M7.2 16.8c1.7 1.4 3.7 2 6 1.8"/>',
  // Kiro: chevron K
  kiro:
    '<path d="M6 4v16M18.4 4l-6.8 8 6.8 8M11.6 11.6L6 16"/>',
  // Letta: stacked memory layers
  letta:
    '<ellipse cx="12" cy="6.8" rx="7" ry="2.6"/><path d="M5 6.8v5c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6v-5M5 11.8v5c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6v-5"/>',
  // Antigravity: orbit
  antigravity:
    '<circle cx="12" cy="12" r="2.4" fill="currentColor" stroke="none"/><ellipse cx="12" cy="12" rx="9" ry="4" transform="rotate(-28 12 12)"/><circle cx="18.6" cy="6" r="1.4" fill="currentColor" stroke="none"/>',
  // Truss: triangle framework
  truss:
    '<path d="M12 3.6L20 19.2H4z"/><path d="M12 3.6v15.6M8 11.6h8"/>',
  // Continue: infinity
  continue:
    '<path d="M12 12c-1.5-2.4-2.8-3.6-4.5-3.6a3.6 3.6 0 1 0 0 7.2c1.7 0 3-1.2 4.5-3.6zm0 0c1.5 2.4 2.8 3.6 4.5 3.6a3.6 3.6 0 1 0 0-7.2c-1.7 0-3 1.2-4.5 3.6z"/>',
  // Maki: wave
  maki:
    '<path d="M3.8 13.4c1.6 0 2.4-2.2 4-2.2s2.4 2.2 4 2.2 2.4-2.2 4-2.2 2.4 2.2 4 2.2M3.8 17.6c1.6 0 2.4-2.2 4-2.2s2.4 2.2 4 2.2 2.4-2.2 4-2.2 2.4 2.2 4 2.2"/>',
  // Muse: feather/spark
  muse:
    '<path d="M19.6 4.4c-5.4.2-9.6 2.4-11.4 6.1-1.3 2.7-.3 5.6 2.4 7 2.9 1.5 6.3.2 7.6-2.8 1.3-3 1.6-6.6 1.4-10.3z"/><path d="M5 20c2.6-5 5.9-8.3 10.2-10.2"/>',
  // Qoder: Q with orbit
  qodercli:
    '<circle cx="11.4" cy="11.4" r="7.4"/><path d="M14.8 14.8l4.8 4.8"/><circle cx="11.4" cy="11.4" r="2.6" fill="currentColor" stroke="none"/>',
};

const NAME_HINTS = [
  ['claude', 'claude'],
  ['codex', 'codex'],
  ['openai', 'codex'],
  ['gemini', 'gemini'],
  ['opencode', 'opencode'],
  ['cursor', 'cursor'],
  ['copilot', 'copilot'],
  ['amp', 'amp'],
  ['cline', 'cline'],
  ['qwen', 'qwen'],
  ['kimi', 'kimi'],
  ['embit', 'embit'],
  ['kilo', 'kilo'],
  ['aider', 'aider'],
  ['goose', 'goose'],
  ['crush', 'crush'],
  ['oh my pi', 'omp'],
  ['droid', 'droid'],
  ['devin', 'devin'],
  ['grok', 'grok'],
  ['hermes', 'hermes'],
  ['kiro', 'kiro'],
  ['letta', 'letta'],
  ['maki', 'maki'],
  ['muse', 'muse'],
  ['qoder', 'qodercli'],
  ['antigravity', 'antigravity'],
  ['truss', 'truss'],
  ['continue', 'continue'],
  ['shell', 'shell'],
  ['auto', 'auto'],
];

function resolveIconKey(agentOrId) {
  const rawId =
    typeof agentOrId === 'string'
      ? agentOrId
      : String(agentOrId?.id || agentOrId?.adapterId || agentOrId?.agentId || '').trim();
  let key = rawId.toLowerCase();
  if (ALIASES[key]) key = ALIASES[key];
  if (ICON_PATHS[key]) return key;
  const name = typeof agentOrId === 'object' && agentOrId ? String(agentOrId.name || '').toLowerCase() : '';
  if (name) {
    for (const [hint, iconKey] of NAME_HINTS) {
      if (name.includes(hint)) return iconKey;
    }
    const normalized = name.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (ALIASES[normalized]) return ALIASES[normalized];
    if (ICON_PATHS[normalized]) return normalized;
  }
  return '';
}

/** Return inline SVG markup for a known agent id/object, or '' when unknown. */
export function agentIconSvg(agentOrId) {
  const key = resolveIconKey(agentOrId);
  if (!key) return '';
  return `<svg class="agent-icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${ICON_PATHS[key]}</svg>`;
}

/** Stable icon key for tests/diagnostics; '' when the agent has no vector mark. */
export function agentIconKey(agentOrId) {
  return resolveIconKey(agentOrId);
}
