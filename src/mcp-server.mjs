#!/usr/bin/env node
import { receipt } from './task-receipt.mjs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import readline from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DshAcpClient } from './acp-client.mjs';
import { DeepSeekOrchestrator } from './orchestrator.mjs';
import { CodexClient } from './codex-client.mjs';
import { prepareOpenCodeIsolationEnv } from './opencode-isolation.mjs';
import { directoriesOverlap, canonicalizeDirectory } from './workspace-lock.mjs';
import { WorktreeManager } from './worktree-manager.mjs';
import {
  PACKAGE_VERSION,
  SERVER_NAME,
  resolveAcpMode,
  resolveOpenCodeBin,
  resolveStateDir,
} from './config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_STATE_DIR = resolveStateDir(process.env, path.resolve(__dirname, '..', '.state'));

const SERVER_INFO = {
  name: SERVER_NAME,
  version: PACKAGE_VERSION,
};

const acpMode = resolveAcpMode(process.env);
const openCode = acpMode === 'opencode';
const prefix = openCode ? 'opencode' : 'dsh';
const enabled = acpMode !== 'none';
const worktrees = new WorktreeManager(path.join(DEFAULT_STATE_DIR, 'worktrees'));
const dsh = enabled ? new DeepSeekOrchestrator({
  stateDir: DEFAULT_STATE_DIR, worktreeManager: worktrees, openCode, executor: prefix,
  ...(openCode ? {
    clientFactory: (hooks) => {
      const executable = resolveOpenCodeBin(process.env);
      const isolation = prepareOpenCodeIsolationEnv({ stateDir: DEFAULT_STATE_DIR, executable });
      return new DshAcpClient({
        executable,
        args: ['acp'],
        label: 'OpenCode ACP',
        env: { ELECTRON_RUN_AS_NODE: null, ...isolation.env },
        ...hooks,
      });
    },
  } : { acpOptions: {} }),
}) : null;
const codexStateDir = path.join(DEFAULT_STATE_DIR, 'codex');
const codex = new DeepSeekOrchestrator({
  stateDir: codexStateDir, lockDir: path.join(DEFAULT_STATE_DIR, 'locks'), worktreeManager: worktrees, executor: 'codex',
  clientFactory: (hooks) => new CodexClient({ stateDir: codexStateDir, ...hooks }),
});

