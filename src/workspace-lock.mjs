import { setTimeout as delay } from 'node:timers/promises';
import { publish } from './atomic-json.mjs';
/**
 * 工作区目录互斥读写锁管理器。
 *
 * 职责：
 * 1. 支持共享读锁（read）与独占写锁（write）：同目录或父子重叠目录允许多个 read 并发，write 与任一 read/write 互斥。
 * 2. 自动识别并回收因进程异常崩溃遗留的僵尸文件锁，保证可自恢复。
 */

import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const INSTANCE_ID = crypto.randomUUID();

/**
 * 将目录规范化为物理绝对路径，供比较与锁键使用。
 * @param {string} cwd 目标工作目录
 * @returns {{ canonical: string, compareKey: string }}
 */
export function canonicalizeDirectory(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) {
    throw new Error('工作区路径不能为空。');
  }
  const resolved = fs.realpathSync.native(path.resolve(cwd));
  if (!fs.statSync(resolved).isDirectory()) {
    throw new Error(`目标路径不是目录：${resolved}`);
  }
  const compareKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return { canonical: resolved, compareKey };
}

/**
 * 判断两个规范化目录路径是否存在相同或父子包含关系。
 * @param {string} firstKey 已规范化的比较键
 * @param {string} secondKey 已规范化的比较键
 * @returns {boolean}
 */
export function directoriesOverlap(firstKey, secondKey) {
  if (firstKey === secondKey) return true;
  const rel1 = path.relative(firstKey, secondKey);
  if (rel1 && rel1 !== '..' && !rel1.startsWith(`..${path.sep}`) && !path.isAbsolute(rel1)) return true;
  const rel2 = path.relative(secondKey, firstKey);
  if (rel2 && rel2 !== '..' && !rel2.startsWith(`..${path.sep}`) && !path.isAbsolute(rel2)) return true;
  return false;
}

/**
 * 检查指定 PID 是否仍在运行。
 * @param {number} pid 进程 ID
 * @returns {boolean}
 */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Windows/POSIX 下 EPERM 表示进程存在但无权发信号；ESRCH 表示进程已不存在
    return error?.code !== 'ESRCH';
  }
}

