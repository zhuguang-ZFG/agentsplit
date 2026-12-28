import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { serializeFileMutation, writeFileAtomic } from '../file-store.js';
import { createProtocolError } from '../protocol.js';
import {
  hasUtf8Bom, isRealPathInside, isValidUtf8, looksBinary, openVerifiedRegularFile,
} from '../project-files.js';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const patchRootQueues = new Map();

function serializePatchRoot(rootKey, task) {
  const prev = patchRootQueues.get(rootKey) || Promise.resolve();
  const next = prev.then(task, task);
  const settled = next.catch(() => {});
  patchRootQueues.set(rootKey, settled);
  return next.finally(() => {
    if (patchRootQueues.get(rootKey) === settled) patchRootQueues.delete(rootKey);
  });
}

function hunkComplete(hunk) {
  let oldSeen = 0;
  let newSeen = 0;
  for (const line of hunk.lines) {
    if (line.type !== '+') oldSeen += 1;
    if (line.type !== '-') newSeen += 1;
  }
  return oldSeen >= hunk.oldLines && newSeen >= hunk.newLines;
}

export function cleanPatchPath(rawPath) {
  let value = String(rawPath || '').trim();
  if (!value || value === '/dev/null') return '';
  if (value.includes('\0')) throw createProtocolError('INVALID_ARGUMENTS', '补丁路径包含非法字符');
  value = value.replace(/\\/g, '/').replace(/^"|"$/g, '');
  value = value.replace(/^(?:a|b)\//, '');
  if (path.posix.isAbsolute(value) || /^[A-Za-z]:/.test(value) || value.startsWith('..') || value.includes('/../')) {
    throw createProtocolError('INVALID_ARGUMENTS', `补丁包含越界路径：${value}`);
  }
  const normalized = path.posix.normalize(value);
  if (!normalized || normalized === '.' || normalized.startsWith('../')) {
    throw createProtocolError('INVALID_ARGUMENTS', `补丁路径无效：${value}`);
  }
  return normalized;
}

export function parseUnifiedDiff(diffText) {
  const raw = String(diffText || '');
  if (!raw.trim() || raw.length > 8 * 1024 * 1024) {
    throw createProtocolError('INVALID_ARGUMENTS', '补丁为空或超过 8 MB 上限');
  }
  const lines = raw.split(/\r?\n/);
  const files = [];
  let current = null;
  let hunk = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    // A removed line whose content starts with "-- " renders as "--- ...".
    // Only treat "--- " as a new file header once the current hunk has
    // consumed all declared old/new lines.
    if (line.startsWith('--- ') && (!hunk || hunkComplete(hunk))) {
      if (hunk) { current.hunks.push(hunk); hunk = null; }
      const oldPath = cleanPatchPath(line.slice(4).split('\t')[0]);
      const nextLine = lines[i + 1] || '';
      if (!nextLine.startsWith('+++ ')) throw createProtocolError('INVALID_ARGUMENTS', '补丁缺少 +++ 文件头');
      const newPath = cleanPatchPath(nextLine.slice(4).split('\t')[0]);
      current = { oldPath, newPath, hunks: [] };
      files.push(current);
      i += 1;
      continue;
    }
    if (line.startsWith('diff --git') || line.startsWith('index ') || line.startsWith('new file mode') || line.startsWith('deleted file mode') || line.startsWith('Binary files')) {
      if (line.startsWith('Binary files')) throw createProtocolError('INVALID_ARGUMENTS', '不支持二进制补丁');
      continue;
    }
    if (line.startsWith('@@')) {
      if (!current) throw createProtocolError('INVALID_ARGUMENTS', '补丁 hunk 缺少文件头');
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!match) throw createProtocolError('INVALID_ARGUMENTS', `无法解析 hunk 头：${line}`);
      if (hunk) current.hunks.push(hunk);
      hunk = {
        oldStart: Number(match[1]), oldLines: match[2] === undefined ? 1 : Number(match[2]),
        newStart: Number(match[3]), newLines: match[4] === undefined ? 1 : Number(match[4]),
        lines: [], oldNoNewline: false, newNoNewline: false,
      };
      continue;
    }
    if (line.startsWith('\\ No newline at end of file')) {
      // The marker belongs to the line directly above it: a removed/context
      // line means the old file lacked a final newline, an added line means
      // the new file lacks one.
      if (hunk && hunk.lines.length) {
        const previous = hunk.lines[hunk.lines.length - 1];
        if (previous.type === '+') {
          hunk.newNoNewline = true;
        } else if (previous.type === ' ') {
          // A trailing context line exists on both sides, so the marker
          // applies to both the old and new file.
          hunk.oldNoNewline = true;
          hunk.newNoNewline = true;
        } else {
          hunk.oldNoNewline = true;
        }
      }
      continue;
    }
    if (hunk && (line.startsWith(' ') || line.startsWith('+') || line.startsWith('-') || line === '')) {
      // Unified diff context lines always start with a space; tolerate bare empty line
      // only when hunk still expects old lines, to avoid swallowing trailing newline.
      if (line === '' && hunk.lines.length >= Math.max(hunk.oldLines, hunk.newLines) && hunk.lines.length > 0) continue;
      const prefix = line === '' ? ' ' : line[0];
      hunk.lines.push({ type: prefix, text: line.slice(1) });
      continue;
    }
    if (hunk && line.trim() === '') {
      current.hunks.push(hunk);
      hunk = null;
    }
  }
  if (hunk && current) current.hunks.push(hunk);
  for (const file of files) {
    if (file.hunks.length === 0) throw createProtocolError('INVALID_ARGUMENTS', `补丁缺少有效 hunk：${file.newPath || file.oldPath}`);
    if (file.oldPath && !file.newPath) {
      throw createProtocolError('INVALID_ARGUMENTS', '不支持通过补丁删除文件，请改用显式删除流程');
    }
    for (const hunk of file.hunks) {
      const oldCount = hunk.lines.filter((l) => l.type !== '+').length;
      const newCount = hunk.lines.filter((l) => l.type !== '-').length;
      if (oldCount !== hunk.oldLines || newCount !== hunk.newLines) {
        throw createProtocolError('INVALID_ARGUMENTS', `hunk 行数与头部声明不符（@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@）`);
      }
    }
  }
  if (!files.length) throw createProtocolError('INVALID_ARGUMENTS', '未找到可应用的补丁内容');
  return files;
}

