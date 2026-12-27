import crypto from 'node:crypto';
import { sanitizeAuditText } from '../audit.js';
import { emitProactiveEvent } from '../proactive-events.js';

/** Emit one opaque, redacted verify.failed host event for a failed verification. */
export function emitVerifyFailure({ projectPath, result, checks } = {}) {
  if (!projectPath || !result || result.ok !== false) return;
  const list = Array.isArray(checks) ? checks : (Array.isArray(result.checks) ? result.checks : []);
  const failed = list.find((check) => !check.ok) || list[0] || {};
  void emitProactiveEvent({
    type: 'verify.failed',
    id: `verify:${crypto.randomUUID()}`,
    projectPath,
    workspaceId: result.workspace?.id || '',
    role: result.workspace?.role || '',
    command: sanitizeAuditText(failed.command || '', 500),
    status: 'failed',
    payload: {
      exitCode: failed.exitCode ?? null,
      durationMs: result.durationMs ?? null,
      outputTail: sanitizeAuditText(String(failed.outputTail || '').slice(-1200), 1200),
    },
  });
}
