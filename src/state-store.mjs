import { publish } from './atomic-json.mjs';
/**
 * 运行状态持久化与外部控制信号存储。
 *
 * 作用：
 * 1. 将当前活跃会话、任务实时进度落盘到 JSON 状态快照，便于用户随时通过 CLI 查看进度。
 * 2. 将每个任务的完整 ACP 语义事件流追加到独立 JSONL 日志，方便审计、复盘与验收核对。
 * 3. 通过轻量的取消请求文件（cancel/<taskId>.req）支持用户从独立终端随时停止在途任务。
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isProcessAlive } from './workspace-lock.mjs';

const INSTANCE_ID = randomUUID();
const STARTED_AT = new Date(Date.now() - process.uptime() * 1000).toISOString();

export class StateStore {
  #cache;

  /**
   * @param {string} baseDir 状态根目录（默认项目下的 .state）
   */
  constructor(baseDir, { instanceId = INSTANCE_ID } = {}) {
    if (typeof instanceId !== 'string' || !/^[\w-]+$/.test(instanceId)) throw new Error('无效的实例 ID。');
    this.instanceId = instanceId;
    this.startedAt = STARTED_AT;
    this.baseDir = path.resolve(baseDir);
    this.tasksDir = path.join(this.baseDir, 'tasks');
    this.cancelDir = path.join(this.baseDir, 'cancel');
    this.locksDir = path.join(this.baseDir, 'locks');
    this.snapshotPath = path.join(this.baseDir, 'orchestrator-state.json');
    this.instancesDir = path.join(this.baseDir, 'instances');

    fs.mkdirSync(this.tasksDir, { recursive: true });
    fs.mkdirSync(this.cancelDir, { recursive: true });
    fs.mkdirSync(this.locksDir, { recursive: true });
    fs.mkdirSync(this.instancesDir, { recursive: true });
  }

  /**
   * 获取指定任务的 JSONL 日志文件路径。
   * @param {string} taskId
   */
  taskLogPath(taskId) {
    this.#validateTaskId(taskId);
    return path.join(this.tasksDir, `${taskId}.jsonl`);
  }

  #validateTaskId(taskId) {
    if (typeof taskId !== 'string' || !/^task-[\da-f-]+$/i.test(taskId)) throw new Error('无效的任务 ID。');
  }

  /**
   * 追加一条任务事件记录到 JSONL 文件。
   * @param {string} taskId
   * @param {object} event
   */
  appendTaskEvent(taskId, event) {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      ...event,
    });
    fs.appendFileSync(this.taskLogPath(taskId), line + '\n', 'utf8');
  }

  writeResult(taskId, result) {
    this.#validateTaskId(taskId);
    const file = path.join(this.tasksDir, `${taskId}.result.json`);
    publish(file, { ...result, schemaVersion: 1 });
    fs.rmSync(path.join(this.cancelDir, taskId + '.req.json'), { force: true });
  }

  // A host can terminate stdio after task_end but before the atomic result rename.
  // Recover only a verified terminal event for observers, never for handoff.
  readTerminalEvent(taskId) {
    const file = this.taskLogPath(taskId);
    let fd;
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1) return null;
      fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(Math.min(stat.size, 65536));
      const count = fs.readSync(fd, buf, 0, buf.length, stat.size - buf.length);
      const lines = buf.toString('utf8', 0, count).split('\n');
      if (stat.size > buf.length) lines.shift();
      for (const line of lines.reverse()) {
        if (!line.includes('"task_end"')) continue;
        const event = JSON.parse(line);
        if (event.type === 'task_end' && event.taskId === taskId && event.sessionId &&
            ['completed','failed','cancelled','timed_out','crashed','unknown_stop'].includes(event.status)) {
          return { ...event, logPath: file, resultMissing: true };
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    return null;
  }

  /** 优先采用正式结果，快照不在运行时才用终态日志补缺。 */
  readTaskRecord(taskId, matcher = () => true) {
    const result = this.readResult(taskId);
    if (result && matcher(result)) return result;
    const observed = this.readSnapshot()?.tasks?.find(t => t.taskId === taskId && matcher(t));
    if (observed?.status === 'running') return observed;
    // 快照可含旧式任务标识，仅在访问日志路径前校验文件名。
    if (typeof taskId !== 'string' || !/^task-[\da-f-]+$/i.test(taskId)) return observed ?? null;
    const terminal = this.readTerminalEvent(taskId);
    if (!terminal || !matcher(terminal)) return observed ?? null;
    // 读取日志期间，写入方可能已完成结果文件的原子替换。
    const latest = this.readResult(taskId);
    return latest && matcher(latest) ? latest : terminal;
  }

  readResult(taskId) {
    if (typeof taskId !== 'string' || !/^task-[\da-f-]+$/i.test(taskId)) return null;
    try {
      return JSON.parse(fs.readFileSync(path.join(this.tasksDir, `${taskId}.result.json`), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  /**
   * 原子写入整体编排器状态快照（供 dsh-ctl.ps1 / 状态监控读取）。
   * @param {object} snapshot
   */
  writeSnapshot(snapshot) {
    const record = {
      schemaVersion: 1,
      ...snapshot,
      updatedAt: new Date().toISOString(),
      pid: process.pid,
      instanceId: this.instanceId,
      startedAt: this.startedAt,
    };
    publish(path.join(this.instancesDir, this.instanceId + '.json'), record);
    this.#cache = null;
    try {
      publish(this.snapshotPath, record, false, { retries: 0 });
    } catch (error) {
      return { rootSnapshotWarning: error.message };
    }
  }

  /**
   * 读取最新的编排器状态快照。
   */
  readSnapshot({ maxAgeMs = 0 } = {}) {
    if (maxAgeMs > 0 && this.#cache && performance.now() - this.#cache.time < maxAgeMs) {
      return structuredClone(this.#cache.value);
    }
    const value = this.#aggregate();
    this.#cache = { time: performance.now(), value };
    return structuredClone(value);
  }

  #aggregate() {
    const instanceFiles = fs.readdirSync(this.instancesDir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => path.join(this.instancesDir, name));
    const files = [...instanceFiles, this.snapshotPath];
    const records = files.flatMap((file) => {
      try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!Number.isSafeInteger(data?.pid) || data.pid <= 0 || typeof data.updatedAt !== 'string'
          || !Array.isArray(data.tasks ?? []) || !Array.isArray(data.sessions ?? [])) return [];
        return [{ file, data }];
      } catch { return []; }
    }).sort((a, b) => b.data.updatedAt.localeCompare(a.data.updatedAt));
    if (!records.length) return null;
    // 温和回收：仅保留最近 20 份已退出进程的历史实例快照，防止目录长期堆积
    let deadKept = 0;
    for (const rec of records) {
      if (rec.file === this.snapshotPath || isProcessAlive(rec.data.pid)) continue;
      deadKept += 1;
      if (deadKept > 20) {
        try { fs.rmSync(rec.file, { force: true }); } catch { /* 忽略并发删除 */ }
      }
    }
    // 同一实例以独立文件为准，避免公共文件写入失败后重新引入过期会话。
    const ids = new Set(records.filter(r => r.file !== this.snapshotPath).map(r => r.data.instanceId).filter(Boolean));
    const all = records.filter(r => r.file !== this.snapshotPath || !ids.has(r.data.instanceId)).map(r => r.data);
    const alive = all.filter((entry) => isProcessAlive(entry.pid));
    const tasks = new Map();
    for (const entry of all) {
      for (const task of entry.tasks || []) {
        if (tasks.has(task.taskId)) continue;
        const recovered = task.status === 'running' && !isProcessAlive(entry.pid) ? 'crashed' : task.status;
        tasks.set(task.taskId, { ...task, status: recovered });
      }
    }
    // records 已按 updatedAt 降序排列，与 tasks 一致采用首次命中保留最新会话并按 executor 隔离。
    const sessions = new Map();
    for (const entry of alive) {
      const exec = entry.executor || 'dsh';
      for (const session of entry.sessions || []) {
        const key = `${exec}/${session.sessionId}`;
        if (sessions.has(key)) continue;
        sessions.set(key, session.executor ? session : { ...session, executor: exec });
      }
    }
    return { ...all[0], acpAlive: alive.some((entry) => entry.acpAlive), sessions: [...sessions.values()],
      tasks: [...tasks.values()].sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt))) };
  }

  /**
   * 写入外部取消请求（由独立 CLI 触发，编排器轮询感知并执行原生 ACP 取消）。
   * @param {string} taskId
   * @param {string} reason
   */
  requestExternalCancel(taskId, reason = 'user_cli_cancel') {
    this.#validateTaskId(taskId);
    const reqFile = path.join(this.cancelDir, `${taskId}.req.json`);
    const running = () => !this.readResult(taskId) &&
      this.readSnapshot()?.tasks.find(t => t.taskId === taskId && t.status === 'running');
    const task = running();
    if (!task || (task.cancellation?.state === 'acknowledged' && !task.cancellation.waitTimedOut)) return null;
    try {
      publish(reqFile, { taskId, reason, requestedAt: new Date().toISOString(), pid: process.pid }, !task.cancellation);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (!this.#readRequest(taskId, reqFile)) throw new Error('Invalid cancellation request: ' + reqFile);
    }
    if (!running()) {
      fs.rmSync(reqFile, { force: true });
      return null;
    }
    return reqFile;
  }

  #readRequest(taskId, file) {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return data?.taskId === taskId && typeof data.reason === 'string' &&
        Number.isFinite(Date.parse(data.requestedAt)) ? data : null;
    } catch (err) {
      if (err.code === 'ENOENT' || err instanceof SyntaxError) return null;
      throw err;
    }
  }

  consumeExternalCancel(taskId) {
    this.#validateTaskId(taskId);
    const file = path.join(this.cancelDir, taskId + '.req.json');
    const data = this.#readRequest(taskId, file);
    if (data) fs.rmSync(file, { force: true });
    return data;
  }
}
