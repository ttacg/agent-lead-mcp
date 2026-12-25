import fs from 'node:fs';

// Only consume complete JSONL records. A busy task may outrun the preview;
// keep its log intact and explicitly flag omitted progress.
function progress(file, offset) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (offset > size) offset = 0;
    const start = Math.max(offset, size - 65536);
    const buf = Buffer.alloc(size - start);
    const bytes = fs.readSync(fd, buf, 0, buf.length, start);
    const end = buf.subarray(0, bytes).lastIndexOf(10) + 1;
    if (!end) return { offset };
    const lines = buf.toString('utf8', 0, end).split('\n');
    let truncated = start !== offset;
    if (truncated) lines.shift();
    let text = '';
    const tools = [];
    for (const line of lines) {
      if (!line) continue;
      let event;
      try { event = JSON.parse(line); } catch { truncated = true; continue; }
      if (event.type === 'assistant_text') text += event.text;
      if (event.type === 'thought' && !text.endsWith(event.text)) text += event.text;
      if (event.type === 'tool_call' || event.type === 'tool_result') {
        tools.push({ title: event.title?.slice(0, 120), status: event.status || 'in_progress',
          ...(event.status === 'failed' ? { error: event.outputPreview } : {}) });
      }
    }
    return {
      offset: start + end,
      ...(text && { progressText: text.slice(-1500) }),
      ...(tools.length && { tools: tools.slice(-6) }),
      ...((truncated || text.length > 1500 || tools.length > 6) && { progressTruncated: true }),
    };
  } finally { fs.closeSync(fd); }
}

export function receipt(detail, store, previous, full = false) {
  const { taskId, executor, sessionId, status, cancellation, error, logPath, eventCount } = detail;
  if (status === 'error') return detail;
  const identity = { taskId, executor, sessionId, status, cancellation, error: error || undefined };
  const key = executor + '/' + taskId + '/';
  if (status !== 'running') {
    // A recovered snapshot can precede the authoritative result.
    const cursor = key + status + ('responseText' in detail ? '/result' : '/snapshot');
    if (full) return { ...detail, cursor };
    if (previous === cursor) return { ...identity, cursor, unchanged: true };
    const { latestThought, promptPreview, toolCallSummary, ...result } = detail;
    if (toolCallSummary) {
      const { recentCalls, ...summary } = toolCallSummary;
      result.toolCallSummary = summary;
    }
    return { ...result, cursor };
  }

  const prefix = key + 'running/';
  const pos = previous?.startsWith(prefix) ? Number(previous.slice(prefix.length).split('/')[0]) : 0;
  let delta;
  try {
    delta = progress(store.taskLogPath(taskId), Number.isSafeInteger(pos) && pos >= 0 ? pos : 0);
  } catch (err) {
    delta = { offset: 0, progressError: err.message };
  }
  const { offset, ...changes } = delta;
  const cursor = prefix + offset + '/' + (cancellation?.state || '');
  if (full) return { ...detail, cursor };
  if (previous === cursor && !changes.progressError) return { ...identity, cursor, unchanged: true };
  const initial = !previous?.startsWith(prefix);
  return {
    ...identity, cursor, eventCount, logPath, ...changes,
    ...(initial && { cwd: detail.cwd, sandbox: detail.sandbox, model: detail.model, worktree: detail.worktree }),
    ...(detail.usage && { usage: detail.usage }),
    ...(detail.toolCallSummary?.failed && { failedToolCount: detail.toolCallSummary.failed }),
  };
}