function lineMatches(a, b) {
  return a === b;
}

function findHunkPosition(sourceLines, hunk, expected, minIndex) {
  const pattern = hunk.lines.filter((l) => l.type !== '+').map((l) => l.text);
  if (pattern.length === 0) {
    const pos = Math.max(minIndex, Math.min(sourceLines.length, expected));
    return pos;
  }
  const first = pattern[0];
  const last = pattern[pattern.length - 1];
  const start = Math.max(0, minIndex);
  const limit = sourceLines.length - pattern.length;
  let bestPos = -1;
  let bestDist = Infinity;
  // Single pass: track the nearest candidate and bail on a tie, so a large
  // repetitive file never allocates a huge match list or spreads it into Math.min.
  for (let pos = start; pos <= limit; pos += 1) {
    if (sourceLines[pos] !== first || sourceLines[pos + pattern.length - 1] !== last) continue;
    let matched = true;
    for (let j = 1; j < pattern.length - 1; j += 1) {
      if (!lineMatches(sourceLines[pos + j], pattern[j])) { matched = false; break; }
    }
    if (!matched) continue;
    const distance = Math.abs(pos - expected);
    if (distance < bestDist) {
      bestDist = distance;
      bestPos = pos;
    } else if (distance === bestDist && bestDist > 0) {
      return -1;
    }
  }
  return bestPos;
}

