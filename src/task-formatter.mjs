const MAX_INLINE_RESPONSE_CHARS = 32_000;
const MAX_RUNNING_RESPONSE_CHARS = 1500;
const MAX_BUFFER_CHARS = 512_000;
const MAX_TOOL_CALLS = 500;

/** 两类回复共用预算。超限时保留各自首尾，留出余量避免逐块复制整个缓冲区。 */
export function appendResponse(task, text, final = false) {
  const chunks = final ? task.finalAssistantChunks : task.assistantChunks;
  task.responseChars += text.length + (final && chunks.length ? 2 : 0);
  chunks.push(text);
  if (task.responseChars <= MAX_BUFFER_CHARS) return;
  task.responseBufferTruncated = true;
  task.responseChars = 0;
  for (const parts of [task.assistantChunks, task.finalAssistantChunks]) {
    if (!parts.length) continue;
    const value = parts.join(parts === task.finalAssistantChunks ? '\n\n' : '');
    const edge = MAX_BUFFER_CHARS / 5;
    const kept = value.length > edge * 2 ? value.slice(0, edge) + value.slice(-edge) : value;
    parts.length = 0;
    parts.push(kept);
    task.responseChars += kept.length;
  }
}

const isDelegation = title => title.includes('collab_delegate') || title.includes('codex');

/** 仅保留最近的工具详情，移出窗口的调用仍计入累计统计。 */
export function appendToolCall(task, record) {
  task.toolCallCount++;
  const title = record.title.toLowerCase();
  if (title.includes('read_image') || title.includes('screenshot') ||
      title.includes('windows_computer_use_snapshot') || title === 'imageview') task.imageCalls++;
  task.toolCalls.set(record.toolCallId, record);
  task.toolOrder.push(record.toolCallId);
  if (task.toolOrder.length > MAX_TOOL_CALLS) {
    const id = task.toolOrder.shift();
    const old = task.toolCalls.get(id);
    if (old.status === 'failed') task.evictedFailures++;
    if (isDelegation(old.title)) task.evictedDelegations++;
    if (!task.toolOrder.includes(id)) task.toolCalls.delete(id);
  }
}

/** 截断过长字符串并保留首尾关键信息 */
function truncateText(text, maxChars) {
  if (typeof text !== 'string' || text.length <= maxChars) return text || '';
  const head = Math.floor(maxChars * 0.7);
  const tail = Math.max(200, maxChars - head - 80);
  return (
    text.slice(0, head) +
    `\n\n... [已截断 ${text.length - head - tail} 字符，完整内容请查看任务日志] ...\n\n` +
    text.slice(-tail)
  );
}

/** 构造工具调用输入摘要，控制体积且保留关键命令/文件路径 */
export function summarizeToolInput(rawInput) {
  if (rawInput === undefined || rawInput === null) return '';
  if (typeof rawInput === 'string') return rawInput.slice(0, 240);
  if (typeof rawInput === 'object') {
    const keys = [
      'command', 'path', 'file_path', 'mode', 'goal', 'cwd', 'pattern', 'query', 'skill',
      'action', 'title', 'name', 'text', 'target', 'nativeWindowHandle', 'elementId',
    ];
    const parts = [];
    for (const key of keys) {
      if (rawInput[key] !== undefined && rawInput[key] !== '') {
        const val = typeof rawInput[key] === 'string' ? rawInput[key] : JSON.stringify(rawInput[key]);
        parts.push(`${key}=${val.slice(0, 140)}`);
      }
    }
    if (parts.length) return parts.join(', ').slice(0, 260);
    return JSON.stringify(rawInput).slice(0, 240);
  }
  return String(rawInput).slice(0, 240);
}

/** 任务摘要仅在指定上下文时公开文件指纹。 */
export function formatTaskBrief(task, executor) {
  const duration =
    task.status === 'running'
      ? Number(((Date.now() - task.startedMs) / 1000).toFixed(2))
      : task.durationSeconds;
  const lastToolId = task.toolOrder.at(-1);
  const lastTool = lastToolId ? task.toolCalls.get(lastToolId) : null;
  return {
    taskId: task.taskId,
    ...(task.cancellation ? { cancellation: task.cancellation } : {}),
    executor,
    ...task.metadata,
    desktop: task.desktop,
    sessionId: task.sessionId,
    cwd: task.cwd,
    baseCwd: task.baseCwd || task.cwd,
    lockMode: task.lockMode || 'write',
    ...(executor === 'codex' && task.sandbox ? { sandbox: task.sandbox } : {}),
    isolation: task.isolation || 'none',
    ...(task.contextFiles.length ? { contextFiles: task.contextFiles } : {}),
    ...(task.worktree ? { worktree: task.worktree } : {}),
    model: task.model,
    reasoningEffort: task.reasoningEffort,
    status: task.status,
    stopReason: task.stopReason,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
    durationSeconds: duration,
    eventCount: task.eventCount,
    toolCallCount: task.toolCallCount,
    lastTool: lastTool ? { title: lastTool.title, status: lastTool.status } : null,
    promptPreview: task.promptPreview,
    error: task.error,
    logPath: task.logPath,
  };
}

