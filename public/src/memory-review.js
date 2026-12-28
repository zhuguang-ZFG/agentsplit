// The server owns the draft. Only send its version and the user's decision.
export function candidateHtml(entry, esc) {
  const candidate = entry.verification?.candidate;
  if (!candidate) return '';
  return `<details class="mc-candidate"><summary>候选知识笔记 · 展开审核</summary>
    <code>${esc(candidate.relPath)}</code><pre style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(candidate.content)}</pre>
    <button type="button" class="btn btn-primary" data-mc-review="publish" data-id="${esc(entry.id)}">确认入库</button>
    <button type="button" class="btn" data-mc-review="dismiss" data-id="${esc(entry.id)}">忽略并保留记忆</button>
  </details>`;
}

export async function reviewCandidate(button, entries, projectPath, { apiFetch, showToast, setError, loadMemories, modal }) {
  const entry = entries.find((item) => item.id === button.dataset.id);
  const candidate = entry?.verification?.candidate;
  if (!candidate) return;
  button.disabled = true;
  setError('');
  try {
    const action = button.dataset.mcReview;
    await apiFetch(`/api/memory/entries/${encodeURIComponent(entry.id)}/review`, {
      method: 'POST', body: { projectPath, revision: candidate.revision, action }, timeoutMs: 15000,
    });
    if (!modal.isConnected) return;
    showToast?.({ tone: 'success', title: action === 'publish' ? '已保存知识笔记' : '已忽略候选笔记' });
    await loadMemories();
  } catch (error) {
    if (modal.isConnected) setError(error?.message || '审核失败，请刷新后重试');
  } finally {
    button.disabled = false;
  }
}
