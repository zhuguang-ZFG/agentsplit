import path from 'node:path';
import { workspaceKey } from './project-workspaces.js';
import { createJsonStore } from './store/json-store.js';
import { readTaskBoardTasks } from './task-board.js';

function invalid(message) {
  throw Object.assign(new Error(message), { status: 400, code: 'INVALID_ARGUMENTS' });
}

function validTaskId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 100 && !/[\s\x00-\x1f\x7f-\x9f]/.test(value);
}

function sameIdList(left, right) {
  return Array.isArray(left) && left.length === right.length && left.every((id, index) => id === right[index]);
}

async function reconcilePreviousFocus(configDir, previousFocus) {
  const ids = [...new Set(Array.isArray(previousFocus) ? previousFocus.filter(validTaskId) : [])];
  if (!ids.length) return [];
  try {
    const tasks = await readTaskBoardTasks(configDir);
    const openIds = new Set(tasks.filter((task) => task && task.status !== 'done').map((task) => task.id));
    return ids.filter((id) => openIds.has(id)).slice(0, 3);
  } catch {
    return ids.slice(0, 3);
  }
}

async function focusAddBlocked(configDir, focus, taskId) {
  let tasks;
  try {
    tasks = await readTaskBoardTasks(configDir);
  } catch {
    return focus.length >= 3 ? 'limit' : '';
  }
  const statuses = new Map(tasks.map((task) => [task.id, task.status]));
  if (!statuses.has(taskId)) return 'missing';
  if (statuses.get(taskId) === 'done') return 'done';
  const unfinished = focus.filter((id) => {
    const status = statuses.get(id);
    return status !== undefined && status !== 'done';
  }).length;
  return unfinished >= 3 ? 'limit' : '';
}

function rollOver(prefs, day, { bump = true } = {}) {
  const previousFocus = Array.isArray(prefs.focus) ? prefs.focus.filter(validTaskId) : [];
  return {
    ...prefs,
    day,
    focus: [],
    previousFocus,
    revision: bump ? (prefs.revision || 0) + 1 : (prefs.revision || 0),
  };
}

// Preferences survive daemon port changes. Never load project notes at startup.
export function workbenchPreferences(configDir) {
  const store = createJsonStore({
    file: path.join(configDir, 'workbench.json'), version: 1, quarantine: false,
    defaults: () => ({ openOnStart: false, pins: [], revision: 0, day: new Date().toDateString(), focus: [], previousFocus: [] }),
    validate(value) {
      if (typeof value.openOnStart !== 'boolean' || !Array.isArray(value.pins) ||
          !value.pins.every((id) => typeof id === 'string')) throw new Error('工作台偏好格式无效');
      if (value.day !== undefined && typeof value.day !== 'string') throw new Error('工作台日期格式无效');
      const revision = Number.isSafeInteger(value.revision) && value.revision >= 0 ? value.revision : 0;
      const day = typeof value.day === 'string' && value.day ? value.day : new Date().toDateString();
      if (value.focus !== undefined && (!Array.isArray(value.focus) || !value.focus.every(validTaskId))) {
        throw new Error('今日重点格式无效');
      }
      if (value.previousFocus !== undefined && (!Array.isArray(value.previousFocus) || !value.previousFocus.every(validTaskId))) {
        throw new Error('上次重点格式无效');
      }
      return {
        ...value,
        day,
        focus: Array.isArray(value.focus) ? value.focus : [],
        previousFocus: Array.isArray(value.previousFocus) ? value.previousFocus : [],
        revision,
      };
    },
  });
  return {
    ...store,
    async read() {
      const today = new Date().toDateString();
      let prefs = await store.read();
      if (prefs.day !== today) {
        prefs = await store.update((stored) => (stored.day === today ? stored : rollOver(stored, today)));
      }
      return { ...prefs, previousFocus: await reconcilePreviousFocus(configDir, prefs.previousFocus) };
    },
  };
}

