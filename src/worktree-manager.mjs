/**
 * Git Worktree 隔离管理器。
 *
 * 职责：
 * 1. 为需要同仓并发写入的任务在独立状态目录下创建独立 Git worktree 与专属分支。
 * 2. 在任务结束时巡检 worktree 的变更文件与提交差异，保留成果供主控验收合并。
 * 3. 提供安全可控的 worktree 与分支清理能力。
 */

import { promisify } from 'node:util';
import { execFile, execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { publish } from './atomic-json.mjs';
import { randomUUID } from 'node:crypto';
import { WorkspaceLockManager, canonicalizeDirectory, directoriesOverlap, isProcessAlive } from './workspace-lock.mjs';
import { isWithinDirectory, pathKey } from './context-files.mjs';
import { resolveWorktreeGcEnabled } from './config.mjs';

const TASK_ID_RE = /^task-[\da-f-]+$/i;
const DEFAULT_GIT_TIMEOUT_MS = 60_000;
const DEFAULT_GIT_HEAVY_TIMEOUT_MS = 180_000;

/** 判断是否为耗时较长的 worktree add / remove 磁盘操作。 */
function isHeavyGitCommand(args) {
  const idx = Array.isArray(args) ? args.indexOf('worktree') : -1;
  return idx >= 0 && ['add', 'remove'].includes(args[idx + 1]);
}

/** 解析单条 Git 命令生效的超时时间（支持显式参数与 AGENT_LEAD_GIT_TIMEOUT_MS 覆盖）。 */
function resolveGitTimeoutMs(args, gitOptions = {}, env = process.env) {
  if (Number.isInteger(gitOptions.timeout) && gitOptions.timeout > 0) return gitOptions.timeout;
  const rawEnv = env?.AGENT_LEAD_GIT_TIMEOUT_MS;
  const envTimeout = /^\d+$/.test(String(rawEnv || '').trim()) ? Number(rawEnv) : null;
  const baseTimeout = envTimeout && Number.isSafeInteger(envTimeout) && envTimeout > 0
    ? envTimeout
    : DEFAULT_GIT_TIMEOUT_MS;
  return isHeavyGitCommand(args) ? Math.max(baseTimeout, DEFAULT_GIT_HEAVY_TIMEOUT_MS) : baseTimeout;
}

/**
 * 限制同步 Git 命令的等待时间与输出大小，原始模式保留分隔符。
 */
function runGit(args, raw = false, options = {}) {
  const timeout = resolveGitTimeoutMs(args, options);
  const maxBuffer = options.maxBuffer ?? 16 * 1024 * 1024;
  const result = execFileSync('git', args, {
    encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout, maxBuffer,
  });
  return raw ? result : result.trimEnd();
}

const execute = promisify(execFile);
async function runGitAsync(args, raw, options) {
  const timeout = resolveGitTimeoutMs(args, options);
  try {
    const { stdout } = await execute('git', args, {
      encoding: 'utf8', windowsHide: true, timeout, maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
    });
    return raw ? stdout : stdout.trimEnd();
  } catch (err) {
    if (err.killed) throw Object.assign(new Error('Git 命令超时（' + timeout + ' ms）', { cause: err }), { code: 'ETIMEDOUT' });
    err.status = err.code;
    throw err;
  }
}

// 同步 CLI 和异步 MCP 共用同一套校验、回滚和锁生命周期。将执行异常送回生成器的原始调用点。
function drive(steps, run) {
  function advance(method, value) {
    for (;;) {
      const step = steps[method](value);
      if (step.done) return step.value;
      try {
        value = run(step.value);
        if (value instanceof Promise) return value.then(v => advance('next', v), e => advance('throw', e));
        method = 'next';
      } catch (err) {
        method = 'throw';
        value = err;
      }
    }
  }
  return advance('next');
}

function* gitCommand(args, raw = false) {
  return yield { args, raw };
}

const now = () => new Date().toISOString();
const expiry = (date, days) => days ? new Date(Date.parse(date) + days * 86400000).toISOString() : null;
const same = (a,b) => pathKey(path.resolve(a)) === pathKey(path.resolve(b));
const real = dir => fs.realpathSync.native(dir);

function* status(root, ignored = false) {
  const fields = (yield* gitCommand(['-C', root, 'status', '--porcelain=v1', '-z', '--untracked-files=all',
    '--ignore-submodules=none', ...(ignored ? ['--ignored'] : [])], true)).split('\0');
  const entries = [];
  for (let i = 0; i < fields.length; i++) {
    if (!fields[i]) continue;
    const code = fields[i].slice(0, 2);
    entries.push({ status: code, path: fields[i].slice(3) });
    if (/[RC]/.test(code)) i++;
  }
  return entries;
}

function* ancestor(dir, commit, ref) {
  try {
    yield* gitCommand(['-C', dir, 'merge-base', '--is-ancestor', commit, ref]);
    return true;
  } catch (err) {
    if (err.status === 1) return false;
    throw err;
  }
}

export class WorktreeManager {
  /**
   * @param {string} worktreesDir worktree 与元数据存放根目录（应在独立状态目录下）
   * @param {WorkspaceLockManager} [locks] 工作区互斥锁管理器
   * @param {Function} [gitRunner] 可选的 Git 执行函数（用于离线测试注入）
   * @param {{timeout?: number, maxBuffer?: number}} [gitOptions] 超时毫秒数与输出字节上限
   */
  constructor(worktreesDir, locks = new WorkspaceLockManager(path.resolve(worktreesDir, '../locks')), gitRunner = runGit, gitOptions = {}) {
    this.locks = locks;
    this.repoLocks = new WorkspaceLockManager(path.join(locks.lockDir, 'git-repo'));
    this._runGitAsync = gitRunner === runGit
      ? (args, raw) => runGitAsync(args, raw, gitOptions)
      : async (args, raw) => this._runGit(args, raw);
    this._runGit = (args, raw = false) => {
      const effectiveTimeout = resolveGitTimeoutMs(args, gitOptions);
      try {
        return gitRunner(args, raw, { ...gitOptions, timeout: effectiveTimeout });
      } catch (err) {
        if (err.code !== 'ETIMEDOUT') throw err;
        const message = 'Git 命令超时（' + effectiveTimeout + ' ms）：' + err.message;
        throw Object.assign(new Error(message, { cause: err }), { code: err.code });
      }
    };
    const resolved = path.resolve(worktreesDir);
    fs.mkdirSync(resolved, { recursive: true });
    this.worktreesDir = fs.realpathSync.native(resolved);
  }

  /**
   * 校验 taskId 格式，防止路径穿越。
   * @param {string} taskId
   */
  validateTaskId(taskId) {
    if (typeof taskId !== 'string' || !TASK_ID_RE.test(taskId)) {
      throw new Error(`无效的任务 ID：${String(taskId)}`);
    }
  }

  #run(steps, asynchronous = false) {
    return drive(steps, ({ args, raw, lease }) => {
      if (!lease) return asynchronous ? this._runGitAsync(args, raw) : this._runGit(args, raw);
      if (asynchronous) return this.repoLocks.acquireAsync({ ...lease, waitForLockMs: 120000 });
      const deadline = Date.now() + 120000;
      for (;;) {
        try { return this.repoLocks.acquire(lease); }
        catch (err) {
          if (err.code !== 'WORKSPACE_BUSY' || err.conflict?.pid === process.pid || Date.now() >= deadline) throw err;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
        }
      }
    });
  }

  inspectRepoStatus(...args) { return this.#run(this.#inspectRepoStatus(...args)); }
  async inspectRepoStatusAsync(...args) { return this.#run(this.#inspectRepoStatus(...args), true); }
  create(...args) { return this.#run(this.#create(...args)); }
  async createAsync(...args) { return this.#run(this.#create(...args), true); }
  inspect(...args) { return this.#run(this.#inspect(...args)); }
  async inspectAsync(...args) { return this.#run(this.#inspect(...args), true); }
  list(...args) { return this.#run(this.#list(...args)); }
  async listAsync(...args) { return this.#run(this.#list(...args), true); }
  cleanup(...args) { return this.#run(this.#cleanup(...args)); }
  async cleanupAsync(...args) { return this.#run(this.#cleanup(...args), true); }
  cleanupExpired(...args) { return this.#run(this.#cleanupExpired(...args)); }
  async cleanupExpiredAsync(...args) { return this.#run(this.#cleanupExpired(...args), true); }

  *#repoBase(cwd) {
    const { canonical: baseCwd } = canonicalizeDirectory(cwd);

    let repoRoot, gitCommonDir;
    try {
      repoRoot = fs.realpathSync.native(
        path.resolve((yield* gitCommand(['-C', baseCwd, 'rev-parse', '--show-toplevel']))),
      );
      gitCommonDir = fs.realpathSync.native(
        path.resolve((yield* gitCommand(['-C', baseCwd, 'rev-parse', '--path-format=absolute', '--git-common-dir']))),
      );
    } catch (error) {
      const err = new Error(
        `目标目录 ${baseCwd} 不是包含有效 HEAD 提交的 Git 仓库，无法创建 worktree 隔离环境：${error?.message || error}`,
      );
      err.code = 'WORKTREE_NOT_GIT_REPO';
      throw err;
    }

    const relSubdir = path.relative(repoRoot, baseCwd);
    return { repoRoot, gitCommonDir, baseCwd, relSubdir };
  }

  /** 检查整个仓库，状态命令失败时禁止派发。 */
  *#inspectRepoStatus(cwd) {
    const base = yield* this.#repoBase(cwd);
    const owner = randomUUID();
    yield { lease: { taskId: owner, cwd: base.gitCommonDir } };
    try {
      return yield* this.#baseline(base, null);
    } finally { this.repoLocks.release(owner); }
  }

  *#baseline(base, commit) {
    let baseBranch = null;
    try { baseBranch = (yield* gitCommand(['-C', base.repoRoot, 'symbolic-ref', '--quiet', 'HEAD'])).replace(/^refs\/heads\//, ''); }
    catch (err) { if (err.status !== 1) throw err; }
    let baseCommit = commit;
    try { baseCommit ??= yield* gitCommand(['-C', base.repoRoot, 'rev-parse', 'HEAD']); }
    catch (cause) {
      throw Object.assign(new Error('仓库没有有效 HEAD 提交：' + cause.message, { cause }), { code: 'WORKTREE_NOT_GIT_REPO' });
    }
    try {
      const entries = (yield* status(base.repoRoot, false));
      return { ...base, baseCommit, baseBranch, dirty: entries.length > 0, entries };
    } catch (cause) {
      throw Object.assign(new Error(`无法检查仓库状态：${cause.message}`, { cause }), {
        code: 'WORKTREE_GIT_STATUS_FAILED',
      });
    }
  }

  /** 校验工作树实际执行子目录存在、为真实目录且未解析到工作树之外。 */
  assertEffectiveCwd(worktreeRoot, effectiveCwd) {
    const outOfBounds = (reason) => Object.assign(new Error(`工作树执行目录越界或无效（${reason}）：${effectiveCwd}`), {
      code: 'WORKTREE_PATH_OUT_OF_BOUNDS',
    });
    let canonicalRoot;
    let effectiveReal;
    try {
      canonicalRoot = real(worktreeRoot);
    } catch {
      throw outOfBounds('root_unreadable');
    }
    if (!same(canonicalRoot, worktreeRoot)) throw outOfBounds('root_mismatch');
    try {
      effectiveReal = real(effectiveCwd);
    } catch {
      throw outOfBounds('missing_or_unreadable');
    }
    if (!fs.statSync(effectiveReal).isDirectory()) throw outOfBounds('not_directory');
    if (!same(effectiveReal, effectiveCwd)) throw outOfBounds('symlink_or_alias');
    if (!same(canonicalRoot, effectiveReal) && !isWithinDirectory(canonicalRoot, effectiveReal)) {
      throw outOfBounds('outside_worktree');
    }
    return effectiveReal;
  }

  /** 始终从固定提交创建工作树，避免检查后 HEAD 移动。 */
  *#create({ taskId, executor, cwd, baseCommit = null, allowDirtyBase = true, title, prompt, ttlDays = 7, pinned = false }) {
    this.validateTaskId(taskId);
    if (!Number.isInteger(ttlDays) || ttlDays < 0 || ttlDays > 36500 || typeof pinned !== 'boolean') throw new Error('Invalid TTL/pinned');
    if (!same(real(this.worktreesDir), this.worktreesDir) || fs.existsSync(this.#metaPath(taskId))
      || fs.lstatSync(path.join(this.worktreesDir,taskId), { throwIfNoEntry: false })) throw new Error('Unsafe worktree destination');
    const location = yield* this.#repoBase(cwd);
    const owner = randomUUID();
    yield { lease: { taskId: owner, cwd: location.gitCommonDir } };
    try {
      const base = yield* this.#baseline(location, baseCommit);
      if (base.dirty && !allowDirtyBase) throw Object.assign(new Error('主仓库存在未提交改动：' +
        base.entries.slice(0, 10).map(e => e.path).join('、')), { code: 'WORKTREE_UNSYNCED_CHANGES' });
      return yield* this.#add(base, { taskId, executor, title, prompt, ttlDays, pinned });
    } finally { this.repoLocks.release(owner); }
  }

  *#add(base, { taskId, executor, title, prompt, ttlDays, pinned }) {
    const { baseBranch } = base;
    const { repoRoot, relSubdir } = base;
    const safeExecutor = String(executor || 'agent').replace(/[^a-z0-9_-]/gi, '').toLowerCase() || 'agent';
    const branch = `agent/${safeExecutor}-${taskId}`;
    const worktreeRoot = path.join(this.worktreesDir, taskId);

    fs.mkdirSync(this.worktreesDir, { recursive: true });
    // Both metadata publication and rollback locks require hard links. Fail
    // before creating a branch on filesystems that cannot publish either.
    const probe = path.join(this.worktreesDir, '.publish-' + randomUUID());
    try {
      publish(probe, {}, true);
      fs.unlinkSync(probe);
    } catch (cause) {
      throw new Error('工作树登记预检失败，请检查状态目录写入和硬链接权限：' + cause.message, { cause });
    }
    try {
      (yield* gitCommand(['-C', repoRoot, 'worktree', 'add', '-b', branch, worktreeRoot, base.baseCommit]));
    } catch (error) {
      // 安全检查 git worktree add 是否已产生部分创建残留，仅清理确认为本轮干净创建的资源。
      const residuals = [];
      try {
        if (fs.lstatSync(worktreeRoot, { throwIfNoEntry: false })) {
          const m = { ...base, taskId, executor: safeExecutor, branch, worktreeRoot,
            effectiveCwd: path.join(worktreeRoot, relSubdir) };
          const isDeregistered = yield* this.#isDeregisteredEmptyDir(repoRoot, worktreeRoot);
          if (isDeregistered) {
            try { fs.rmdirSync(worktreeRoot); } catch { residuals.push(`目录=${worktreeRoot}`); }
          } else {
            let cleaned = false;
            try {
              const check = yield* this.#inspect(m);
              if (!(yield* this.#verify(m, worktreeRoot, { checkEffectiveCwd: false }))
                && check.state === 'clean' && check.headCommit === base.baseCommit) {
                yield* gitCommand(['-C', repoRoot, 'worktree', 'remove', worktreeRoot]);
                cleaned = true;
              }
            } catch { /* 无法确认安全时保留并写入诊断 */ }
            if (!cleaned) residuals.push(`目录=${worktreeRoot}`);
          }
        }
      } catch { residuals.push(`目录=${worktreeRoot}`); }
      try {
        const refCommit = yield* gitCommand(['-C', repoRoot, 'rev-parse', '--verify', `refs/heads/${branch}`]);
        if (refCommit === base.baseCommit) {
          try { yield* gitCommand(['-C', repoRoot, 'branch', '-d', branch]); }
          catch { residuals.push(`分支=${branch}`); }
        } else if (refCommit) {
          residuals.push(`分支=${branch}`);
        }
      } catch { /* 分支不存在，无残留 */ }
      const note = residuals.length ? `；检测到未自动清理的部分创建残留：${residuals.join('，')}` : '';
      throw new Error(
        `创建 Git worktree 失败（repo=${repoRoot}, branch=${branch}）：${error?.message || error}${note}`,
      );
    }

    try {
      const canonicalRoot = fs.realpathSync.native(worktreeRoot);
      const effectiveCwd = path.join(canonicalRoot, relSubdir);
      this.assertEffectiveCwd(canonicalRoot, effectiveCwd);
      const createdAt = now();
      const meta = {
        schemaVersion: 1, worktreeId: taskId, baseBranch, dirtyBase: base.dirty,
        title: (title?.trim() || prompt?.trim().split(/\r?\n/)[0] || taskId).slice(0, 120),
        changedFiles: [], changedFilesCount: 0,
        summary: '', lastUsedAt: createdAt, lastTaskId: null, lastTaskStatus: null,
        ttlDays, pinned, expiresAt: expiry(createdAt, ttlDays), lastInspection: null,
        taskId,
        executor: safeExecutor,
        repoRoot,
        baseCwd: base.baseCwd,
        baseCommit: base.baseCommit,
        worktreeRoot: canonicalRoot,
        effectiveCwd,
        branch,
        createdAt,
        kept: true,
      };
      publish(this.#metaPath(taskId), meta, true);
      return meta;
    } catch (error) {
      // 此时可能没有元数据，只依据本轮创建参数核验并回滚。
      const owner = 'rollback-' + randomUUID();
      try {
        this.locks.acquire({ taskId: owner, cwd: worktreeRoot });
        const m = { ...base, taskId, executor: safeExecutor, branch, worktreeRoot,
          effectiveCwd: path.join(worktreeRoot, relSubdir) };
        const check = (yield* this.#inspect(m));
        if ((yield* this.#verify(m, worktreeRoot, { checkEffectiveCwd: false })) || check.state !== 'clean' || check.headCommit !== base.baseCommit
          || this.#active(worktreeRoot)) throw new Error('Unsafe startup rollback');
        (yield* gitCommand(['-C', repoRoot, 'worktree', 'remove', worktreeRoot]));
        (yield* gitCommand(['-C', repoRoot, 'branch', '-d', branch]));
      } catch (cause) {
        error.message += ' rollback failed ' + worktreeRoot + ' ' + branch + ': ' + cause.message;
      } finally {
        this.locks.release(owner);
      }
      throw error;
    }
  }

  *#inspect(meta) {
    const root = meta.worktreeRoot;
    const git = (...args) => gitCommand(['-C', root, ...args]);
    const result = {
      inspectedAt: now(), exists: fs.existsSync(root), state: 'unknown', dirty: null,
      changedFiles: [], changedFilesCount: null, uncommittedFilesCount: null,
      diffStat: '', headCommit: null, mergeState: 'unknown', error: null,
    };
    try {
      if (!/^(?:[a-f\d]{40}|[a-f\d]{64})$/.test(meta.baseCommit)) throw new Error('Invalid base commit');
      result.headCommit = (yield* git('rev-parse', 'HEAD'));
      const entries = (yield* status(root, true));
      const changes = entries.filter(e => e.status !== '!!');
      const files = new Set((yield* gitCommand(['-C', root, 'diff', '--name-only', '-z', meta.baseCommit, '--'], true))
        .split('\0').filter(Boolean));
      for (const e of changes) if (e.status === '??') files.add(e.path);
      result.diffStat = (yield* git('-c', 'core.quotePath=false', 'diff', '--stat', meta.baseCommit, '--'));
      if (typeof meta.baseBranch === 'string' && meta.baseBranch) {
        const ref = 'refs/heads/' + meta.baseBranch;
        (yield* git('check-ref-format', ref));
        if (!(yield* ancestor(root, meta.baseCommit, ref))) throw new Error('Base history changed');
        result.mergeState = (yield* ancestor(root, result.headCommit, ref)) ? 'merged' : 'unmerged';
      } else if (meta.baseBranch === null) {
        if (result.headCommit === meta.baseCommit) {
          result.mergeState = 'merged';
        } else {
          const repoHead = (yield* gitCommand(['-C', meta.repoRoot, 'rev-parse', 'HEAD']));
          result.mergeState = (yield* ancestor(root, result.headCommit, repoHead)) ? 'merged' : 'unmerged';
        }
      }
      const ignored = entries.some(e => e.status === '!!');
      return { ...result, state: entries.length ? 'dirty' : 'clean', dirty: Boolean(entries.length),
        ignored, untracked: changes.some(e => e.status === '??'), uncommittedFilesCount: changes.length,
        changedFiles: [...files].slice(0, 50), changedFilesCount: files.size };
    } catch (err) {
      return { ...result, error: err.message };
    }
  }

  #metaPath(id) {
    this.validateTaskId(id);
    return path.join(this.worktreesDir, id + '.meta.json');
  }

  get(id) {
    const file = this.#metaPath(id);
    if (!fs.existsSync(file)) return null;
    if (fs.lstatSync(file).isSymbolicLink()) throw new Error('Linked metadata');
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }

  #ids() {
    return fs.readdirSync(this.worktreesDir).filter(n => n.endsWith('.meta.json')).map(n => n.slice(0,-10));
  }

  findByCwd(cwd) {
    if (!cwd) return null;
    for (const id of this.#ids()) {
      const root = path.join(this.worktreesDir, id);
      if (!isWithinDirectory(root, cwd) && !same(root, cwd)) continue;
      const meta = this.get(id);
      if (meta.taskId !== id || !same(root, meta.worktreeRoot)) throw new Error('INVALID_METADATA');
      return meta;
    }
    return null;
  }

  /** 巡检在锁外完成，进入短事务后重新读取并合并最新记录。 */
  recordUsage(task, summary, inspected) {
    const id = task.worktree.taskId;
    const readCurrent = () => {
      const m = this.get(id);
      if (!m || m.taskId !== id || !same(m.worktreeRoot, task.worktree.worktreeRoot)) throw new Error('INVALID_METADATA');
      return m;
    };
    const finished = task.status !== 'running';
    const inspection = finished ? inspected ?? this.inspect(readCurrent()) : null;
    const lastUsedAt = finished ? task.finishedAt : task.startedAt;
    const gate = new DatabaseSync(this.worktreesDir + '.usage.sqlite');
    try {
      gate.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
      const m = readCurrent();
      const completing = finished && m.lastTaskId === task.taskId && m.lastTaskStatus === 'running';
      if (m.schemaVersion === 1 && m.worktreeId === id &&
          (completing || Date.parse(lastUsedAt) >= Date.parse(m.lastUsedAt))) {
        Object.assign(m, { lastTaskId: task.taskId, lastTaskStatus: task.status, lastUsedAt,
          expiresAt: expiry(lastUsedAt, m.ttlDays), lastInspection: inspection });
        if (finished) {
          m.summary = (summary || '').slice(0, 500);
          m.changedFiles = inspection.changedFiles;
          m.changedFilesCount = inspection.changedFilesCount;
        }
        publish(this.#metaPath(id), m);
      }
      gate.exec('COMMIT');
      Object.assign(task.worktree, m, inspection);
    } finally {
      gate.close();
    }
  }

  #active(root) {
    for (const track of ['..', '../codex']) {
      const dir = path.resolve(this.worktreesDir, track);
      const instances = path.join(dir, 'instances');
      let instanceFiles = [];
      try {
        instanceFiles = fs.readdirSync(instances).filter(n => /^[\w-]+\.json$/.test(n))
          .map(n => path.join(instances, n));
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      const files = [...instanceFiles, path.join(dir, 'orchestrator-state.json')];
      for (const file of files) {
        let raw;
        try {
          raw = fs.readFileSync(file, 'utf8');
        } catch (err) {
          // 仅容忍并发回收导致的 ENOENT；损坏或无权读取必须继续保守拒绝清理。
          if (err?.code === 'ENOENT') continue;
          throw err;
        }
        const snap = JSON.parse(raw);
        if (isProcessAlive(snap.pid) && snap.tasks?.some(t => t.status === 'running' &&
          (t.worktree?.worktreeRoot === root || (t.cwd && directoriesOverlap(pathKey(root), pathKey(t.cwd)))))) return true;
      }
    }
    return false;
  }

  *#verify(m, root, { checkEffectiveCwd = true, recovered = false } = {}) {
    const { repoRoot, baseCwd, effectiveCwd, branch, executor, taskId } = m;
    if (![repoRoot,baseCwd,effectiveCwd].every(p => typeof p === 'string' && path.isAbsolute(p))
      || !same(real(this.worktreesDir), this.worktreesDir) || (!recovered && !same(real(root), root))
      || !same(real(repoRoot), repoRoot) || !same(real(baseCwd), baseCwd)
      || (!recovered && checkEffectiveCwd && !same(real(effectiveCwd), effectiveCwd))
      || !(same(repoRoot,baseCwd) || isWithinDirectory(repoRoot,baseCwd))
      || !same(effectiveCwd, path.join(root,path.relative(repoRoot,baseCwd)))
      || !same((yield* gitCommand(['-C',repoRoot,'rev-parse','--show-toplevel'])), repoRoot)) return 'PATH_MISMATCH';
    if (!/^[a-z0-9_-]+$/.test(executor) || branch !== 'agent/' + executor + '-' + taskId
      || m.baseBranch === branch) return 'BRANCH_MISMATCH';
    if (recovered) return (yield* this.#isDeregisteredEmptyDir(repoRoot, root)) ? null : 'PATH_MISMATCH';
    if (!same((yield* gitCommand(['-C',root,'rev-parse','--show-toplevel'])), root)
      || !same(real((yield* gitCommand(['-C',root,'rev-parse','--path-format=absolute','--git-common-dir']))),
        real((yield* gitCommand(['-C',repoRoot,'rev-parse','--path-format=absolute','--git-common-dir']))))
      || !fs.lstatSync(path.join(root,'.git')).isFile()) return 'PATH_MISMATCH';
    const registry = (yield* gitCommand(['-C',repoRoot,'worktree','list','--porcelain','-z'],true))
      .split('\0\0').map(r => r.split('\0')).find(r => r[0].startsWith('worktree ') && same(r[0].slice(9),root));
    if (!registry || registry.some(x => /^locked|^prunable/.test(x))) return 'PATH_MISMATCH';
    if (!registry.includes('branch refs/heads/' + branch)
      || (yield* gitCommand(['-C',root,'symbolic-ref','HEAD'])) !== 'refs/heads/' + branch) return 'BRANCH_MISMATCH';
    const flags = (yield* gitCommand(['-C',root,'ls-files','-v','-z'],true));
    if (/(^|\0)[a-zS] /.test(flags)) return 'INSPECTION_FAILED';
    return null;
  }

  *#review(id, { inspect, expiredOnly, owner, force, rollback } = {}) {
    const reasons = new Set();
    const root = path.join(this.worktreesDir,id);
    let m, check, expired = false, recovered = false;
    try {
      m = this.get(id);
      // 恢复标记只能来自本次巡检，不能信任磁盘上的同名字段。
      if (m) delete m.recoveredFromPartialCleanup;
      if (!m || m.taskId !== id || !m.worktreeRoot || m.kept !== true || !m.executor) reasons.add('INVALID_METADATA');
      if (m?.schemaVersion !== 1) reasons.add('LEGACY_UNVERIFIED');
      else if (m.worktreeId !== id || typeof m.pinned !== 'boolean' || !Number.isInteger(m.ttlDays)
        || m.ttlDays < 0 || !Number.isFinite(Date.parse(m.lastUsedAt))
        || expiry(m.lastUsedAt,m.ttlDays) !== m.expiresAt) reasons.add('INVALID_METADATA');
      if (!m?.worktreeRoot || !path.isAbsolute(m.worktreeRoot) || !same(m.worktreeRoot,root)) reasons.add('PATH_MISMATCH');
      if (m?.schemaVersion === 1 && (typeof m.title !== 'string' || typeof m.summary !== 'string'
        || !Number.isFinite(Date.parse(m.createdAt)) || !Object.hasOwn(m, 'lastTaskId')
        || !Object.hasOwn(m, 'lastTaskStatus') || !Object.hasOwn(m, 'lastInspection'))) reasons.add('INVALID_METADATA');
      if (!inspect && m?.lastTaskStatus === 'running') reasons.add('ACTIVE_LOCK');
      if (m?.pinned && !rollback) reasons.add('PINNED');
      expired = Boolean(m?.expiresAt && Date.parse(m.expiresAt) <= Date.now());
      if (expiredOnly && !expired) reasons.add('NOT_EXPIRED');
      if (!inspect) reasons.add('NOT_INSPECTED');
      else if (!reasons.has('PATH_MISMATCH') && !reasons.has('INVALID_METADATA')
        && !(expiredOnly && (reasons.has('LEGACY_UNVERIFIED') || !expired))) {
        const stat = fs.lstatSync(root, { throwIfNoEntry: false });
        recovered = m.schemaVersion === 1 && (!stat || (stat.isDirectory() && !stat.isSymbolicLink() && !fs.readdirSync(root).length));
        const mismatch = (yield* this.#verify(m, root, { recovered }));
        if (mismatch) reasons.add(mismatch);
        else if (recovered) {
          if (rollback && m.lastTaskId) reasons.add('INVALID_METADATA');
        } else {
          check = (yield* this.#inspect(m));
          if (check.state === 'unknown') reasons.add('INSPECTION_FAILED');
          if (!force && check.dirty) {
            reasons.add('DIRTY_WORKTREE');
            if (check.untracked) reasons.add('UNTRACKED_FILES');
            if (check.ignored) reasons.add('IGNORED_FILES');
          }
          if (rollback) {
            if (check.headCommit !== m.baseCommit || m.lastTaskId) reasons.add('INVALID_METADATA');
          } else {
            if (check.mergeState === 'unknown') reasons.add('UNKNOWN_BASE');
            if (check.mergeState === 'unmerged') reasons.add('UNMERGED_COMMITS');
          }
        }
        if (this.#active(root) || this.locks.listActiveLocks().some(l => l.taskId !== owner &&
          directoriesOverlap(pathKey(root),pathKey(l.cwd)))) reasons.add('ACTIVE_LOCK');
      }
    } catch (err) {
      reasons.add(m ? 'INSPECTION_FAILED' : 'INVALID_METADATA');
      check = { state: 'unknown', error: err.message };
    }
    return { ...m, worktreeId: id, exists: fs.existsSync(root), expired, pinned: m?.pinned === true,
      state: check?.state || 'unknown', mergeState: check?.mergeState || 'unknown',
      ...(check ? { lastInspection: check } : {}),
      ...(recovered && !reasons.size ? { recoveredFromPartialCleanup: true } : {}),
      cleanupEligible: !reasons.size, protectionReasons: [...reasons] };
  }

  *#list({ cwd, inspect = false, expiredOnly = false } = {}) {
    const results = [];
    for (const id of this.#ids()) {
      if (cwd) {
        let m;
        try { m = this.get(id); } catch { continue; }
        if (!m || ![m.baseCwd, m.repoRoot, m.worktreeRoot, m.effectiveCwd].some(p => typeof p === 'string' && same(p, cwd))) continue;
      }
      results.push(yield* this.#review(id, { inspect, expiredOnly }));
    }
    return results
      .sort((a,b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  /** 仅接受缺失或真实空目录，且必须从有效的 Git 列表确认注销。 */
  *#isDeregisteredEmptyDir(repoRoot, root) {
    const stat = fs.lstatSync(root, { throwIfNoEntry: false });
    if (stat && (stat.isSymbolicLink() || !stat.isDirectory() || !same(real(root), root) || fs.readdirSync(root).length)) return false;
    const listed = (yield* gitCommand(['-C', repoRoot, 'worktree', 'list', '--porcelain', '-z'], true));
    return listed.startsWith('worktree ') && listed.endsWith('\0\0') &&
      listed.split('\0\0').filter(Boolean).every(record => {
        const field = record.split('\0', 1)[0];
        return field.startsWith('worktree ') && path.isAbsolute(field.slice(9)) && !same(field.slice(9), root);
      });
  }

  *#cleanup({ taskId, deleteBranch = false, force = false, expiredOnly = false, dryRun = false }, rollback = false) {
    if (force && (expiredOnly || rollback || force !== true)) throw new Error('Unsafe force');
    const meta = this.get(taskId);
    const root = path.join(this.worktreesDir,taskId);
    if (!meta) throw new Error('未找到任务 ' + taskId + ' 的 worktree 记录。');
    const stat = fs.lstatSync(root, { throwIfNoEntry: false });
    if (!meta.worktreeRoot || !same(root,meta.worktreeRoot) || (stat && (stat.isSymbolicLink() || !same(real(root),root)))) {
      throw Object.assign(new Error('PATH_MISMATCH'), { code: 'WORKTREE_PATH_OUT_OF_BOUNDS' });
    }
    const owner = 'cleanup-' + randomUUID();
    let repoLockCwd = meta.repoRoot;
    try {
      repoLockCwd = fs.realpathSync.native(
        path.resolve((yield* gitCommand(['-C', meta.repoRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir']))),
      );
    } catch { /* 仓库不可解析时回退到 meta.repoRoot */ }
    // 缺失目录无法规范化，锁住父目录以阻止并发重建或使用。
    yield { lease: { taskId: owner, cwd: repoLockCwd } };
    try {
      return yield* this.#remove({ owner, root, stat, taskId, deleteBranch, force, expiredOnly, dryRun, rollback });
    } finally { this.repoLocks.release(owner); }
  }

  *#remove({ owner, root, stat, taskId, deleteBranch, force, expiredOnly, dryRun, rollback }) {
    this.locks.acquire({ taskId: owner, cwd: stat ? root : this.worktreesDir, mode: 'write' });
    try {
      const review = (yield* this.#review(taskId, { owner, inspect: true, expiredOnly, rollback, force }));
      if (dryRun) return review;
      if (!review.cleanupEligible) throw Object.assign(new Error([...review.protectionReasons, review.lastInspection?.error].filter(Boolean).join(', ')), {
        code: review.protectionReasons.includes('DIRTY_WORKTREE') ? 'WORKTREE_DIRTY_CLEANUP_REFUSED' : 'WORKTREE_PROTECTED',
        protectionReasons: review.protectionReasons,
      });
      const { repoRoot, worktreeRoot, branch } = review;
      const result = { taskId, repoRoot, worktreeRoot, branch, worktreeRemoved: true, branchDeleted: false };
      let warning;
      if (review.recoveredFromPartialCleanup) {
        result.recoveredFromPartialCleanup = true;
      } else {
        try {
          (yield* gitCommand(['-C', repoRoot, 'worktree','remove', ...(force ? ['--force'] : []), root]));
        } catch (err) {
          if (err.code === 'ETIMEDOUT' || err.code === 'ENOBUFS' || !(yield* this.#isDeregisteredEmptyDir(repoRoot, root))) throw err;
          warning = err.message;
        }
      }
      if (warning || result.recoveredFromPartialCleanup) {
        result.worktreeDeregistered = true;
        try { fs.rmdirSync(root); } catch (err) {
          if (err.code !== 'ENOENT') {
            if (!(yield* this.#isDeregisteredEmptyDir(repoRoot, root))) throw err;
            Object.assign(result, { worktreeRemoved: false, emptyDirRemaining: true, removeWarning: warning || err.message });
          }
        }
      }
      if (deleteBranch) {
        try {
          (yield* gitCommand(['-C',repoRoot,'branch','-d',branch]));
          result.branchDeleted = true;
        } catch (err) { result.branchError = err.message; }
      }
      fs.appendFileSync(path.join(this.worktreesDir,'cleanup.jsonl'),
        JSON.stringify({ schemaVersion: 1, ts: now(), rollback, force, ...result }) + '\n');
      fs.unlinkSync(this.#metaPath(taskId));
      return result;
    } finally {
      this.locks.release(owner);
    }
  }

  *#cleanupExpired({ dryRun = false, force = false } = {}) {
    if (force) throw new Error('Batch force prohibited');
    const results = [];
    for (const m of yield* this.#list({ inspect: true, expiredOnly: true })) {
      if (!m.cleanupEligible || dryRun) results.push(m);
      else {
        try { results.push(yield* this.#cleanup({ taskId: m.worktreeId, expiredOnly: true })); }
        catch (err) { results.push({ ...m, cleanupEligible: false, protectionReasons: err.protectionReasons || ['INSPECTION_FAILED'], error: err.message }); }
      }
    }
    return results;
  }

  maybeGC(asynchronous = false) {
    if (!resolveWorktreeGcEnabled(process.env)) return;
    const marker = path.join(this.worktreesDir,'.gc');
    if (fs.existsSync(marker) && Date.now() - fs.statSync(marker).mtimeMs < 3600000) return;
    const owner = 'gc-' + randomUUID();
    const gate = new WorkspaceLockManager(path.join(this.locks.lockDir, 'gc'));
    gate.acquire({ taskId: owner, cwd: this.worktreesDir });
    try {
      if (fs.existsSync(marker) && Date.now() - fs.statSync(marker).mtimeMs < 3600000) return;
      publish(marker,{ ts: now() });
    } finally { gate.release(owner); }
    return asynchronous ? this.cleanupExpiredAsync() : this.cleanupExpired();
  }
}
