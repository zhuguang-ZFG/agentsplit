export const GITHUB_RECOMMENDATION_PRESETS = Object.freeze([
  {
    id: 'ai-workflows',
    label: 'AI 工作流',
    query: 'ai workflow stars:>1000 archived:false',
    sort: 'stars',
    hint: '高星 AI 工作流 / 自动化项目（≥1000 stars）',
  },
  {
    id: 'coding-agents',
    label: 'Coding Agent',
    query: 'coding agent stars:>500 archived:false',
    sort: 'stars',
    hint: '高星终端 Coding Agent 与开发助手（≥500 stars）',
  },
  {
    id: 'claude-code',
    label: 'Claude Code',
    query: '"claude code" stars:>500 archived:false',
    sort: 'stars',
    hint: 'Claude Code 生态、工作流与技能扩展（≥500 stars）',
  },
  {
    id: 'mcp-servers',
    label: 'MCP 服务',
    query: 'mcp server stars:>500 archived:false',
    sort: 'stars',
    hint: '高星 MCP Server 与工具集成（≥500 stars）',
  },
  {
    id: 'starter-templates',
    label: 'Starter 模板',
    query: 'starter template stars:>2000 archived:false',
    sort: 'stars',
    hint: '高星项目脚手架与 Starter 模板（≥2000 stars）',
  },
]);

export const GITHUB_REPO_SORTS = Object.freeze([
  { id: '', label: '最佳匹配' },
  { id: 'stars', label: '★ 星标最多' },
  { id: 'updated', label: '最近更新' },
]);

export function normalizeGithubRepoSort(value) {
  const text = String(value ?? '').trim();
  return text === 'stars' || text === 'updated' ? text : '';
}
