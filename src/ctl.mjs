#!/usr/bin/env node
/**
 * 用户侧独立进度查看与紧急控制命令行工具。
 *
 * 用法：
 *   node src/ctl.mjs [--codex|--opencode|--dsh] status           # 查看当前编排器、活跃会话、工作区锁与最近任务
 *   node src/ctl.mjs [--codex|--opencode|--dsh] watch [taskId]   # 持续刷新任务实时进度与最新事件
 *   node src/ctl.mjs [--codex|--opencode|--dsh] cancel [taskId]  # 向正在运行的任务发送外部取消信号
 *   node src/ctl.mjs [--codex|--opencode|--dsh] log <taskId>     # 打印指定任务的事件摘要
 *   node src/ctl.mjs worktree list [--cwd <dir>] [--inspect] [--json]
 *   node src/ctl.mjs worktree cleanup <taskId|--expired> [--dry-run] [--json]
 */

import { createInterface } from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAcpMode, resolveStateDir } from './config.mjs';
import { StateStore } from './state-store.mjs';
import { ConcurrencyGate } from './concurrency-gate.mjs';
import { WorkspaceLockManager, isProcessAlive } from './workspace-lock.mjs';
import { WorktreeManager } from './worktree-manager.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const stateDir = resolveStateDir(process.env, path.resolve(__dirname, '..', '.state'));
const args = process.argv.slice(2);

let explicitExecutor = null;
if (args[0] === '--codex') {
  args.shift();
  explicitExecutor = 'codex';
} else if (args[0] === '--opencode') {
  args.shift();
  explicitExecutor = 'opencode';
} else if (args[0] === '--dsh') {
  args.shift();
  explicitExecutor = 'dsh';
}

let detectedAcp = null;
try {
  const mode = resolveAcpMode(process.env);
  if (mode === 'opencode' || mode === 'dsh') detectedAcp = mode;
} catch {
  // 非法 ACP 环境变量在未显式指定执行器时保守回退为 codex，避免影响只读巡检
}
const executor = explicitExecutor || detectedAcp || 'codex';

const locks = new WorkspaceLockManager(path.join(stateDir, 'locks'));
const desktopLocks = new WorkspaceLockManager(path.join(stateDir, 'locks', 'desktop'));
const json = args.includes('--json');
const [action = 'status', targetId, ...rest] = args.filter((arg) => arg !== '--json');

const store = action === 'worktree'
  ? null
  : new StateStore(executor === 'codex' ? path.join(stateDir, 'codex') : stateDir);

/** 判定任务是否归属于当前选择的执行器（OpenCode 与 DSH 共用根状态目录，无 executor 字段的旧记录归属 dsh）。 */
function belongsToExecutor(task) {
  if (!task) return false;
  if (executor === 'codex') return true;
  const actual = task.executor || 'dsh';
  return actual === executor;
}

function output(data) {
  console.log(JSON.stringify({ schemaVersion: 1, ...data }, null, json ? 0 : 2));
}

function manage() {
  const manager = new WorktreeManager(path.join(stateDir, 'worktrees'), locks);
  if (targetId === 'list') {
    let cwd;
    let inspect = false;
    while (rest.length) {
      const flag = rest.shift();
      if (flag === '--inspect') inspect = true;
      else if (flag === '--cwd' && rest.length && !rest[0].startsWith('--')) cwd = rest.shift();
      else throw new Error('Invalid list option: ' + flag);
    }
    return output({ worktrees: manager.list({ cwd, inspect }) });
  }
  if (targetId !== 'cleanup') throw new Error('Expected list or cleanup');
  const dryRun = rest.includes('--dry-run');
  const ids = rest.filter((arg) => arg !== '--dry-run');
  if (ids.length !== 1) throw new Error('Expected taskId or --expired');
  if (ids[0] === '--expired') return output({ dryRun, results: manager.cleanupExpired({ dryRun }) });
  output({ dryRun, result: manager.cleanup({ taskId: ids[0], dryRun }) });
}