const str = { type: 'string' }, bool = { type: 'boolean' };
const choice = (...values) => ({ ...str, enum: values });
const object = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
function tool(name, description, properties, ...required) {
  return { name, description, inputSchema: object(properties, required) };
}
const wait_seconds = { type: 'number', description: '默认60，最多120，0立即返回' };
const lockWait = { type: 'number', minimum: 0, maximum: 120, default: 0 };
const leases = new Map();
const item = {
  task_id: str, cursor: str,
  ...(enabled ? { executor: choice('codex', prefix) } : {}),
};
function executorTools(prefix) {
  const isCodex = prefix === 'codex';
  const session = {
    cwd: str, session_id: str, reuse_latest: bool, model: str, reasoning_effort: str,
    ...(isCodex ? { sandbox: choice('workspace-write', 'read-only') } : {}),
  };
  return [
    tool(prefix + '_task_run', isCodex
      ? '绝对 cwd 新建或 session_id 续接。并发写用独立 worktree，桌面操作传 desktop。'
      : '绝对 cwd 新建或 session_id 续接。只读侦察可传 access="read"（共享读锁与提示约束，强制只读隔离用 Codex）。并发写用独立 worktree。', {
      ...session, prompt: str, wait_seconds, wait_for_lock_seconds: lockWait, timeout_seconds: { type: 'number' },
      ...(prefix !== 'opencode' ? { desktop: bool } : {}),
      ...(isCodex ? {
        writable_roots: { type: 'array', items: str, maxItems: 8 }, network_access: bool,
        approval_policy: choice('never'), subagents: bool,
        images: { type: 'array', items: str, maxItems: 6 },
        handoff_from: { type: 'array', items: str, maxItems: 4 },
      } : {}),
      ...(!isCodex ? { access: choice('write', 'read') } : {}),
      isolation: choice('none', 'worktree'), context_files: { type: 'array', items: str },
      allow_dirty_base: bool, title: str, ttl_days: { type: 'integer', minimum: 0, maximum: 36500 }, pinned: bool,
    }, 'prompt'),
    tool(prefix + '_task_control', 'cancel 传 task_id，可附 reason。' + (isCodex ? 'steer 传运行中 session_id 和 prompt。' : ''), {
      action: isCodex ? choice('cancel', 'steer') : choice('cancel'), task_id: str, reason: str,
      ...(isCodex ? { session_id: str, prompt: str } : {}),
    }, 'action'),
    tool(prefix + '_session', 'open 传 cwd，close 传 session_id。' + (isCodex ? 'capabilities 需 session_id。' : ''), {
      action: isCodex ? choice('open', 'list', 'close', 'models', 'capabilities') : choice('open', 'list', 'close'), ...session,
    }, 'action'),
  ];
}
const TOOLS = [
  ...executorTools('codex'),
  ...(enabled ? executorTools(prefix) : []),
  tool('orch_tasks_wait', '传 tasks:[{task_id,cursor}]，首次可省 cursor。any 等新终态，all 等全部。full 取详情。', {
    tasks: { type: 'array', minItems: 1, items: object(item, ['task_id']) },
    mode: choice('any', 'all'), wait_seconds, full: bool,
  }, 'tasks'),
  tool('orch_lease', '主控操作前 acquire，结束后 release。工作区需绝对 cwd，释放需 lease_id。list 查看占用。', {
    action: choice('acquire', 'release', 'list'), scope: { ...choice('workspace', 'desktop'), default: 'workspace' },
    cwd: str, mode: { ...choice('read', 'write'), default: 'write' }, lease_id: str, label: str, wait_seconds: lockWait,
  }, 'action'),
  tool('orch_status', '查看会话、任务、共享锁及工作树。', { cwd: str }),
  tool('orch_worktree', 'list 可 inspect。cleanup 传 task_id，force 会丢弃本地文件。cleanup_expired 仅清理安全到期项。', {
    action: choice('list', 'cleanup', 'cleanup_expired'), cwd: str, inspect: bool, task_id: str,
    dry_run: bool, force: bool, delete_branch: bool,
  }, 'action'),
];

/** 向 stdout 发送一条标准 JSON-RPC 2.0 响应 */
function sendJson(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n', 'utf8');
}

