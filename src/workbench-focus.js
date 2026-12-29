import fs from 'node:fs/promises';
import path from 'node:path';

function unavailable() {
  return Object.assign(new Error('工作台数据无法读取，请稍后重试'), { status: 503, code: 'WORKBENCH_UNAVAILABLE' });
}

// Lightweight read used by the task board to enforce today's focus capacity
// without pulling preference validation or task state into a cycle.
export async function readWorkbenchFocus(configDir, day = new Date().toDateString()) {
  if (!configDir) return [];
  let raw;
  try {
    raw = await fs.readFile(path.join(configDir, 'workbench.json'), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw unavailable();
  }
  let data;
  try {
    data = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    throw unavailable();
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw unavailable();
  if (data.day !== day) return [];
  if (data.focus === undefined) return [];
  if (!Array.isArray(data.focus)) throw unavailable();
  return data.focus.filter((id) => typeof id === 'string' && id.length > 0);
}
