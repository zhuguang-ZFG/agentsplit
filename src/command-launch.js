/**
 * Return Node child_process spawn/execFile arguments for a command.
 * Windows .cmd/.bat files cannot be spawned directly and require cmd.exe.
 * Arguments are passed with windowsVerbatimArguments and double outer quotes
 * so paths containing spaces work without shell interpolation.
 */
export function resolveCommandInvocation(
  command,
  args = [],
  { platform = process.platform, env = process.env } = {},
) {
  const list = (Array.isArray(args) ? args : []).map((value) => String(value));
  if (platform !== 'win32' || !/\.(?:cmd|bat)$/i.test(String(command || ''))) {
    return { command, args: list, windowsVerbatimArguments: false };
  }
  const quote = (value) => `"${String(value).replace(/"/g, '""')}"`;
  const line = `"${[quote(command), ...list.map(quote)].join(' ')}"`;
  return {
    command: env?.ComSpec || process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', line],
    windowsVerbatimArguments: true,
  };
}

export function isWindowsBatchCommand(command, platform = process.platform) {
  return platform === 'win32' && /\.(?:cmd|bat)$/i.test(String(command || ''));
}