function sendResult(id, result) {
  sendJson({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  sendJson({ jsonrpc: '2.0', id, error: err });
}

/** 并发等待多个外部任务（mode: 'any' | 'all'） */
async function waitMultipleTasks({ tasks, full, mode = 'any', waitSeconds = 60 }) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new Error('tasks 必须是非空数组。');
  }
  if (!['any', 'all'].includes(mode)) {
    throw new Error(`非法 mode：${mode}（仅支持 any 或 all）。`);
  }
  let codexSnapLoaded = false;
  let codexSnap = null;
  let dshSnapLoaded = false;
  let dshSnap = null;
  const getCodexSnap = () => {
    if (!codexSnapLoaded) {
      codexSnapLoaded = true;
      try { codexSnap = codex.store.readSnapshot({ maxAgeMs: 250 }) ?? {}; } catch { codexSnap = null; }
    }
    return codexSnap;
  };
  const getDshSnap = () => {
    if (!dshSnapLoaded) {
      dshSnapLoaded = true;
      try { dshSnap = dsh ? dsh.store.readSnapshot({ maxAgeMs: 250 }) ?? {} : null; } catch { dshSnap = null; }
    }
    return dshSnap;
  };

  const normalized = tasks.map((item, idx) => {
    const rawTaskId = item?.task_id ?? item?.taskId;
    if (typeof rawTaskId !== 'string' || !rawTaskId.trim()) {
      throw new Error(`tasks[${idx}].task_id 不能为空。`);
    }
    const taskId = rawTaskId.trim();
    if (item.cursor !== undefined && typeof item.cursor !== 'string') throw new Error('cursor 必须是字符串');

    let exec;
    if (item?.executor !== undefined) {
      exec = item.executor;
      if (exec !== 'codex' && !(dsh && exec === prefix)) {
        throw new Error(`tasks[${idx}].executor 不可用。`);
      }
    } else if (!dsh) {
      exec = 'codex';
    } else if (item.cursor && item.cursor.startsWith(`${prefix}/${taskId}/`)) {
      exec = prefix;
    } else if (item.cursor && item.cursor.startsWith(`codex/${taskId}/`)) {
      exec = 'codex';
    } else if (codex.hasTask(taskId, getCodexSnap())) {
      exec = 'codex';
    } else if (dsh.hasTask(taskId, getDshSnap())) {
      exec = prefix;
    } else {
      exec = 'codex';
    }
    return { executor: exec, taskId, cursor: item.cursor, target: exec === 'codex' ? codex : dsh };
  });

  if (waitSeconds !== undefined && waitSeconds !== null && (typeof waitSeconds !== 'number' || !Number.isFinite(waitSeconds))) {
    throw new Error('wait_seconds 必须是有效数字。');
  }
  const clampedWait = Math.max(0, Math.min(Number(waitSeconds ?? 60), 120));
  const deadline = Date.now() + clampedWait * 1000;

  const fetchAll = async (previous = []) => {
    if (previous.length) codexSnapLoaded = dshSnapLoaded = false;
    return Promise.all(normalized.map(async (item, i) => {
      if (previous[i]?.responseText !== undefined && previous[i].status !== 'running') return previous[i];
      try {
        const detail = await item.target.waitTask({ taskId: item.taskId, waitSeconds: 0, briefRunning: !full,
          snapshot: item.target === codex ? getCodexSnap() : getDshSnap() });
        return { executor: item.executor, taskId: item.taskId, ...detail };
      } catch (err) {
        return {
          executor: item.executor,
          taskId: item.taskId,
          status: 'error',
          error: err?.message || String(err),
        };
      }
    }));
  };

  const isTerminal = (t) => t.status !== 'running' && t.status !== 'error';
  const isSatisfied = (list) => {
    if (list.every((t) => t.status !== 'running')) return true;
    return mode === 'any' && list.some((t, i) =>
      isTerminal(t) && (full || !receipt(t, normalized[i].target.store, normalized[i].cursor).unchanged));
  };

  let snapshots = await fetchAll();
  if (clampedWait > 0 && !isSatisfied(snapshots)) {
    while (Date.now() < deadline) {
      const remainingMs = Math.max(1, deadline - Date.now());
      const runningItems = normalized.filter((_, idx) => snapshots[idx].status === 'running');
      const handles = runningItems
        .map((item) => item.target.getTaskWaitHandle(item.taskId))
        .filter((h) => h && h.task.status === 'running');

      if (handles.length > 0 && handles.length === runningItems.length) {
        let timer;
        try {
          const timeoutPromise = new Promise((resolve) => {
            timer = setTimeout(resolve, remainingMs);
            timer.unref();
          });
          if (mode === 'any') {
            await Promise.race([...handles.map((h) => h.donePromise), timeoutPromise]);
          } else {
            await Promise.race([Promise.all(handles.map((h) => h.donePromise)), timeoutPromise]);
          }
        } finally {
          if (timer) clearTimeout(timer);
        }
      } else {
        await delay(Math.min(300, remainingMs), undefined, { ref: false });
      }

      snapshots = await fetchAll(snapshots);
      if (isSatisfied(snapshots)) break;
    }
  }

  const runningCount = snapshots.filter((t) => t.status === 'running').length;
  const errorCount = snapshots.filter((t) => t.status === 'error').length;
  const completedCount = snapshots.filter((t) => isTerminal(t)).length;
  return {
    mode,
    timedOut: runningCount > 0 && !isSatisfied(snapshots),
    total: snapshots.length,
    completedCount,
    runningCount,
    ...(errorCount > 0 ? { errorCount } : {}),
    tasks: snapshots.map((t, i) => receipt(t, normalized[i].target.store, normalized[i].cursor, full)),
  };
}

