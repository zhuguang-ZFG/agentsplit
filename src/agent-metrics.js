import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readAuditLog } from './audit.js';
import { listDelegations } from './delegation-archive.js';
import { listRemoteJobs } from './remote-jobs.js';
import { createProtocolError } from './protocol.js';

const MAX_SNAPSHOTS = 50;

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function groupCounts(list, keyFn) {
  const counts = {};
  for (const item of list) {
    const key = keyFn(item) || 'unknown';
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

function safeRatio(ok, total) {
  return total > 0 ? Math.round((ok / total) * 1000) / 10 : null;
}

/** Aggregate audit, delegation, and remote-job signals into one agent metric snapshot. */
export async function buildAgentMetrics({ configDir, projectPath = '', limit = 500 } = {}) {
  if (!configDir) throw createProtocolError('INVALID_ARGUMENTS', '未配置数据目录');
  const project = typeof projectPath === 'string' && path.isAbsolute(projectPath) ? path.resolve(projectPath) : '';
  const cap = Math.max(10, Math.min(1000, Number(limit) || 500));
  const entries = await readAuditLog(configDir, { limit: cap });
  const byResult = groupCounts(entries, (entry) => entry.result);
  const byActor = groupCounts(entries, (entry) => entry.actor);
  const byRoute = groupCounts(entries, (entry) => entry.route);
  const durations = entries.map((entry) => Number(entry.durationMs)).filter((value) => Number.isFinite(value));
  const failed = entries.filter((entry) => entry.result === 'error' || entry.result === 'denied');
  const mcpWrites = entries.filter((entry) => entry.actor === 'mcp' && entry.method !== 'GET');
  const remoteCalls = entries.filter((entry) => /^\/api\/remote-/.test(entry.route));
  const remoteFailures = remoteCalls.filter((entry) => entry.result !== 'ok');

  let delegation = { total: 0, ok: 0, failed: 0, outcomes: {}, avgElapsedMs: null, successRatePct: null };
  if (project) {
    try {
      const file = path.join(configDir, 'delegation-archive.json');
      const listed = await listDelegations(file, project, { limit: 200 });
      const records = Array.isArray(listed?.records) ? listed.records : [];
      const ok = records.filter((item) => item.ok === true || item.outcome === 'idle').length;
      const elapsed = records.map((item) => Number(item.elapsedMs)).filter((value) => Number.isFinite(value));
      delegation = {
        total: records.length,
        ok,
        failed: records.length - ok,
        outcomes: groupCounts(records, (item) => item.outcome),
        avgElapsedMs: elapsed.length ? Math.round(elapsed.reduce((a, b) => a + b, 0) / elapsed.length) : null,
        successRatePct: safeRatio(ok, records.length),
      };
    } catch { /* metrics degrade gracefully when no archive exists */ }
  }

  let remoteJobs = { total: 0, byStatus: {}, avgDurationMs: null, failureKinds: {} };
  try {
    const jobs = listRemoteJobs(configDir, { limit: 200 });
    const finished = jobs.filter((job) => ['done', 'failed', 'timeout', 'cancelled'].includes(job.status));
    const durations = finished.map((job) => Number(job.durationMs)).filter((value) => Number.isFinite(value));
    remoteJobs = {
      total: jobs.length,
      byStatus: groupCounts(jobs, (job) => job.status),
      avgDurationMs: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null,
      failureKinds: groupCounts(finished.filter((job) => job.status !== 'done'), (job) => job.failureKind || job.status),
    };
  } catch { /* ignore */ }

  return {
    generatedAt: new Date().toISOString(),
    projectPath: project || null,
    audit: {
      total: entries.length,
      byResult,
      byActor,
      byRoute,
      mcpWriteCalls: mcpWrites.length,
      failedOrDenied: failed.length,
      avgDurationMs: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null,
      p95DurationMs: percentile(durations, 95),
      topFailures: failed.slice(0, 10).map((entry) => ({ route: entry.route, status: entry.status, result: entry.result, summary: entry.summary || '' })),
    },
    remote: {
      calls: remoteCalls.length,
      failures: remoteFailures.length,
      successRatePct: safeRatio(remoteCalls.length - remoteFailures.length, remoteCalls.length),
    },
    delegation,
    remoteJobs,
    scores: {
      remoteSuccessRatePct: safeRatio(remoteCalls.length - remoteFailures.length, remoteCalls.length),
      delegationSuccessRatePct: delegation.successRatePct,
      mcpSuccessRatePct: safeRatio(entries.filter((entry) => entry.actor === 'mcp' && entry.result === 'ok').length, entries.filter((entry) => entry.actor === 'mcp').length),
    },
  };
}

function snapshotFile(configDir) {
  return path.join(configDir, 'eval-snapshots.json');
}

function readSnapshots(configDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(snapshotFile(configDir), 'utf8'));
    if (!parsed || !Array.isArray(parsed.snapshots)) return [];
    return parsed.snapshots.filter((item) => item && typeof item.id === 'string');
  } catch {
    return [];
  }
}