export function changeWorkbenchPreferences(configDir, change) {
  return workbenchPreferences(configDir).update(async (prefs) => {
    if (!Number.isSafeInteger(change?.baseRevision) || change.baseRevision !== prefs.revision) {
      throw Object.assign(new Error('工作台偏好已被其他窗口修改，请刷新后重试'), { status: 409, code: 'PREF_CHANGED' });
    }
    const today = new Date().toDateString();
    if (prefs.day !== today) Object.assign(prefs, rollOver(prefs, today, { bump: false }));
    prefs.previousFocus = await reconcilePreviousFocus(configDir, prefs.previousFocus);
    if (change?.expectedFocus !== undefined && !sameIdList(change.expectedFocus, prefs.focus)) {
      throw Object.assign(new Error('工作台偏好已被其他窗口修改，请刷新后重试'), { status: 409, code: 'PREF_CHANGED' });
    }
    if (change?.expectedPreviousFocus !== undefined) {
      const expectedPreviousFocus = Array.isArray(change.expectedPreviousFocus)
        ? await reconcilePreviousFocus(configDir, change.expectedPreviousFocus)
        : change.expectedPreviousFocus;
      if (!sameIdList(expectedPreviousFocus, prefs.previousFocus)) {
        throw Object.assign(new Error('工作台偏好已被其他窗口修改，请刷新后重试'), { status: 409, code: 'PREF_CHANGED' });
      }
    }
    const bump = () => { prefs.revision = (prefs.revision || 0) + 1; };
    if (typeof change?.openOnStart === 'boolean') {
      prefs.openOnStart = change.openOnStart;
      bump();
      return;
    }
    if (change?.clearPreviousFocus === true) {
      if (change.day !== prefs.day) throw Object.assign(new Error('日期已变化，请刷新工作台'), { status: 409, code: 'DAY_CHANGED' });
      prefs.previousFocus = [];
      bump();
      return;
    }
    if (Array.isArray(change?.restorePreviousFocus)) {
      if (change.day !== prefs.day) throw Object.assign(new Error('日期已变化，请刷新工作台'), { status: 409, code: 'DAY_CHANGED' });
      const ids = change.restorePreviousFocus;
      if (ids.length > 3 || !ids.every(validTaskId)) invalid('请选择有效任务');
      const tasks = await readTaskBoardTasks(configDir);
      const openIds = new Set(tasks.filter((task) => task && task.status !== 'done').map((task) => task.id));
      const next = [...(prefs.previousFocus || [])];
      for (const id of ids) {
        if (!openIds.has(id)) continue;
        if (next.includes(id)) continue;
        if (next.length >= 3) invalid('上次重点最多 3 项');
        next.push(id);
      }
      prefs.previousFocus = next;
      bump();
      return;
    }
    if (typeof change?.focused === 'boolean') {
      const { day, taskId, focused } = change;
      if (day !== prefs.day) throw Object.assign(new Error('日期已变化，请刷新工作台'), { status: 409, code: 'DAY_CHANGED' });
      if (!validTaskId(taskId)) invalid('请选择有效任务');
      const wasFocused = prefs.focus.includes(taskId);
      if (!focused) {
        if (!wasFocused) return;
        prefs.previousFocus = (prefs.previousFocus || []).filter((id) => id !== taskId);
        prefs.focus = prefs.focus.filter((id) => id !== taskId);
        if (change.returnToPrevious === true) {
          if (prefs.previousFocus.length >= 3) invalid('上次重点最多 3 项');
          prefs.previousFocus.unshift(taskId);
        }
        bump();
        return;
      }
      prefs.previousFocus = (prefs.previousFocus || []).filter((id) => id !== taskId);
      if (!wasFocused) {
        const blocked = await focusAddBlocked(configDir, prefs.focus, taskId);
        if (blocked === 'missing') invalid('请选择有效任务');
        if (blocked === 'done') invalid('已完成任务不能加入今日重点');
        if (blocked === 'limit') invalid('今日重点最多 3 项未完成任务，请先完成或移除一项');
        prefs.focus.push(taskId);
      }
      bump();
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
    bump();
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