function validateValue(spec, value, field, toolName) {
  if (spec.enum && !spec.enum.includes(value)) {
    throw new Error(`${field} 仅支持 ${spec.enum.join(' / ')}`);
  }
  if (spec.type === 'string' && typeof value !== 'string') {
    throw new Error(`${field} 必须为字符串`);
  }
  if (spec.type === 'boolean' && typeof value !== 'boolean') {
    throw new Error(`${field} 必须为布尔值`);
  }
  if (spec.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) {
    throw new Error(`${field} 必须为有限数字`);
  }
  if (spec.type === 'integer' && (typeof value !== 'number' || !Number.isInteger(value))) {
    throw new Error(`${field} 必须为整数`);
  }
  if ((spec.type === 'number' || spec.type === 'integer')) {
    if (spec.minimum !== undefined && value < spec.minimum) throw new Error(`${field} 不能小于 ${spec.minimum}`);
    if (spec.maximum !== undefined && value > spec.maximum) throw new Error(`${field} 不能大于 ${spec.maximum}`);
  }
  if (spec.type === 'array') {
    if (!Array.isArray(value)) {
      throw new Error(field === 'tasks' ? 'tasks 必须是非空数组。' : `${field} 必须为数组`);
    }
    if (spec.minItems !== undefined && value.length < spec.minItems) {
      throw new Error(field === 'tasks' ? 'tasks 必须是非空数组。' : `${field} 至少需要 ${spec.minItems} 项`);
    }
    if (spec.maxItems !== undefined && value.length > spec.maxItems) {
      throw new Error(`${field} 最多允许 ${spec.maxItems} 项`);
    }
    if (spec.items) {
      value.forEach((elem, index) => validateValue(spec.items, elem, `${field}[${index}]`, toolName));
    }
  }
  if (spec.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`${field} 必须为对象`);
    }
    validateSchema(spec, value, toolName, field);
  }
}

function validateSchema(schema, args, toolName, prefixPath = '') {
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(schema.properties, key)) {
      const hint = toolName === 'orch_tasks_wait' && !prefixPath ? '，请用 tasks:[{task_id,cursor}]，首次可省 cursor。' : '';
      throw new Error('不支持参数 ' + (prefixPath ? `${prefixPath}.${key}` : key) + hint);
    }
  }
  for (const req of schema.required || []) {
    if (args[req] === undefined) {
      const field = prefixPath ? `${prefixPath}.${req}` : req;
      throw new Error(req === 'tasks' ? 'tasks 必须是非空数组。' : `缺少必填参数 ${field}`);
    }
  }
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    const spec = schema.properties[key];
    const field = prefixPath ? `${prefixPath}.${key}` : key;
    if (key === 'approval_policy' && spec && !spec.enum.includes(value)) throw new Error('不支持的审批策略');
    // 保留现有对 cwd: null / session_id: null 的宽松忽略契约
    if (value === null && ['cwd', 'session_id', 'model', 'reasoning_effort', 'reason'].includes(key)) continue;
    validateValue(spec, value, field, toolName);
  }
}

