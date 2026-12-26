import { ERROR_CODES } from './protocol.js';

function splitPath(pathname) {
  return String(pathname || '').split('/').filter(Boolean);
}

function compilePattern(pattern) {
  const segments = splitPath(pattern);
  const starIndex = segments.indexOf('*');
  if (starIndex !== -1 && starIndex !== segments.length - 1) return () => null;
  const fixedLength = starIndex === -1 ? segments.length : starIndex;
  return (parts) => {
    if (starIndex === -1 ? parts.length !== fixedLength : parts.length < fixedLength) return null;
    const params = {};
    for (let i = 0; i < fixedLength; i += 1) {
      const seg = segments[i];
      if (seg.startsWith(':')) {
        try {
          params[seg.slice(1)] = decodeURIComponent(parts[i]);
        } catch {
          return null;
        }
      } else if (seg !== parts[i]) {
        return null;
      }
    }
    if (starIndex !== -1) {
      try {
        params['*'] = parts.slice(starIndex).map(decodeURIComponent).join('/');
      } catch {
        return null;
      }
    }
    return params;
  };
}

/**
 * Minimal, dependency-free route table.
 * Routes: { method, path, handler(ctx), auth? }.
 * ctx passed to handler: { params, query, body, url, req, res, ...mountContext }.
 * Handlers may return plain data (200) or { status, data }. Errors map to
 * { error, code, details? } via sendJson to stay compatible with existing API clients.
 */
export function createRouteTable(routes = []) {
  const compiled = routes.map((route) => ({
    ...route,
    method: String(route.method).toUpperCase(),
    match: compilePattern(route.path),
  }));

  function findByPath(pathname) {
    const parts = splitPath(pathname);
    return compiled.map((route) => ({ route, params: route.match(parts) })).filter((entry) => entry.params !== null);
  }

  return {
    routes: compiled,
    match(method, pathname) {
      const candidates = findByPath(pathname);
      const upper = String(method || '').toUpperCase();
      for (const candidate of candidates) {
        if (candidate.route.method === upper) return candidate;
      }
      for (const candidate of candidates) {
        if (candidate.route.method === '*') return candidate;
      }
      return null;
    },
    async handle(context) {
      const { pathname, method, url, req, res, readJsonBody, sendJson } = context;
      const candidates = findByPath(pathname);
      if (!candidates.length) return false;
      const upper = String(method || '').toUpperCase();
      const matched = candidates.find((entry) => entry.route.method === upper)
        || candidates.find((entry) => entry.route.method === '*');
      if (!matched) {
        const allowed = [...new Set(candidates.map((entry) => entry.route.method).filter((method) => method !== '*'))].sort().join(', ');
        sendJson(res, 405, { error: ERROR_CODES.METHOD_NOT_ALLOWED.message, code: 'METHOD_NOT_ALLOWED', allowed });
        return true;
      }
      try {
        const needsBody = upper !== 'GET' && upper !== 'HEAD' && upper !== 'DELETE';
        const body = needsBody && !matched.route.raw ? await readJsonBody(req, matched.route.bodyLimit) : {};
        const result = await matched.route.handler({
          ...context,
          params: matched.params,
          query: url?.searchParams || new URLSearchParams(),
          body: body && typeof body === 'object' ? body : {},
        });
        if (res.writableEnded) return true;
        if (matched.route.manual || matched.route.raw) return true;
        const isEnvelope = result && typeof result === 'object'
          && Object.prototype.hasOwnProperty.call(result, 'status')
          && Object.prototype.hasOwnProperty.call(result, 'data');
        sendJson(res, isEnvelope ? result.status : 200, isEnvelope ? result.data : result);
      } catch (error) {
        if (res.writableEnded) return true;
        const status = Number(error?.status) || 500;
        const payload = { error: error?.message || '请求处理失败' };
        if (error?.code) payload.code = error.code;
        if (error?.details !== undefined) payload.details = error.details;
        sendJson(res, status, payload);
      }
      return true;
    },
  };
}
