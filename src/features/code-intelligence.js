import { resolveWorkingDirectory } from '../shell.js';
import {
  buildCodeIndex, codeOutline, searchSymbols, findReferences, computeImpact, searchCode, indexSummary,
} from '../capabilities/code-index.js';
import { findRelatedTests, diagnoseFailure, detectChangedFiles } from '../capabilities/test-impact.js';

function rootFrom(input, defaultCwd) {
  return resolveWorkingDirectory(typeof input?.path === 'string' ? input.path : '', defaultCwd);
}

function queryRoot(query, defaultCwd) {
  return resolveWorkingDirectory(query.get('path') || '', defaultCwd);
}

export const routes = [
  {
    method: 'GET', path: '/api/code-index/summary',
    handler: ({ query, defaultCwd }) => indexSummary(queryRoot(query, defaultCwd)),
  },
  {
    method: 'GET', path: '/api/code-index/outline',
    handler: ({ query, defaultCwd }) => {
      const root = queryRoot(query, defaultCwd);
      buildCodeIndex(root);
      return codeOutline(root, query.get('file') || '');
    },
  },
  {
    method: 'GET', path: '/api/code-index/symbols',
    handler: ({ query, defaultCwd }) => {
      const root = queryRoot(query, defaultCwd);
      const limitRaw = query.get('limit');
      return searchSymbols(root, query.get('query') || query.get('q') || '', {
        kind: query.get('kind') || '',
        limit: limitRaw ? Number(limitRaw) : 40,
      });
    },
  },
  {
    method: 'GET', path: '/api/code-index/references',
    handler: ({ query, defaultCwd }) => {
      const root = queryRoot(query, defaultCwd);
      const limitRaw = query.get('limit');
      return findReferences(root, query.get('symbol') || '', { limit: limitRaw ? Number(limitRaw) : 80 });
    },
  },
  {
    method: 'GET', path: '/api/code-index/impact',
    handler: ({ query, defaultCwd }) => {
      const root = queryRoot(query, defaultCwd);
      const depthRaw = query.get('depth');
      return computeImpact(root, {
        file: query.get('file') || '',
        symbol: query.get('symbol') || '',
        depth: depthRaw ? Number(depthRaw) : 2,
      });
    },
  },
  {
    method: 'GET', path: '/api/code-index/search',
    handler: ({ query, defaultCwd }) => {
      const root = queryRoot(query, defaultCwd);
      const limitRaw = query.get('limit');
      return searchCode(root, query.get('q') || query.get('query') || '', { limit: limitRaw ? Number(limitRaw) : 20 });
    },
  },
  {
    method: 'POST', path: '/api/test-impact',
    handler: ({ body, defaultCwd }) => {
      const root = rootFrom(body, defaultCwd);
      const files = Array.isArray(body?.changedFiles) ? body.changedFiles : Array.isArray(body?.files) ? body.files : [];
      return findRelatedTests(root, files, { maxTests: Number(body?.maxTests) || 25 });
    },
  },
  {
    method: 'POST', path: '/api/diagnose-failure',
    handler: ({ body, defaultCwd }) => {
      const root = rootFrom(body, defaultCwd);
      const changedFiles = Array.isArray(body?.changedFiles) ? body.changedFiles : detectChangedFiles(root);
      return diagnoseFailure({
        root,
        output: typeof body?.output === 'string' ? body.output : '',
        changedFiles,
        maxAttempts: body?.maxAttempts,
      });
    },
  },
];

export function start() {
  return () => {};
}