function cancel() {
  if (rest.length) throw new Error('Expected explicit taskId');
  const tracks = explicitExecutor ? [store] : [store, new StateStore(path.join(stateDir, 'codex'))];
  const matches = explicitExecutor ? belongsToExecutor : () => true;
  const running = targetId ? [] : tracks.flatMap(track => (track.readSnapshot()?.tasks || [])
    .filter(t => matches(t) && t.status === 'running'));

  if (running.length > 1) {
    output({ code: 'AMBIGUOUS_TASK', error: '多个任务正在运行，请指定 taskId', tasks: running.map(taskSummary) });
    process.exitCode = 1;
    return;
  }
  const id = targetId || running[0]?.taskId;
  if (!id) throw new Error('Task not found');
  const selected = tracks.find(track => track.readTaskRecord(id, matches));
  const readTask = taskId => selected?.readTaskRecord(taskId, matches);
  const taskBefore = readTask(id);
  if (!taskBefore) {
    throw new Error(`Task not found for executor ${executor}: ${id}`);
  }
  const file = selected.requestExternalCancel(id);
  const task = readTask(id) || taskBefore;
  const cancellation = task.cancellation || (file && task.status === 'running' ? { state: 'requested' } : null);
  output({ taskId: id, executor: taskBefore.executor || executor, status: task.status, cancellation, file });
}

function taskSummary({ taskId, executor, cwd, baseCwd, promptPreview }) {
  return { taskId, executor, cwd, project: baseCwd || cwd, promptPreview };
}

function printAll() {
  const activeInstances = [], runningTasks = [];
  const tracks = [['codex', path.join(stateDir, 'codex')], [detectedAcp || 'dsh', stateDir]];
  for (const [name, trackDir] of tracks) {
    const track = new StateStore(trackDir);
    if (!fs.existsSync(track.instancesDir)) continue;
    for (const file of fs.readdirSync(track.instancesDir).filter(f => f.endsWith('.json'))) {
      try {
        const { pid, instanceId, startedAt, executor: activeExecutor } = JSON.parse(fs.readFileSync(path.join(track.instancesDir, file), 'utf8'));
        if (isProcessAlive(pid)) activeInstances.push({ executor: activeExecutor || name, pid, instanceId, startedAt });
      } catch { /* 跳过已并发回收或不完整的快照 */ }
    }
    for (const task of track.readSnapshot()?.tasks || []) {
      if (task.status === 'running') runningTasks.push({ ...taskSummary(task), executor: task.executor || name });
    }
  }
  const activeLocks = locks.listActiveLocks();
  const desktop = desktopLocks.listActiveLocks();
  const concurrencySlots = new ConcurrencyGate(locks.lockDir).listActiveSlots();
  const stop_unconfirmed = [...activeLocks, ...desktop, ...concurrencySlots].filter(l => l.stopUnconfirmed);
  if (json) return output({ activeInstances, runningTasks, activeLocks, desktopLocks: desktop, concurrencySlots, stop_unconfirmed });
  for (const [title, rows] of Object.entries({ activeInstances, runningTasks, activeLocks, desktopLocks: desktop, concurrencySlots, stop_unconfirmed })) {
    console.log('[' + title + '] ' + rows.length);
    for (const row of rows) console.log([row.executor, row.taskId || row.instanceId, row.pid, row.mode,
      row.project || row.cwd, row.stopUnconfirmedReason || row.label || row.promptPreview].filter(Boolean).join(' | '));
  }
}

function printStatus() {
  const snap = store.readSnapshot();
  const activeLocks = locks.listActiveLocks();
  const activeDesktopLocks = desktopLocks.listActiveLocks();
  if (!snap) {
    console.log('暂无运行记录（MCP 编排器尚未启动过任务）。');
    if (activeLocks.length) {
      console.log('活跃工作区锁：', JSON.stringify(activeLocks, null, 2));
    }
    if (activeDesktopLocks.length) {
      console.log('活跃桌面锁：', JSON.stringify(activeDesktopLocks, null, 2));
    }
    return;
  }
  const scopedTasks = (snap.tasks || []).filter(belongsToExecutor);
  const scopedSessions = (snap.sessions || []).filter((s) => belongsToExecutor({ executor: s.executor }));
  console.log(`=== ${executor} 执行状态（更新时间：${snap.updatedAt}）===`);
  console.log(
    `执行进程存活: ${snap.acpAlive} | 活跃会话数: ${scopedSessions.length} | 工作区锁: ${activeLocks.length} | 桌面锁: ${activeDesktopLocks.length}`,
  );
  if (activeLocks.length) {
    console.log('\n[活跃工作区锁]');
    for (const l of activeLocks) {
      console.log(`  - ${l.taskId} | PID=${l.pid} | ${l.cwd} (自 ${l.acquiredAt})`);
    }
  }
  if (activeDesktopLocks.length) {
    console.log('\n[活跃桌面锁]');
    for (const l of activeDesktopLocks) {
      console.log(`  - ${l.taskId} | PID=${l.pid} | 会话=${l.sessionId} (自 ${l.acquiredAt})`);
    }
  }
  if (scopedTasks.length) {
    console.log('\n[最近任务]');
    for (const t of scopedTasks.slice(0, 10)) {
      const toolInfo = t.lastTool ? ` | 最近工具: ${t.lastTool.title}(${t.lastTool.status})` : '';
      console.log(
        `  - ${t.taskId} [${t.status}] ${t.durationSeconds}s | 工具数=${t.toolCallCount}${toolInfo}\n    cwd=${t.cwd}\n    摘要=${t.promptPreview}`,
      );
    }
  }
}

