#!/usr/bin/env node
/**
 * Tiny fake Claude Code TUI used by the end-to-end test. Its path intentionally
 * contains `@anthropic-ai/claude-code`, so process-tree detection has to find
 * it through the node wrapper just like the real npm package.
 *
 * Working (OSC title spinner) -> blocked (permission prompt) -> idle (prompt
 * box) after pressing "y"; "q" exits.
 */
import process from 'node:process';

const WORK_MS = Number(process.env.FAKE_CLAUDE_WORK_MS || 450);
const write = (text) => process.stdout.write(text);
const clear = () => write('\x1b[2J\x1b[H');
const title = (value) => write(`\x1b]0;${value}\x07`);

if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
  process.stdin.setRawMode(true);
}
process.stdin.resume();

let phase = 'working';

function renderWorking() {
  clear();
  title('⠋ Claude Code');
  write('✻ Thinking… (esc to interrupt)\r\n');
  write('Working on the task…\r\n');
}

function renderBlocked() {
  clear();
  title('✳ Claude Code');
  write('Do you want to proceed?\r\n');
  write('❯ 1. Yes\r\n');
  write('  2. No\r\n');
  write('esc to cancel\r\n');
}

function renderIdle() {
  clear();
  title('✳ Claude Code');
  write('────────────────────────────────────────\r\n');
  write('❯ \r\n');
  write('────────────────────────────────────────\r\n');
}

renderWorking();
const timer = setTimeout(() => {
  if (phase !== 'working') return;
  phase = 'blocked';
  renderBlocked();
}, WORK_MS);

process.stdin.on('data', (chunk) => {
  const input = chunk.toString('utf8');
  if (phase === 'blocked' && /y/i.test(input)) {
    phase = 'idle';
    renderIdle();
    return;
  }
  if (phase === 'idle' && /q/i.test(input)) {
    clearTimeout(timer);
    write('\x1b[0m\r\n');
    process.exit(0);
  }
});

process.on('SIGTERM', () => {
  clearTimeout(timer);
  process.exit(0);
});
