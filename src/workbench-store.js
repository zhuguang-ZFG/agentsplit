import path from 'node:path';
import { workspaceKey } from './project-workspaces.js';
import { createJsonStore } from './store/json-store.js';

function invalid(message) {
  throw Object.assign(new Error(message), { status: 400, code: 'INVALID_ARGUMENTS' });
}

function validTaskId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 100 && !/[\s\x00-\x1f\x7f-\x9f]/.test(value);
}

// Preferences survive daemon port changes. Never load project notes at startup.
export function workbenchPreferences(configDir) {
  return createJsonStore({
    file: path.join(configDir, 'workbench.json'), version: 1, quarantine: false,
    defaults: () => ({ openOnStart: false, pins: [] }),
    validate(value) {
      if (typeof value.openOnStart !== 'boolean' || !Array.isArray(value.pins) ||
          !value.pins.every((id) => typeof id === 'string')) throw new Error('工作台偏好格式无效');
      const day = new Date().toDateString();
      if (value.day !== day) return { ...value, day, focus: [] };
      if (!Array.isArray(value.focus) || !value.focus.every(validTaskId)) throw new Error('今日重点格式无效');
      return value;
    },
  });
}

export function changeWorkbenchPreferences(configDir, change) {
  return workbenchPreferences(configDir).update((prefs) => {
    if (typeof change?.openOnStart === 'boolean') {
      prefs.openOnStart = change.openOnStart;
      return;
    }
    if (typeof change?.focused === 'boolean') {
      const { day, taskId, focused } = change;
      if (day !== prefs.day) throw Object.assign(new Error('日期已变化，请刷新工作台'), { status: 409, code: 'DAY_CHANGED' });
      if (!validTaskId(taskId)) invalid('请选择有效任务');
      if (!focused) prefs.focus = prefs.focus.filter((id) => id !== taskId);
      else if (!prefs.focus.includes(taskId)) {
        if (prefs.focus.length >= 3) invalid('今日重点最多 3 项，请先移除一项');
        prefs.focus.push(taskId);
      }
      return;
    }
    const { toolId, pinned } = change || {};
    if (typeof pinned !== 'boolean' || typeof toolId !== 'string' || !/^[a-zA-Z0-9._-]{1,100}$/.test(toolId)) {
      invalid('请选择有效的工作台工具');
    }
    if (!pinned) prefs.pins = prefs.pins.filter((id) => id !== toolId);
    else if (!prefs.pins.includes(toolId)) {
      if (prefs.pins.length >= 8) invalid('最多固定 8 个工具，请先取消一个固定');
      prefs.pins.push(toolId);
    }
  });
}

function noteKey(project) {
  if (typeof project !== 'string' || !path.isAbsolute(project.trim()) || project.length > 4096 || project.includes('\0')) {
    invalid('请选择有效工程目录');
  }
  return workspaceKey(project);
}

function noteStore(configDir) {
  return createJsonStore({
    file: path.join(configDir, 'workbench-notes.json'), version: 1, mode: 0o600, quarantine: false,
    defaults: () => ({ notes: {} }),
    validate(value) {
      if (!value.notes || typeof value.notes !== 'object' || Array.isArray(value.notes)) throw new Error('工程便笺格式无效');
      return value;
    },
  });
}

export async function readWorkbenchNote(configDir, project) {
  const key = noteKey(project);
  const { notes } = await noteStore(configDir).read();
  return { text: notes[key] ?? '' };
}

export async function saveWorkbenchNote(configDir, body) {
  const key = noteKey(body?.path);
  const { text, previous } = body;
  if (typeof text !== 'string' || typeof previous !== 'string' || text.length > 10000) invalid('便笺最多 10000 个字符');
  // Compare only this project's note inside the serialized mutation. A write
  // to another project cannot invalidate a draft. Repeating a save is safe.
  await noteStore(configDir).update(({ notes }) => {
    const current = notes[key] ?? '';
    if (current !== previous && current !== text) {
      throw Object.assign(new Error('其他窗口已修改便笺，请先复制草稿再重新载入'), { status: 409, code: 'NOTE_CHANGED' });
    }
    if (text) notes[key] = text;
    else delete notes[key];
  });
  return { text };
}
