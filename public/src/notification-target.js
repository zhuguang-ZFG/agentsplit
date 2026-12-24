/**
 * Parse a GitHub notification URL into an in-app target when it points to a
 * concrete Pull Request or Issue. Returns null for commits, discussions,
 * releases, foreign hosts or malformed numbers so callers can fall back to
 * opening the external browser.
 */
export function parseGithubNotificationTarget(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  let match;
  if (parsed.hostname.toLowerCase() === 'github.com') {
    match = /^\/([^/]+)\/([^/]+)\/(pull|issues)\/(\d+)(?:\/|$)/.exec(parsed.pathname);
    if (!match) return null;
    const [, owner, repo, segment, rawNumber] = match;
    const number = Number(rawNumber);
    if (!Number.isSafeInteger(number) || number <= 0) return null;
    return {
      kind: segment === 'pull' ? 'pr' : 'issue',
      number,
      owner,
      repo,
      fullName: `${owner}/${repo}`,
      url: `https://github.com/${owner}/${repo}/${segment}/${number}`,
    };
  }
  if (parsed.hostname.toLowerCase() === 'api.github.com') {
    match = /^\/repos\/([^/]+)\/([^/]+)\/(pulls|issues)\/(\d+)$/.exec(parsed.pathname);
    if (!match) return null;
    const [, owner, repo, segment, rawNumber] = match;
    const number = Number(rawNumber);
    if (!Number.isSafeInteger(number) || number <= 0) return null;
    const kind = segment === 'pulls' ? 'pr' : 'issue';
    return {
      kind,
      number,
      owner,
      repo,
      fullName: `${owner}/${repo}`,
      url: `https://github.com/${owner}/${repo}/${kind === 'pr' ? 'pull' : 'issues'}/${number}`,
    };
  }
  return null;
}

/**
 * Pick the local project path whose GitHub fullName matches targetFullName.
 * candidates is an ordered list of { path, fullName }; order expresses
 * preference (e.g. current project first).
 */
export function pickLocalProjectForRepo(targetFullName, candidates) {
  const wanted = String(targetFullName || '').trim().toLowerCase();
  if (!wanted) return null;
  if (!Array.isArray(candidates)) return null;
  const hit = candidates.find(
    (entry) => entry && entry.path && String(entry.fullName || '').trim().toLowerCase() === wanted,
  );
  return hit ? hit.path : null;
}