async function printLog(taskId) {
  const logFile = store.taskLogPath(taskId);
  if (!fs.existsSync(logFile)) {
    console.error(`未找到任务日志：${logFile}`);
    process.exit(1);
  }
  const record = store.readTaskRecord(taskId, () => true);
  if (record && !belongsToExecutor(record)) {
    console.error(`任务 ${taskId} 归属执行器 ${record.executor || 'dsh'}，与当前选择的 ${executor} 不一致。`);
    process.exit(1);
  }
  const lines = createInterface({ input: fs.createReadStream(logFile, 'utf8'), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line) continue;
    try {
      const ev = JSON.parse(line);
      if (ev.type === 'assistant_text' || ev.type === 'assistant_final') {
        const tag = ev.type === 'assistant_final' ? `${executor}:final` : executor;
        console.log(`[${ev.ts}] [${tag}] ${String(ev.text || '').slice(0, 300)}`);
      } else if (ev.type === 'tool_call') {
        console.log(`[${ev.ts}] [工具调用] ${ev.title} (${ev.inputPreview || ''})`);
      } else if (ev.type === 'tool_result') {
        console.log(`[${ev.ts}] [工具结果] ${ev.title} -> ${ev.status}`);
      } else if (ev.type === 'task_start' || ev.type === 'task_end' || ev.type === 'cancel_requested') {
        console.log(`[${ev.ts}] [${ev.type}] ${JSON.stringify(ev)}`);
      }
    } catch {
      console.log(line);
    }
  }
}

async function watch(taskId) {
  console.log('按 Ctrl+C 退出实时监控...');
  let misses = 0;
  while (true) {
    const scopedTasks = taskId ? [] : (store.readSnapshot()?.tasks || []).filter(belongsToExecutor);
    const id = taskId || (scopedTasks.find(t => t.status === 'running') || scopedTasks[0])?.taskId;
    const task = id && store.readTaskRecord(id, belongsToExecutor);
    if (!task) {
      if (taskId) {
        misses += 1;
        if (misses >= 3) {
          console.error(`未找到 ${executor} 任务记录：${taskId}`);
          process.exitCode = 1;
          break;
        }
      }
      console.log(`[${new Date().toLocaleTimeString()}] 当前无 ${executor} 任务记录`);
    } else {
      misses = 0;
      const last = task.lastTool ? `${task.lastTool.title}(${task.lastTool.status})` : '无';
      console.log(
        `[${new Date().toLocaleTimeString()}] ${task.taskId} | 状态=${task.status} | 耗时=${task.durationSeconds}s | 事件=${task.eventCount} | 工具=${task.toolCallCount ?? task.toolCallSummary?.total ?? 0} | 最近=${last}`,
      );
      if (taskId && task.status !== 'running') {
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

if (action === 'worktree' || action === 'cancel') {
  try {
    if (action === 'worktree') manage();
    else cancel();
  } catch (err) {
    output({ error: err.message, code: err.code || 'CLI_ERROR', protectionReasons: err.protectionReasons });
    process.exitCode = 1;
  }
} else if (action === 'status') {
  if (args.includes('--all')) printAll();
  else printStatus();
} else if (action === 'log') {
  if (!targetId) {
    console.error('请提供 taskId：node src/ctl.mjs log <taskId>');
    process.exit(1);
  }
  await printLog(targetId);
} else if (action === 'watch') {
  await watch(targetId);
} else {
  console.error('支持命令：[--codex|--opencode|--dsh] status | watch [taskId] | cancel [taskId] | log <taskId> | worktree <list|cleanup>');
  process.exit(2);
}
