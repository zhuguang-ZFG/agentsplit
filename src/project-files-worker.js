import { parentPort, workerData } from 'node:worker_threads';
import { filterRgOutput, searchProjectFiles } from './project-files.js';

try {
  const result =
    workerData.mode === 'rg-filter'
      ? filterRgOutput(workerData.nameOutput, workerData.contentOutput, workerData.options)
      : await searchProjectFiles(workerData.root, workerData.query, {
          useRg: false,
          searchTimeoutMs: 0,
          limit: workerData.limit,
          offset: workerData.offset,
          caseSensitive: workerData.caseSensitive,
          regex: workerData.regex,
          include: workerData.include,
          exclude: workerData.exclude,
          type: workerData.type,
        });
  parentPort.postMessage({ ok: true, result });
} catch (err) {
  parentPort.postMessage({
    ok: false,
    error: {
      message: err?.message || String(err),
      status: err?.status || 500,
      code: err?.code,
    },
  });
}