function writeSnapshots(configDir, snapshots) {
  const file = snapshotFile(configDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify({ version: 1, snapshots: snapshots.slice(-MAX_SNAPSHOTS) }, null, 2)}\n`, 'utf8');
  fs.renameSync(temp, file);
}

export async function saveEvalSnapshot({ configDir, name = '', projectPath = '', pretty = false } = {}) {
  const metrics = await buildAgentMetrics({ configDir, projectPath });
  const cleanName = String(name || '').trim().replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 120) || `snapshot-${new Date().toISOString()}`;
  const snapshot = {
    id: `ev_${crypto.randomBytes(6).toString('hex')}`,
    name: cleanName,
    createdAt: new Date().toISOString(),
    projectPath: metrics.projectPath,
    pretty: Boolean(pretty),
    summary: {
      auditTotal: metrics.audit.total,
      failedOrDenied: metrics.audit.failedOrDenied,
      mcpSuccessRatePct: metrics.scores.mcpSuccessRatePct,
      remoteSuccessRatePct: metrics.scores.remoteSuccessRatePct,
      delegationSuccessRatePct: metrics.scores.delegationSuccessRatePct,
      remoteJobsTotal: metrics.remoteJobs.total,
    },
    metrics,
  };
  const snapshots = readSnapshots(configDir);
  snapshots.push(snapshot);
  writeSnapshots(configDir, snapshots);
  return { ok: true, snapshot };
}

export function listEvalSnapshots({ configDir, limit = 20 } = {}) {
  const cap = Math.max(1, Math.min(MAX_SNAPSHOTS, Number(limit) || 20));
  return { ok: true, snapshots: readSnapshots(configDir).slice(-cap).reverse() };
}

export function compareEvalSnapshots({ configDir, baseId, targetId }) {
  const snapshots = readSnapshots(configDir);
  const base = snapshots.find((item) => item.id === baseId);
  const target = snapshots.find((item) => item.id === targetId);
  if (!base || !target) throw createProtocolError('SNAPSHOT_NOT_FOUND', '评测快照不存在', 404);
  const keys = ['auditTotal', 'failedOrDenied', 'mcpSuccessRatePct', 'remoteSuccessRatePct', 'delegationSuccessRatePct', 'remoteJobsTotal'];
  const delta = {};
  for (const key of keys) {
    const before = Number(base.summary?.[key]);
    const after = Number(target.summary?.[key]);
    delta[key] = Number.isFinite(before) && Number.isFinite(after) ? Math.round((after - before) * 10) / 10 : null;
  }
  return { ok: true, base: { id: base.id, name: base.name, at: base.createdAt }, target: { id: target.id, name: target.name, at: target.createdAt }, delta };
}
