// Capability profiles for MCP sessions: narrow the tool surface per agent role
// instead of exposing all tools in every session.

const CORE_TOOLS = [
  'list_panes', 'read_pane', 'send_input', 'wait_for_pane',
  'search_project', 'list_project_files', 'read_file', 'write_file',
  'run_script', 'list_scripts', 'remote_workspaces', 'remote_exec', 'remote_probe', 'remote_job', 'remote_sync', 'remote_worker', 'remote_fetch', 'code_intelligence', 'reflect', 'agent_collab', 'agent_metrics', 'model_route', 'git_status', 'git_diff', 'git_log', 'git_commit',
  'verify', 'apply_patch', 'remember', 'recall', 'recall_sessions', 'knowledge_search', 'knowledge_read', 'repo_map', 'get_diagnostics',
];

export const PROFILES = {
  core: {
    description: 'Minimal day-to-day coding and pane control toolset.',
    tools: CORE_TOOLS,
  },
  executor: {
    extends: 'core',
    description: 'Implementation role: edit, verify, report and escalate; fewer orchestration controls.',
    tools: [...CORE_TOOLS, 'list_tasks', 'update_task', 'task_monitor', 'report_step_result', 'ask_orchestrator', 'get_run_context', 'append_run_context', 'review_diff'],
  },
  planner: {
    extends: 'core',
    description: 'Planning & orchestration role: inspect, plan, dispatch and coordinate runs.',
    tools: [...CORE_TOOLS, 'probe_agents', 'list_tasks', 'create_task', 'update_task', 'preview_dispatch', 'dispatch_tasks', 'task_monitor', 'create_goal', 'plan_goal', 'approve_plan', 'start_run', 'run_status', 'pause_run', 'resume_run', 'cancel_run', 'replan_run', 'list_decisions', 'review_diff'],
  },
  reviewer: {
    description: 'Read-oriented review role: inspect diffs and record review findings.',
    readOnly: true,
    tools: ['list_panes', 'read_pane', 'search_project', 'list_project_files', 'read_file', 'git_status', 'git_diff', 'git_log', 'git_branches', 'verify', 'get_diagnostics', 'code_intelligence', 'review_diff', 'record_task_review', 'list_task_findings', 'recall', 'recall_sessions', 'knowledge_search', 'knowledge_read', 'list_checkpoints'],
  },
  full: {
    description: 'All AgentSplit tools (default; preserves legacy behaviour).',
    tools: 'all',
  },
};

// Unknown non-empty profile names must fail closed instead of silently
// expanding to the full tool surface (for example after a typo in
// AGENTSPLIT_MCP_PROFILE).
const UNKNOWN_PROFILE = Object.freeze({
  description: 'Unknown tool profile (fail-closed): no tools are allowed.',
  tools: [],
});

export function normalizeProfileName(name) {
  const value = String(name || '').trim().toLowerCase();
  if (!value) return 'full';
  return PROFILES[value] ? value : 'unknown';
}

export function resolveProfile(name) {
  return PROFILES[normalizeProfileName(name)] || UNKNOWN_PROFILE;
}

export function profileToolSet(name, availableNames) {
  const profile = resolveProfile(name);
  if (profile.tools === 'all') return null;
  const available = new Set(availableNames || []);
  const collect = (p) => {
    const base = p.extends && PROFILES[p.extends] ? collect(PROFILES[p.extends]) : [];
    return new Set([...base, ...(Array.isArray(p.tools) ? p.tools : [])]);
  };
  const wanted = collect(profile);
  return new Set([...wanted].filter((tool) => available.has(tool)));
}

export function filterToolsForProfile(tools, profileName) {
  const normalized = normalizeProfileName(profileName);
  if (normalized === 'full') return tools;
  const allowed = profileToolSet(normalized, tools.map((tool) => tool.name));
  return tools.filter((tool) => allowed.has(tool.name));
}

function collectProfileTools(profile) {
  if (!profile || profile.tools === 'all') return null;
  const inherited = profile.extends && PROFILES[profile.extends] ? collectProfileTools(PROFILES[profile.extends]) : null;
  return new Set([...(inherited ? [...inherited] : []), ...(Array.isArray(profile.tools) ? profile.tools : [])]);
}

export function isToolAllowedForProfile(toolName, profileName) {
  const profile = resolveProfile(profileName);
  const set = collectProfileTools(profile);
  return !set || set.has(toolName);
}

export function profileHintLines(profileName) {
  const normalized = normalizeProfileName(profileName);
  if (normalized === 'full') return [];
  if (normalized === 'unknown') {
    const raw = String(profileName || '').trim().slice(0, 60);
    return [`Unknown tool profile "${raw}" (fail-closed): no tools are available. Use one of: ${Object.keys(PROFILES).join(', ')}.`];
  }
  return [
    `Active tool profile: ${normalized} (${PROFILES[normalized].description}) Only tools returned by tools/list are available in this session.`,
    normalized === 'reviewer'
      ? 'As a reviewer, stay read-only on files, run verify to check claims, and record conclusions with record_task_review.'
      : 'After editing code, call verify on the touched project paths to get structured check results; remember project conventions with remember and recall them in later tasks.',
  ];
}
