import fs from 'node:fs/promises';
import path from 'node:path';

// Lightweight read used by the task board to enforce today's focus capacity
// without pulling preference validation or task state into a cycle.
export async function readWorkbenchFocus(configDir, day = new Date().toDateString()) {
  if (!configDir) return [];
  try {
    const raw = await fs.readFile(path.join(configDir, 'workbench.json'), 'utf8');
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || data.day !== day || !Array.isArray(data.focus)) return [];
    return data.focus.filter((id) => typeof id === 'string' && id.length > 0);
  } catch {
    return [];
  }
}
