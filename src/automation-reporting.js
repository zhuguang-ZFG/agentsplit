export function summarizeResult(result) {
  if (result === undefined || result === null) return null;
  if (typeof result !== 'object') return { value: String(result).slice(0, 200) };
  const summary = {};
  for (const key of ['id', 'taskId', 'ok', 'exitCode', 'timedOut', 'durationMs', 'status', 'sent', 'deliveries', 'warning']) {
    const value = result[key];
    if (value === undefined) continue;
    if (typeof value === 'string') summary[key] = value.slice(0, 500);
    else if (Array.isArray(value)) summary[key] = value.slice(0, 10).map((item) => (typeof item === 'string' ? item.slice(0, 100) : item));
    else summary[key] = value;
  }
  return Object.keys(summary).length ? summary : { ok: true };
}

export function describeEventSources({ taskWatch = false, fileWatch = false, prWatch = false } = {}) {
  return [
    {
      type: 'task.completed',
      label: '任务完成',
      automatic: taskWatch,
      mode: taskWatch ? 'watch' : 'explicit',
      reason: taskWatch
        ? '内置轮询 task-board.json，检测任务状态迁移到 done'
        : '未启用任务看板轮询；仅接受显式 ingestEvent',
    },
    {
      type: 'project.file.changed',
      label: '工程文件变更',
      automatic: fileWatch,
      mode: fileWatch ? 'watch' : 'explicit',
      reason: fileWatch
        ? '内置 fs.watch 监听规则引用的工程目录，忽略 node_modules/.git 等噪声目录'
        : '未启用文件监听；仅接受显式 ingestEvent',
    },
   {
     type: 'pr.updated',
     label: 'PR 更新',
     automatic: prWatch,
     mode: prWatch ? 'poll' : 'explicit',
     reason: prWatch
       ? '内置轮询注入的 listPullRequests 回调'
       : '未提供 listPullRequests 回调；仅接受显式 ingestEvent',
   },
   { type: 'verify.failed', label: '验证失败', automatic: true, mode: 'hook', reason: '验证接口与自主运行步骤失败时由宿主注入' },
   { type: 'remote.job.failed', label: '远程作业失败', automatic: true, mode: 'hook', reason: '后台远程作业失败、超时或取消时由宿主注入' },
   { type: 'remote.node.unhealthy', label: '远程节点不可用', automatic: true, mode: 'hook', reason: '健康探测失败时由宿主注入（5 分钟去重）' },
   { type: 'ci.failed', label: 'CI 失败', automatic: false, mode: 'explicit', reason: '由外部 webhook / 显式 ingestEvent 注入' },
 ];
}