export function applyHunksToText(originalText, hunks, options = {}) {
  const eol = originalText.includes('\r\n') ? '\r\n' : '\n';
  const trailingNewline = originalText.endsWith('\n');
  const source = originalText === '' ? [] : originalText.split(/\r?\n/);
  if (trailingNewline && source.length && source[source.length - 1] === '') source.pop();

  const output = [...source];
  let offset = 0;
  let minIndex = 0;
  for (const hunk of hunks) {
    // For a pure insertion (oldLines === 0) oldStart is the line number the
    // inserted block follows (0 means before the first line), so the 0-based
    // splice position is oldStart itself rather than oldStart - 1.
    const expected = hunk.oldLines === 0 ? hunk.oldStart + offset : hunk.oldStart === 0 ? 0 : hunk.oldStart - 1 + offset;
    const pos = findHunkPosition(output, hunk, Math.max(0, expected), minIndex);
    if (pos < 0) {
      const context = hunk.lines.filter((l) => l.type !== '+').slice(0, 3).map((l) => l.text).join(' | ');
      throw createProtocolError('PATCH_CONFLICT', `无法匹配补丁上下文（@@ -${hunk.oldStart} @@）：${context}`);
    }
    const replacement = hunk.lines.filter((l) => l.type !== '-').map((l) => l.text);
    const removed = hunk.lines.filter((l) => l.type !== '+').length;
    output.splice(pos, removed, ...replacement);
    offset += replacement.length - removed;
    minIndex = pos + replacement.length;
  }
  const text = output.join(eol);
  const lastHunk = hunks[hunks.length - 1];
  const oldEnd = lastHunk
    ? (lastHunk.oldLines === 0 ? lastHunk.oldStart : lastHunk.oldStart - 1 + lastHunk.oldLines)
    : 0;
  const touchesEnd = originalText === '' || oldEnd >= source.length;
  const wantTrailing = lastHunk?.newNoNewline ? false : touchesEnd ? true : trailingNewline;
  return `${text}${wantTrailing && output.length ? eol : ''}`;
}

async function resolvePatchTarget(rootReal, rel) {
  const abs = path.resolve(rootReal, rel);
  if (abs === rootReal || !isRealPathInside(rootReal, abs)) {
    throw createProtocolError('INVALID_ARGUMENTS', `文件路径越出工作区：${rel}`);
  }
  // Verify the nearest existing ancestor resolves inside the workspace, so a
  // symlinked directory (or a symlink nested below one) cannot redirect the
  // read or write outside the project root.
  let existing = path.dirname(abs);
  for (;;) {
    try {
      const realParent = await fs.realpath(existing);
      if (!isRealPathInside(rootReal, realParent)) {
        throw createProtocolError('INVALID_ARGUMENTS', `文件路径越出工作区：${rel}`);
      }
      break;
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err;
      const parent = path.dirname(existing);
      if (parent === existing) break;
      existing = parent;
    }
  }
  return abs;
}

