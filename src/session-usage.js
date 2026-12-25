const MAX_MODEL_LENGTH = 256;

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function modelName(value) {
  return typeof value === 'string' ? value.slice(0, MAX_MODEL_LENGTH) : '';
}

function epoch(value) {
  if (typeof value === 'number' && Number.isFinite(new Date(value).getTime())) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function event(at, model, input, output, cacheRead, cacheWrite, costUsd, estimated) {
  return { at, model, input, output, cacheRead, cacheWrite, costUsd, estimated };
}

function claudeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const fields = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];
  if (!fields.some((field) => Number.isSafeInteger(usage[field]) && usage[field] >= 0)) return null;
  return {
    input: count(usage.input_tokens),
    output: count(usage.output_tokens),
    cacheRead: count(usage.cache_read_input_tokens),
    cacheWrite: count(usage.cache_creation_input_tokens),
  };
}

function piUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const fields = ['input', 'output', 'cacheRead', 'cacheWrite'];
  if (!fields.some((field) => Number.isSafeInteger(usage[field]) && usage[field] >= 0)) return null;
  const cost = usage.cost && typeof usage.cost === 'object' ? usage.cost.total : null;
  return {
    input: count(usage.input), output: count(usage.output),
    cacheRead: count(usage.cacheRead), cacheWrite: count(usage.cacheWrite),
    costUsd: numberOrNull(cost), estimated: usage.cost?.totalFromProvider !== true,
  };
}

function codexTotals(value) {
  if (!value || typeof value !== 'object') return null;
  const input = value.input_tokens;
  const output = value.output_tokens;
  if (!Number.isSafeInteger(input) || input < 0 || !Number.isSafeInteger(output) || output < 0) return null;
  // Cached input and reasoning output are subsets, not additional tokens.
  return { input, output, cached: Math.min(input, count(value.cached_input_tokens)) };
}

function codexDelta(total, baseline, last, truncated) {
  if (!total) return last;
  if (!baseline) return truncated ? last : total;
  if (total.input < baseline.input || total.output < baseline.output) return last || total;
  return {
    input: total.input - baseline.input,
    output: total.output - baseline.output,
    cached: Math.max(0, total.cached - baseline.cached),
  };
}

/** Parse provider session JSONL into normalized usage events. */
export function parseSessionUsage(tool, text, { truncated = false, seen = new Set() } = {}) {
  if (typeof text !== 'string' || !['Claude', 'Codex', 'Pi', 'OMP'].includes(tool)) return [];
  const lines = text.split('\n');
  const events = [];

  if (tool === 'Codex') {
    let baseline = null;
    let model = '';
    for (const line of lines) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || typeof row !== 'object') continue;
      if (row.type === 'turn_context') model = modelName(row.payload?.model) || model;
      if (row.type !== 'event_msg' || row.payload?.type !== 'token_count') continue;
      const info = row.payload.info;
      if (!info || typeof info !== 'object') continue;
      const total = codexTotals(info.total_token_usage);
      const last = codexTotals(info.last_token_usage);
      const delta = codexDelta(total, baseline, last, truncated);
      if (total) baseline = total;
      else if (last && (baseline || !truncated)) {
        baseline ??= { input: 0, output: 0, cached: 0 };
        baseline.input += last.input;
        baseline.output += last.output;
        baseline.cached += last.cached;
      }
      if (!delta || !(delta.input || delta.output)) continue;
      const cached = Math.min(delta.input, delta.cached);
      events.push(event(epoch(row.timestamp), model, delta.input - cached, delta.output, cached, 0, null, false));
    }
    return events;
  }

  const latestById = new Map();
  for (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || typeof row !== 'object') continue;

    if (tool === 'Claude') {
      const message = row.message;
      if (row.type !== 'assistant' || !message || typeof message !== 'object') continue;
      const usage = claudeUsage(message.usage);
      if (!usage) continue;
      const requestId = typeof row.requestId === 'string' ? row.requestId.slice(0, 256) : '';
      const messageId = typeof message.id === 'string' ? message.id.slice(0, 256) : '';
      const key = JSON.stringify([requestId, messageId]);
      if (seen.has(key)) continue;
      const normalized = event(epoch(message.timestamp ?? row.timestamp), modelName(message.model), usage.input, usage.output, usage.cacheRead, usage.cacheWrite, null, false);
      // A response can span multiple content blocks. Only a full pair identifies replays across sessions.
      if (messageId || requestId) latestById.set(key, { shared: Boolean(messageId && requestId), value: normalized });
      else events.push(normalized);
      continue;
    }

    if (row.type !== 'message' || row.message?.role !== 'assistant') continue;
    const usage = piUsage(row.message.usage);
    if (!usage) continue;
    events.push(event(
      epoch(row.message.timestamp ?? row.timestamp), modelName(row.message.model ?? row.model),
      usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.costUsd, usage.estimated,
    ));
  }

  for (const [key, { shared, value }] of latestById) {
    if (shared) seen.add(key);
    events.push(value);
  }
  return events;
}
