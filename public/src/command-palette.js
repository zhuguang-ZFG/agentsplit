/**
 * Pure fuzzy matching/filtering for the command palette.
 * Every whitespace-separated token must match at least one weighted field;
 * exact substring matches rank above subsequence matches.
 */
const FIELD_WEIGHTS = [
  ['title', 4],
  ['hint', 1.6],
  ['keywords', 1.4],
];

function fuzzyScore(text, token) {
  const hay = String(text ?? '').toLowerCase();
  const needle = String(token ?? '').toLowerCase();
  if (!needle) return 0;
  const index = hay.indexOf(needle);
  if (index !== -1) {
    const boundary = index === 0 || /[\s\-_/.:]/.test(hay[index - 1]) ? 2 : 1;
    const density = 1 + (needle.length / Math.max(hay.length, 1)) * 0.5;
    return (10 + boundary * 2 - Math.min(index, 20) * 0.05) * density;
  }
  let needlePos = 0;
  let lastIndex = -2;
  let streak = 0;
  let score = 0;
  for (let i = 0; i < hay.length && needlePos < needle.length; i += 1) {
    if (hay[i] !== needle[needlePos]) continue;
    if (i === lastIndex + 1) {
      streak += 1;
      score += 2 + streak;
    } else {
      streak = 0;
      score += 1;
    }
    lastIndex = i;
    needlePos += 1;
  }
  if (needlePos < needle.length) return 0;
  return 2 + score * 0.4 - Math.min(Math.max(0, lastIndex - needle.length + 1), 30) * 0.01;
}

export function fuzzyMatchScore(text, query) {
  return fuzzyScore(text, query);
}

export function filterCommandPalette(items, query, limit = 30) {
  const list = Array.isArray(items) ? items : [];
  const max = Math.max(1, Math.trunc(Number(limit) || 30));
  const tokens = String(query ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (!tokens.length) return list.slice(0, max);
  const scored = [];
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index] || {};
    let total = 0;
    let matchedAll = true;
    for (const token of tokens) {
      let best = 0;
      for (const [field, weight] of FIELD_WEIGHTS) {
        const score = fuzzyScore(item[field] || '', token);
        if (score > 0) best = Math.max(best, score * weight);
      }
      if (!best) {
        matchedAll = false;
        break;
      }
      total += best;
    }
    if (matchedAll) scored.push({ item, index, score: total });
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, max).map((entry) => entry.item);
}