// 首次切换 WAL 时 SQLite 可能立即返回 SQLITE_BUSY，仍遵守同一等待预算。
export function withSqliteGate(file, fn, { timeoutMs = 10000 } = {}) {
  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : 10000;
  const db = new DatabaseSync(file, { timeout: budget });
  try {
    db.exec(`PRAGMA busy_timeout = ${budget}`);
    const deadline = Date.now() + budget;
    for (;;) {
      try {
        db.exec('PRAGMA journal_mode = WAL');
        break;
      } catch (error) {
        if (error.errcode !== 5 || Date.now() >= deadline) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
    db.exec('BEGIN IMMEDIATE');
    const result = fn();
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}

export async function waitForLease(acquire, code, waitMs = 0) {
  const deadline = performance.now() + (Number.isFinite(waitMs) ? waitMs : 0);
  for (;;) {
    try { return acquire(); } catch (error) {
      const remaining = deadline - performance.now();
      if (error.code !== code || remaining <= 0) throw error;
      await delay(Math.min(remaining, 120 + Math.random() * 230));
    }
  }
}

function metadata(params) {
  const result = {};
  for (const key of ['childPid', 'label', 'ownerStartedAt', 'stopUnconfirmedReason', 'stopUnconfirmedAt']) {
    if (params[key] !== undefined) result[key] = params[key];
  }
  if (params.promptPreview != null) result.promptPreview = String(params.promptPreview).slice(0, 120);
  if (params.stopUnconfirmed !== undefined) result.stopUnconfirmed = params.stopUnconfirmed === true;
  return result;
}

export function describeOwner(meta) {
  return [meta.executor, meta.label || meta.promptPreview, meta.cwd, meta.acquiredAt,
    'PID ' + meta.pid, meta.childPid && 'childPid=' + meta.childPid,
    meta.stopUnconfirmed && 'stopUnconfirmed=true', '任务 ' + meta.taskId].filter(Boolean).join('，');
}

function busy(meta, cwd, mode, duplicate = false) {
  const detail = duplicate ? 'duplicate task' : '目录重叠';
  return Object.assign(new Error(
    `WORKSPACE_BUSY（${detail}）：${describeOwner(meta)}（${meta.mode || 'write'} 锁），与 ${cwd}（${mode} 锁）冲突。`),
    { code: 'WORKSPACE_BUSY', conflict: { ...meta } });
}

export class LeaseStore {
  constructor(lockDir) {
    this.lockDir = path.resolve(lockDir);
    fs.mkdirSync(this.lockDir, { recursive: true });
    this.held = new Map();
  }

  gate(fn) {
    return withSqliteGate(path.join(this.lockDir, 'acquire.sqlite'), fn);
  }

  saveLease(identity, params, key) {
    const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 24);
    const lockFile = path.join(this.lockDir, hash + '.lock.json');
    const record = {
      pid: process.pid, instanceId: INSTANCE_ID, acquiredAt: new Date().toISOString(),
      ...identity, ...metadata(params),
    };
    publish(lockFile, record, true);
    const entry = { ...record, lockFile };
    this.held.set(this.held.has(record.taskId) ? lockFile : record.taskId, entry);
    return entry;
  }

  updateLockMeta(taskId, patch) {
    return this.gate(() => {
      let updated = false;
      for (const entry of this.held.values()) {
        if (entry.taskId !== taskId) continue;
        const { lockFile, ...record } = entry;
        const changes = metadata(patch);
        publish(lockFile, { ...record, ...changes });
        Object.assign(entry, changes);
        updated = true;
      }
      return updated;
    });
  }

  markStopUnconfirmed(taskId, details = {}) {
    return this.updateLockMeta(taskId, {
      ...details, stopUnconfirmed: true,
      stopUnconfirmedReason: details.reason ?? details.stopUnconfirmedReason ?? '未确认子进程退出',
      stopUnconfirmedAt: new Date().toISOString(),
    });
  }

  /** 仅在租约的 sessionId 为空时绑定一次真实会话 ID，避免任意元数据补丁篡改身份。 */
  bindSessionId(taskId, sessionId) {
    if (!taskId || typeof sessionId !== 'string' || !sessionId.trim()) return false;
    return this.gate(() => {
      let updated = false;
      for (const entry of this.held.values()) {
        if (entry.taskId !== taskId || entry.sessionId) continue;
        const { lockFile, ...record } = entry;
        publish(lockFile, { ...record, sessionId });
        entry.sessionId = sessionId;
        updated = true;
      }
      return updated;
    });
  }

  forceRelease(taskId) {
    return this.release(taskId, true);
  }

  /**
   * 释放指定任务持有的工作区锁。
   * 逐条容错清理并在 Windows 短暂占用时有限重试；仅在文件确认移除后删除内存记录。
   * @param {string} taskId
   */
  release(taskId, force = false) {
    if (!force && [...this.held.values()].some(entry => entry.taskId === taskId && entry.stopUnconfirmed)) return false;
    let removed = false;
    const errors = [];
    const entries = [...this.held.entries()].filter(([, entry]) => entry.taskId === taskId);
    for (const [key, entry] of entries) {
      try {
        fs.rmSync(entry.lockFile, { force: true, maxRetries: 3, retryDelay: 20 });
        this.held.delete(key);
        removed = true;
      } catch (cause) {
        if (cause?.code === 'ENOENT' || !fs.existsSync(entry.lockFile)) {
          this.held.delete(key);
          removed = true;
        } else {
          errors.push(Object.assign(
            new Error(`释放锁文件失败 ${entry.lockFile}: ${cause?.message || String(cause)}`, { cause }),
            { code: cause?.code || 'LOCK_RELEASE_FAILED' },
          ));
        }
      }
    }
    if (errors.length > 0) {
      throw Object.assign(
        new Error(errors.map((e) => e.message).join('；'), { cause: errors[0] }),
        { code: errors[0].code || 'LOCK_RELEASE_FAILED', errors },
      );
    }
    return removed;
  }

  scan({ pruneStale = true, slots = false } = {}) {
    const active = [];
    for (const name of fs.readdirSync(this.lockDir).filter(n => n.endsWith('.lock.json'))) {
      const file = path.join(this.lockDir, name);
      try {
        const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!Number.isInteger(meta?.pid) || meta.pid <= 0 || (!slots && !path.isAbsolute(meta.cwd))
          || !meta.taskId || (meta.mode !== undefined && !['read','write'].includes(meta.mode))
          || (meta.compareKey && meta.compareKey !== (process.platform === 'win32' ? meta.cwd.toLowerCase() : meta.cwd))) {
          throw new Error('invalid lock metadata');
        }
        if (isProcessAlive(meta.pid) || isProcessAlive(meta.childPid)) active.push(slots ? meta : { ...meta, mode: meta.mode || 'write' });
        else if (pruneStale) fs.unlinkSync(file);
      } catch (cause) {
        if (cause.code === 'ENOENT' && !fs.lstatSync(file, { throwIfNoEntry: false })) continue;
        throw Object.assign(new Error('Unsafe lock ' + file + ': ' + cause.message, { cause }),
          { code: cause.code || 'INVALID_LOCK' });
      }
    }
    return active;
  }

  releaseAll() {
    const errors = [];
    for (const taskId of new Set([...this.held.values()].map(entry => entry.taskId))) {
      try {
        this.release(taskId);
      } catch (err) {
        errors.push(err);
      }
    }
    if (errors.length > 0) {
      throw Object.assign(
        new Error(errors.map((e) => e.message).join('；'), { cause: errors[0] }),
        { code: errors[0].code || 'LOCK_RELEASE_FAILED', errors },
      );
    }
  }
}

export class WorkspaceLockManager extends LeaseStore {
  /** 判断当前进程是否仍持有指定任务的任意锁（兼容主锁已释放、额外目录锁残留的多键场景） */
  #hasHeldTask(taskId) {
    for (const entry of this.held.values()) {
      if (entry.taskId === taskId) return true;
    }
    return false;
  }

  /**
   * 尝试为任务获取指定目录的读写锁（mode: 'read' | 'write'，默认 'write'）。
   * 若存在不兼容的重叠目录占用，抛出带有 code='WORKSPACE_BUSY' 的错误。
   * @param {{ taskId: string, sessionId: string, cwd: string, mode?: 'read' | 'write', executor?: string | null }} params
   */
  acquire({ taskId, sessionId, cwd, roots = [], mode = 'write', executor = null, ...params }) {
    if (!['read', 'write'].includes(mode)) {
      throw new Error(`非法的工作区锁模式：${mode}（仅支持 read 或 write）。`);
    }
    // Checking directory overlap and publishing the lease must be atomic across
    // processes, including tasks targeting different paths in the same tree.
    return this.gate(() => {
      const existing = [...this.held.values()].find(entry => entry.taskId === taskId);
      if (existing) throw busy(existing, cwd, mode, true);
      try {
        const primary = this.#acquire({ taskId, sessionId, cwd, mode, executor, params });
        for (const root of roots) this.#acquire({ taskId, sessionId, cwd: root, mode, executor, params });
        return primary;
      } catch (error) {
        try {
          this.forceRelease(taskId);
        } catch (releaseErr) {
          error.message += `；锁回滚失败：${releaseErr?.message || String(releaseErr)}`;
        }
        throw error;
      }
    });
  }

  async acquireAsync(params) {
    return waitForLease(() => this.acquire(params), 'WORKSPACE_BUSY', params.waitForLockMs);
  }

  #acquire({ taskId, sessionId, cwd, mode, executor, params }) {
    const { canonical, compareKey } = canonicalizeDirectory(cwd);
    for (const active of this.held.values()) {
      if (active.taskId === taskId || !directoriesOverlap(compareKey, active.compareKey)) continue;
      if (mode !== 'read' || active.mode !== 'read') throw busy(active, canonical, mode);
    }

    // 2. 扫描并清理跨进程锁文件中的僵尸锁，检查是否与其他活进程冲突
    for (const meta of this.scan({ pruneStale: true })) {
      if (meta.taskId === taskId && meta.pid === process.pid && this.#hasHeldTask(taskId)) continue;
      if (meta.taskId === taskId) throw busy(meta, canonical, mode, true);
      const otherKey = process.platform === 'win32'
        ? String(meta.compareKey || meta.cwd || '').toLowerCase()
        : String(meta.compareKey || meta.cwd || '');
      const otherMode = meta.mode === 'read' ? 'read' : 'write';
      if (otherKey && directoriesOverlap(compareKey, otherKey) && !(mode === 'read' && otherMode === 'read')) {
        throw busy(meta, canonical, mode);
      }
    }

    return this.saveLease({
      taskId, sessionId, cwd: canonical, compareKey, mode, ...(executor ? { executor } : {}),
    }, params, compareKey + ':' + taskId);
  }

  listActiveLocks() {
    // 纯只读观察跳过 SQLite 写事务门禁，避免高频状态快照阻塞真正的 acquire()
    return this.scan({ pruneStale: false });
  }

}