/** 分发 MCP tools/call */
async function executeTool(name, args = {}) {
  const schema = TOOLS.find(t => t.name === name)?.inputSchema;
  if (!schema) throw new Error(`未知工具：${name}`);
  if (args.cwd !== undefined && args.cwd !== null && (typeof args.cwd !== 'string' || !path.isAbsolute(args.cwd))) {
    throw new Error('cwd 必须是绝对目录。');
  }
  validateSchema(schema, args, name);
  if (name === 'orch_tasks_wait') {
    return waitMultipleTasks({
      tasks: args.tasks, full: args.full === true,
      mode: args.mode ?? 'any',
      waitSeconds: args.wait_seconds ?? 60,
    });
  }

  if (name === 'orch_status') {
    return {
      ...(dsh ? { [prefix]: dsh.getStatusSnapshot({ cwd: args.cwd || null }) } : {}),
      codex: codex.getStatusSnapshot({ cwd: args.cwd || null }),
      activeLocks: codex.locks.listActiveLocks(),
      desktopLocks: codex.desktopLocks.listActiveLocks(),
      concurrencySlots: codex.gate.listActiveSlots(),
      worktrees: await worktrees.listAsync({ cwd: args.cwd }),
    };
  }

  const selected = name.startsWith('codex_') ? codex : dsh;
  const action = args.action;
  if (schema.properties.action && !schema.properties.action.enum.includes(action)) throw new Error('无效的 action');
  if (name === 'orch_lease') {
    const { scope = 'workspace', mode = 'write', cwd, label, lease_id, wait_seconds = 0 } = args;
    if (!['workspace', 'desktop'].includes(scope) || !['read', 'write'].includes(mode)) throw new Error('无效的 scope 或 mode');
    if (!Number.isFinite(wait_seconds) || wait_seconds < 0 || wait_seconds > 120) throw new Error('wait_seconds 须在 0~120 之间');
    if (label !== undefined && typeof label !== 'string') throw new Error('label 必须为字符串');
    const manager = scope === 'desktop' ? codex.desktopLocks : codex.locks;
    if (scope === 'workspace' && action !== 'release' && !cwd) throw new Error('工作区租约需要绝对 cwd');
    const target = scope === 'desktop' ? manager.lockDir : cwd;
    if (action === 'list') {
      const key = canonicalizeDirectory(target).compareKey;
      return manager.listActiveLocks().filter(l => directoriesOverlap(key, l.compareKey || l.cwd))
        .map(l => ({ ...l, ...(leases.has(l.taskId) && { lease_id: l.taskId }) }));
    }
    if (action === 'release') {
      if (!lease_id) throw new Error('释放租约需要 lease_id');
      const held = leases.get(lease_id);
      if (!held || held.manager !== manager) throw new Error('当前窗口未持有该租约');
      if (scope === 'workspace' && cwd) {
        let incomingKey;
        try {
          incomingKey = canonicalizeDirectory(cwd).compareKey;
        } catch {
          const resolved = path.resolve(cwd);
          incomingKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
        }
        const heldResolved = path.resolve(held.target);
        const heldFallback = process.platform === 'win32' ? heldResolved.toLowerCase() : heldResolved;
        if (incomingKey !== held.compareKey && incomingKey !== heldFallback) {
          throw new Error('当前窗口未持有该租约');
        }
      }
      manager.release(lease_id);
      leases.delete(lease_id);
      return { released: true, lease_id };
    }
    const id = 'lease-' + randomUUID();
    const { lockFile, ...record } = await manager.acquireAsync({ taskId: id, executor: 'orch', cwd: target,
      mode, label, waitForLockMs: wait_seconds * 1000 });
    leases.set(id, { manager, scope, target, compareKey: record.compareKey });
    return { ...record, scope, lease_id: id };
  }
  if (name === 'orch_worktree') {
    if (action === 'list') return worktrees.listAsync({ cwd: args.cwd, inspect: args.inspect === true });
    if (args.dry_run !== undefined && typeof args.dry_run !== 'boolean') throw new Error('dry_run 必须是布尔值');
    if (args.cwd !== undefined || args.inspect !== undefined) throw new Error('仅 list 支持 cwd 和 inspect');
    if (action === 'cleanup_expired') {
      if (args.task_id !== undefined || args.force || args.delete_branch) throw new Error('批量清理不支持单项参数');
      return worktrees.cleanupExpiredAsync({ dryRun: args.dry_run === true });
    }
    return worktrees.cleanupAsync({ taskId: args.task_id, deleteBranch: args.delete_branch === true,
      force: args.force === true, dryRun: args.dry_run === true });
  }

  if (['close', 'capabilities', 'steer'].includes(action) && !args.session_id?.trim()) throw new Error('session_id 不能为空。');
  switch (name.endsWith('_task_run') ? 'run' : action) {
    case 'models':
      return (await codex.ensureClient()).models();

    case 'capabilities':
      return (await codex.clientFor(args.session_id)).capabilities(args.session_id);

    case 'steer':
      if (typeof args.prompt !== 'string' || !args.prompt.trim()) throw new Error('补充指令 prompt 不能为空。');
      return codex.steer(args.session_id, args.prompt);

    case 'open':
      return selected.openSession({
        cwd: args.cwd,
        sessionId: args.session_id || null,
        reuseLatest: Boolean(args.reuse_latest),
        model: args.model || null,
        reasoningEffort: typeof args.reasoning_effort === 'string' ? args.reasoning_effort : null,
        ...(args.sandbox !== undefined ? { sandbox: args.sandbox } : {}),
      });

    case 'list':
      return selected.listSessions({
        cwd: args.cwd || null,
      });

    case 'run':
      return receipt(await selected.runTask({
        sessionId: args.session_id || null,
        cwd: args.cwd || null,
        prompt: args.prompt,
        reuseLatest: Boolean(args.reuse_latest),
        waitSeconds: args.wait_seconds,
        waitForLockSeconds: args.wait_for_lock_seconds,
        timeoutSeconds: args.timeout_seconds,
        model: args.model || null,
        reasoningEffort: typeof args.reasoning_effort === 'string' ? args.reasoning_effort : null,
        desktop: args.desktop === true,
        sandbox: args.sandbox, writableRoots: args.writable_roots, networkAccess: args.network_access,
        approvalPolicy: args.approval_policy, subagents: args.subagents,
        images: args.images, handoffFrom: args.handoff_from,
        access: args.access ?? null,
        title: args.title, ttlDays: args.ttl_days, pinned: args.pinned,
        isolation: args.isolation ?? 'none',
        // 仅显式布尔值 true 可授权使用脏基线。
        contextFiles: args.context_files ?? [],
        allowDirtyBase: args.allow_dirty_base === true,
      }), selected.store);

    case 'cancel':
      if (!args.task_id?.trim()) throw new Error('task_id 不能为空。');
      return selected.cancelTask(args.task_id, args.reason || 'gemini_cancel');

    case 'close':
      return selected.closeSession(args.session_id);

    default:
      throw new Error(`未知工具：${name}`);
  }
}