async function readPatchTarget(abs, rootReal, rel) {
  let stat;
  try {
    stat = await fs.lstat(abs);
  } catch (err) {
    if (err?.code === 'ENOENT') return { exists: false, originalBuffer: Buffer.alloc(0) };
    throw err;
  }
  if (stat.isSymbolicLink()) {
    throw createProtocolError('INVALID_ARGUMENTS', `不支持通过补丁修改符号链接：${rel}`);
  }
  if (!stat.isFile()) {
    throw createProtocolError('INVALID_ARGUMENTS', `补丁目标不是文件：${rel}`);
  }
  if (stat.size > MAX_FILE_BYTES) {
    throw createProtocolError('INVALID_ARGUMENTS', `补丁目标文件超过单文件 ${MAX_FILE_BYTES / 1024 / 1024} MB 上限：${rel}`);
  }
  let handle;
  try {
    ({ handle } = await openVerifiedRegularFile(abs, { rootReal }));
    return { exists: true, originalBuffer: await handle.readFile() };
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

export async function applyUnifiedPatch({ root, diff, dryRun = false }) {
  const resolvedRoot = path.resolve(String(root || ''));
  let rootReal;
  try {
    rootReal = await fs.realpath(resolvedRoot);
  } catch {
    throw createProtocolError('INVALID_ARGUMENTS', `工作区不存在：${resolvedRoot}`);
  }
  const rootKey = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  return serializePatchRoot(rootKey, () => applyUnifiedPatchUnlocked({ diff, dryRun, resolvedRoot, rootReal }));
}

async function applyUnifiedPatchUnlocked({ diff, dryRun, resolvedRoot, rootReal }) {
  const files = parseUnifiedDiff(diff);
  const results = [];
  const writes = [];
  for (const filePatch of files) {
    const rel = filePatch.newPath || filePatch.oldPath;
    const abs = await resolvePatchTarget(rootReal, rel);
    const { exists, originalBuffer } = await readPatchTarget(abs, rootReal, rel);
    if (!exists && filePatch.oldPath) {
      throw createProtocolError('PATCH_CONFLICT', `补丁目标文件不存在：${rel}`);
    }
    if (exists && !filePatch.oldPath) {
      throw createProtocolError('PATCH_CONFLICT', `补丁目标文件已存在：${rel}`);
    }
    if (exists && (looksBinary(originalBuffer) || !isValidUtf8(originalBuffer))) {
      throw createProtocolError('INVALID_ARGUMENTS', `二进制或非 UTF-8 文件不支持应用补丁：${rel}`);
    }
    const bom = exists && hasUtf8Bom(originalBuffer);
    const original = exists
      ? (bom ? originalBuffer.subarray(UTF8_BOM.length) : originalBuffer).toString('utf8')
      : '';
    const nextText = applyHunksToText(original, filePatch.hunks);
    const nextBuffer = bom
      ? Buffer.concat([UTF8_BOM, Buffer.from(nextText, 'utf8')])
      : Buffer.from(nextText, 'utf8');
    if (nextBuffer.length > MAX_FILE_BYTES) {
      throw createProtocolError('INVALID_ARGUMENTS', `补丁结果超过单文件 ${MAX_FILE_BYTES / 1024 / 1024} MB 上限：${rel}`);
    }
    const added = filePatch.hunks.reduce((sum, h) => sum + h.lines.filter((l) => l.type === '+').length, 0);
    const removed = filePatch.hunks.reduce((sum, h) => sum + h.lines.filter((l) => l.type === '-').length, 0);
    const previewLines = [];
    for (const h of filePatch.hunks.slice(0, 6)) {
      for (const l of h.lines.slice(0, 12)) {
        if (l.type !== ' ') previewLines.push(`${l.type}${l.text}`.slice(0, 160));
        if (previewLines.length >= 30) break;
      }
      if (previewLines.length >= 30) break;
    }
    results.push({
      file: rel, created: !exists, changed: original !== nextText, hunks: filePatch.hunks.length,
      added, removed, sha256: crypto.createHash('sha256').update(nextBuffer).digest('hex'),
      preview: previewLines.slice(0, 30),
    });
    writes.push({ abs, rel, nextBuffer, originalBuffer, exists });
  }
  if (!dryRun) {
    const applied = [];
    try {
      for (const item of writes) {
        await serializeFileMutation(item.abs, async () => {
          // Re-check path containment and original content right before each
          // write: a symlink swap, write_file or another process may have
          // changed the target since the planning phase.
          await resolvePatchTarget(rootReal, item.rel);
          const current = await readPatchTarget(item.abs, rootReal, item.rel);
          if (!item.exists && current.exists) {
            throw createProtocolError('PATCH_CONFLICT', `补丁目标文件在应用前已被创建：${item.rel}`, 409);
          }
          if (item.exists && (!current.exists || !current.originalBuffer.equals(item.originalBuffer))) {
            throw createProtocolError('PATCH_CONFLICT', `补丁目标文件在应用前已被修改：${item.rel}`, 409);
          }
          await writeFileAtomic(item.abs, item.nextBuffer);
        });
        applied.push(item);
      }
    } catch (err) {
      // Multi-file patches are all-or-nothing: restore files already written,
      // but never overwrite a file another writer changed after our write.
      const rollbackSkipped = [];
      for (const item of applied.reverse()) {
        try {
          await serializeFileMutation(item.abs, async () => {
            let current;
            try { current = await fs.readFile(item.abs); } catch (readErr) {
              if (readErr?.code === 'ENOENT') current = null;
              else throw readErr;
            }
            if (!current || !current.equals(item.nextBuffer)) { rollbackSkipped.push(item.rel); return; }
            if (item.exists) await writeFileAtomic(item.abs, item.originalBuffer);
            else await fs.rm(item.abs, { force: true });
          });
        } catch {
          // Best-effort rollback; surface the original failure below.
        }
      }
      if (rollbackSkipped.length) {
        err.message = `${err.message}；以下文件已被并发修改，未回滚：${rollbackSkipped.join('、')}`;
        err.rollbackSkipped = rollbackSkipped;
      }
      throw err;
    }
  }
  return { ok: true, dryRun: Boolean(dryRun), root: resolvedRoot, files: results };
}
