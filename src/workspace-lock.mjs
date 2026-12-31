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

export class WorkspaceLockManager {
  /**
   * @param {string} lockDir 跨进程锁文件存放目录
   */
  constructor(lockDir) {
    this.lockDir = path.resolve(lockDir);
    fs.mkdirSync(this.lockDir, { recursive: true });
    /** @type {Map<string, { taskId: string, sessionId: string, cwd: string, compareKey: string, lockFile: string, acquiredAt: string }>} */
    this.held = new Map();
  }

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
  acquire({ taskId, sessionId, cwd, roots = [], mode = 'write', executor = null }) {
    if (!['read', 'write'].includes(mode)) {
      throw new Error(`非法的工作区锁模式：${mode}（仅支持 read 或 write）。`);
    }
    // Checking directory overlap and publishing the lease must be atomic across
    // processes, including tasks targeting different paths in the same tree.
    return this.#gate(() => {
      if (this.#hasHeldTask(taskId)) throw new Error('WORKSPACE_BUSY: duplicate task');
      try {
        const primary = this.#acquire({ taskId, sessionId, cwd, mode, executor });
        for (const root of roots) this.#acquire({ taskId, sessionId, cwd: root, mode, executor });
        return primary;
      } catch (error) {
        try {
          this.release(taskId);
        } catch (releaseErr) {
          error.message += `；锁回滚失败：${releaseErr?.message || String(releaseErr)}`;
        }
        throw error;
      }
    });
  }

  #gate(fn) {
    const gate = new DatabaseSync(path.join(this.lockDir, 'acquire.sqlite'), { timeout: 5000 });
    try {
      gate.exec('CREATE TABLE IF NOT EXISTS lease_mutex (id INTEGER); BEGIN IMMEDIATE');
      const lease = fn();
      gate.exec('COMMIT');
      return lease;
    } finally {
      gate.close();
    }
  }

  #acquire({ taskId, sessionId, cwd, mode, executor }) {
    const { canonical, compareKey } = canonicalizeDirectory(cwd);

    // 1. 先检查进程内活跃锁
    for (const active of this.held.values()) {
      if (active.taskId === taskId) continue;
      if (!directoriesOverlap(compareKey, active.compareKey)) continue;
      const activeMode = active.mode === 'read' ? 'read' : 'write';
      if (mode === 'read' && activeMode === 'read') continue;
      const err = new Error(
        `工作区目录存在重叠占用（WORKSPACE_BUSY）：当前任务 ${active.taskId}（${activeMode} 锁，会话 ${active.sessionId}）正在使用 ${active.cwd}，与请求的 ${canonical}（${mode} 锁）冲突。`,
      );
      err.code = 'WORKSPACE_BUSY';
      err.conflict = { ...active };
      throw err;
    }

    // 2. 扫描并清理跨进程锁文件中的僵尸锁，检查是否与其他活进程冲突
    for (const meta of this.#scan({ pruneStale: true })) {
      if (meta.taskId === taskId && meta.pid === process.pid && this.#hasHeldTask(taskId)) continue;
      if (meta.taskId === taskId) throw Object.assign(new Error('WORKSPACE_BUSY: duplicate task'), { code: 'WORKSPACE_BUSY' });
      const otherKey = process.platform === 'win32'
        ? String(meta.compareKey || meta.cwd || '').toLowerCase()
        : String(meta.compareKey || meta.cwd || '');
      const otherMode = meta.mode === 'read' ? 'read' : 'write';
      if (otherKey && directoriesOverlap(compareKey, otherKey) && !(mode === 'read' && otherMode === 'read')) {
        const err = new Error(
          `工作区目录已被其他进程占用（WORKSPACE_BUSY）：PID ${meta.pid}（任务 ${meta.taskId}，${otherMode} 锁）正在使用 ${meta.cwd}，与请求的 ${canonical}（${mode} 锁）冲突。`,
        );
        err.code = 'WORKSPACE_BUSY';
        err.conflict = meta;
        throw err;
      }
    }

    // 3. 原子创建本任务的锁文件（wx 标志避免同路径竞态）
    const hash = crypto.createHash('sha256').update(`${compareKey}:${taskId}`).digest('hex').slice(0, 24);
    const lockFile = path.join(this.lockDir, `${hash}.lock.json`);
    const record = {
      pid: process.pid,
      instanceId: INSTANCE_ID,
      taskId,
      sessionId,
      cwd: canonical,
      compareKey,
      mode,
      ...(executor ? { executor } : {}),
      acquiredAt: new Date().toISOString(),
    };
    publish(lockFile, record, true);
    const heldEntry = { ...record, lockFile };
    this.held.set(this.held.has(taskId) ? lockFile : taskId, heldEntry);
    return heldEntry;
  }

  /**
   * 释放指定任务持有的工作区锁。
   * 逐条容错清理并在 Windows 短暂占用时有限重试；仅在文件确认移除后删除内存记录。
   * @param {string} taskId
   */
  release(taskId) {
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

  #scan({ pruneStale = true } = {}) {
    const active = [];
    for (const name of fs.readdirSync(this.lockDir).filter(n => n.endsWith('.lock.json'))) {
      const file = path.join(this.lockDir, name);
      try {
        const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!Number.isInteger(meta?.pid) || meta.pid <= 0 || !path.isAbsolute(meta.cwd)
          || !meta.taskId || (meta.mode !== undefined && !['read','write'].includes(meta.mode))
          || (meta.compareKey && meta.compareKey !== (process.platform === 'win32' ? meta.cwd.toLowerCase() : meta.cwd))) {
          throw new Error('invalid lock metadata');
        }
        if (isProcessAlive(meta.pid)) active.push({ ...meta, mode: meta.mode || 'write' });
        else if (pruneStale) fs.unlinkSync(file);
      } catch (cause) {
        if (cause.code === 'ENOENT' && !fs.lstatSync(file, { throwIfNoEntry: false })) continue;
        throw Object.assign(new Error('Unsafe lock ' + file + ': ' + cause.message, { cause }),
          { code: cause.code || 'INVALID_LOCK' });
      }
    }
    return active;
  }

  listActiveLocks() {
    // 纯只读观察跳过 SQLite 写事务门禁，避免高频状态快照阻塞真正的 acquire()
    return this.#scan({ pruneStale: false });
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