/** 处理单条 MCP JSON-RPC 请求 */
async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    sendError(null, -32600, 'Invalid Request: JSON-RPC message must be an object');
    return;
  }
  const { id, method, params } = msg;

  // 忽略通知（无 id）
  if (id === undefined) {
    return;
  }

  try {
    if (method === 'initialize') {
      const protocolVersion = params?.protocolVersion || '2025-03-26';
      sendResult(id, {
        protocolVersion,
        capabilities: {
          tools: {},
        },
        serverInfo: SERVER_INFO,
      });
      return;
    }

    if (method === 'ping') {
      sendResult(id, {});
      return;
    }

    if (method === 'tools/list') {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      try {
        const result = await executeTool(toolName, toolArgs);
        sendResult(id, {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          isError: false,
        });
      } catch (toolError) {
        sendResult(id, {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: toolError?.message || String(toolError),
                code: toolError?.code || 'TOOL_EXECUTION_ERROR',
                ...(toolError?.conflict ? { conflict: toolError.conflict } : {}),
                ...(toolError?.protectionReasons ? { protectionReasons: toolError.protectionReasons } : {}),
              }),
            },
          ],
          isError: true,
        });
      }
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (error) {
    sendError(id, -32603, error?.message || String(error));
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (error) {
    sendError(null, -32700, `Parse error: ${error.message}`);
    return;
  }
  handleMessage(msg).catch((error) => {
    sendError(msg && typeof msg === 'object' ? (msg.id ?? null) : null, -32603, error?.message || String(error));
  });
});

let shuttingDown = false;
async function gracefulExit() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    for (const [id, { manager }] of leases) {
      try { manager.release(id); } catch (err) { console.error(err.message); }
    }
    await Promise.allSettled([dsh?.shutdown(), codex.shutdown()]);
  } finally {
    process.exit(0);
  }
}

rl.on('close', gracefulExit);
process.on('SIGINT', gracefulExit);
process.on('SIGTERM', gracefulExit);