/** 详情与摘要共用相同的上下文审计字段。 */
export function formatTaskDetail(task, executor, session) {
  const isRunning = task.status === 'running';
  const rawFinal = !isRunning && task.finalAssistantChunks?.length
    ? task.finalAssistantChunks.join('\n\n')
    : task.assistantChunks.join('');
  const responseText = isRunning
    ? (rawFinal.length <= MAX_RUNNING_RESPONSE_CHARS
        ? rawFinal
        : `... [运行中仅预览末尾 ${MAX_RUNNING_RESPONSE_CHARS} 字符] ...\n\n${rawFinal.slice(-MAX_RUNNING_RESPONSE_CHARS)}`)
    : truncateText(rawFinal, MAX_INLINE_RESPONSE_CHARS);
  const responseTruncated = isRunning
    ? rawFinal.length > MAX_RUNNING_RESPONSE_CHARS
    : rawFinal.length > MAX_INLINE_RESPONSE_CHARS || Boolean(task.responseBufferTruncated);

  const toolCalls = task.toolOrder.map((id) => {
    const c = task.toolCalls.get(id);
    return {
      title: c.title,
      kind: c.kind,
      status: c.status,
      input: c.inputPreview.slice(0, 160),
      ...(c.status === 'failed' && c.outputPreview ? { errorOutput: c.outputPreview } : {}),
    };
  });

  const codexDelegations = executor === 'dsh'
    ? toolCalls.filter((t) => isDelegation(t.title))
    : [];
  const failedCalls = toolCalls.filter((t) => t.status === 'failed');
  const editedFiles = [...(task.editedFiles || [])];
  const recentLimit = isRunning ? 6 : 10;

  const durationSeconds = isRunning
    ? Number(((Date.now() - task.startedMs) / 1000).toFixed(2))
    : task.durationSeconds;

  return {
    taskId: task.taskId,
    ...(task.cancellation ? { cancellation: task.cancellation } : {}),
    executor,
    ...task.metadata,
    desktop: task.desktop,
    sessionId: task.sessionId,
    cwd: task.cwd,
    baseCwd: task.baseCwd || task.cwd,
    lockMode: task.lockMode || 'write',
    ...(executor === 'codex' && task.sandbox ? { sandbox: task.sandbox } : {}),
    isolation: task.isolation || 'none',
    ...(task.contextFiles.length ? { contextFiles: task.contextFiles } : {}),
    ...(task.worktree ? { worktree: task.worktree } : {}),
    model: task.model,
    reasoningEffort: task.reasoningEffort,
    status: task.status,
    stopReason: task.stopReason,
    error: task.error,
    ...(task.finalizeErrors?.length ? { finalizeErrors: task.finalizeErrors } : {}),
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
    durationSeconds,
    eventCount: task.eventCount,
    usage: task.usage,
    sessionHealth: session ? {
      completedTasks: session.completedTasks || 0,
      imageInteractions: session.imageInteractions || 0,
      lastUsage: session.lastUsage || task.usage || null,
    } : null,
    promptPreview: task.promptPreview,
    responseText,
    responseTruncated,
    ...(task.thoughtTail ? { latestThought: task.thoughtTail.slice(-400) } : {}),
    toolCallSummary: {
      total: task.toolCallCount,
      failed: task.evictedFailures + failedCalls.length,
      ...(executor === 'dsh' ? { codexDelegations: task.evictedDelegations + codexDelegations.length } : {}),
      ...(editedFiles.length ? { editedFiles: editedFiles.slice(0, 50) } : {}),
      ...(failedCalls.length ? { failedCalls: failedCalls.slice(-10) } : {}),
      recentCalls: toolCalls.slice(-recentLimit),
    },
    logPath: task.logPath,
    ...(isRunning
      ? {
          nextActionHint:
            `任务仍在后台执行。可调用 orch_tasks_wait 查询进度，或调用 ${executor}_task_control(action=cancel) 取消。`,
        }
      : {}),
  };
}
