/**
 * 通用 ACP v1（Agent Client Protocol）JSON-RPC stdio 客户端。
 *
 * 特点：
 * 1. 通过标准 ACP JSON-RPC 2.0 换行分隔协议驱动 OpenCode ACP 或兼容后端（如可选 DSH profile）。
 * 2. 支持 initialize / session/new / session/list / session/resume / session/prompt /
 *    session/cancel / session/close / session/set_config_option。
 * 3. 自动处理服务端下发的 `session/request_permission` 回调与 `session/update` 语义通知。
 * 4. 捕获子进程崩溃与 stderr 诊断缓冲，向上层抛出可恢复的故障事件。
 */

import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import readline from 'node:readline';
import { PACKAGE_VERSION } from './config.mjs';

const DEFAULT_DSH_EXE = process.env.DSH_EXE_PATH || 'DeepSeek Harness.exe';
const DEFAULT_DSH_BIN = process.env.DSH_BIN_PATH || '';
const DEFAULT_DSH_PROFILE = process.env.DSH_PROFILE || 'gemini-lead';

export class DshAcpClient {
  #spawned;

  getChildPid() {
    return this.child?.pid ?? null;
  }

  /**
   * @param {object} [options]
   * @param {string} [options.executable] 可执行程序路径（默认 DeepSeek Harness.exe）
   * @param {string[]} [options.args] 启动参数（默认启动 gemini-lead ACP profile）
   * @param {Record<string, string>} [options.env] 附加环境变量
   * @param {(notification: object) => void} [options.onSessionUpdate] 收到 session/update 通知时的回调
   * @param {(params: object) => Promise<object>} [options.onPermissionRequest] 权限回调
   * @param {(info: { code: number | null, signal: string | null, stderr: string[] }) => void} [options.onExit] 进程退出回调
   */
  constructor(options = {}) {
    this.executable = options.executable || DEFAULT_DSH_EXE;
    this.args = options.args || [
      ...(DEFAULT_DSH_BIN ? ['--expose-internals', DEFAULT_DSH_BIN] : []),
      '--profile',
      options.profile || DEFAULT_DSH_PROFILE,
    ];
    this.extraEnv = options.env || {};
    this.protocolEnvelope = options.protocolEnvelope ?? { jsonrpc: '2.0' };
    this.initializeParams = options.initializeParams;
    this.onNotification = options.onNotification || (() => {});
    this.label = options.label || 'DSH ACP';
    this.onSessionUpdate = options.onSessionUpdate || (() => {});
    this.onPermissionRequest = options.onPermissionRequest || null;
    this.onExit = options.onExit || (() => {});

    /** @type {import('node:child_process').ChildProcessWithoutNullStreams | null} */
    this.child = null;
    this.nextId = 1;
    /** @type {Map<number, { resolve: Function, reject: Function, method: string }>} */
    this.pending = new Map();
    /** @type {string[]} */
    this.stderrRing = [];
    this.initialized = false;
    this.serverInfo = null;
    this.closing = false;
    this.initTimeoutMs = options.initTimeoutMs ?? 60_000;
  }

  /** 是否已启动且进程存活 */
  isAlive() {
    return Boolean(this.child?.pid && this.child.exitCode === null && this.child.signalCode === null && !this.child.killed);
  }

  /** 获取最近的 stderr 诊断日志 */
  getRecentStderr(limit = 40) {
    return this.stderrRing.slice(-limit);
  }

  /** 启动子进程并完成 ACP initialize 握手 */
  async start() {
    if (this.isAlive() && this.initialized) {
      return this.serverInfo;
    }

    this.closing = false;
    this.initialized = false;
    this.stderrRing = [];

    const env = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      ...this.extraEnv,
    };
    for (const key of Object.keys(env)) if (env[key] === null) delete env[key];

    const child = spawn(this.executable, this.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
      windowsHide: true,
    });
    this.child = child;
    this.#spawned = { child, pid: child.pid };
    child.stdin.on('error', (error) => this.#rejectAllPending(error));

    const stdoutRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    stdoutRl.on('line', (line) => {
      this.#handleStdoutLine(line);
    });

    const stderrRl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
    stderrRl.on('line', (line) => {
      this.#pushStderr(line);
    });

    child.on('error', (error) => {
      this.#rejectAllPending(new Error(`${this.label} 进程启动/通信失败：${error.message}`));
    });

    child.on('close', (code, signal) => {
      const stderrSnapshot = this.getRecentStderr(40);
      this.initialized = false;
      const err = new Error(
        `${this.label} 进程已退出（code=${code}, signal=${signal}）` +
        (stderrSnapshot.length ? `，最近诊断：${stderrSnapshot.slice(-5).join(' | ')}` : ''),
      );
      err.code = 'ACP_PROCESS_EXITED';
      err.exitCode = code;
      err.signal = signal;
      this.#rejectAllPending(err);
      this.onExit({ code, signal, stderr: stderrSnapshot, expected: this.closing });
    });

    // 执行标准 ACP v1 握手，失败或超时时停止子进程避免僵死残留
    let initResult;
    try {
      initResult = await this.request('initialize', this.initializeParams || {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: {
          name: 'agent-lead-mcp',
          version: PACKAGE_VERSION,
        },
      }, { timeoutMs: this.initTimeoutMs });
    } catch (error) {
      await this.stop(1500).catch(() => {});
      throw error;
    }
    this.initialized = true;
    this.serverInfo = initResult;
    return initResult;
  }

  /**
   * 发送 JSON-RPC 请求并等待响应。
   * @param {string} method
   * @param {object} [params]
   * @param {{ timeoutMs?: number }} [options]
   */
  request(method, params = {}, options = {}) {
    if (!this.isAlive()) {
      return Promise.reject(new Error(`${this.label} 进程未运行，无法发送请求 ${method}。`));
    }
    const id = this.nextId++;
    const frame = { ...this.protocolEnvelope, id, method, params };
    const timeoutMs = Number(options?.timeoutMs);
    const hasTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
    return new Promise((resolve, reject) => {
      let timer = null;
      if (hasTimeout) {
        timer = setTimeout(() => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          const err = new Error(`${this.label} 请求 ${method} 超时（${timeoutMs}ms）。`);
          err.code = 'ACP_REQUEST_TIMEOUT';
          reject(err);
        }, timeoutMs);
        timer.unref();
      }
      this.pending.set(id, { resolve, reject, method, timer });
      try {
        this.child.stdin.write(JSON.stringify(frame) + '\n', 'utf8');
      } catch (error) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  /**
   * 发送无需响应的 JSON-RPC 通知。
   * @param {string} method
   * @param {object} [params]
   */
  notify(method, params = {}) {
    if (!this.isAlive()) return { delivered: false, acknowledged: false, error: 'process_not_alive' };
    const frame = { ...this.protocolEnvelope, method, params };
    try {
      const { stdin } = this.child;
      if (stdin.destroyed || stdin.writableEnded || stdin.writable === false) throw new Error('stdin_closed');
      stdin.write(JSON.stringify(frame) + '\n', 'utf8');
      return { delivered: true, acknowledged: false };
    } catch (err) {
      return { delivered: false, acknowledged: false, error: err?.message || 'process_not_alive' };
    }
  }

  /** 分阶段停止子进程，退出后不再等待后代进程继承的管道关闭。 */
  async stop(graceMs = 5000, options = {}) {
    this.closing = true;
    this.initialized = false;
    const child = this.child;
    const pid = child?.pid ?? null;
    let exitCode = child?.exitCode ?? null;
    let signalCode = child?.signalCode ?? null;
    let stopped = !pid || exitCode !== null || signalCode !== null;
    const { termWaitMs = 1500, killWaitMs = 1500 } = options;
    let onExit;
    const exited = new Promise(resolve => {
      onExit = (code, signal) => {
        stopped = true;
        exitCode = code ?? child.exitCode ?? null;
        signalCode = signal ?? child.signalCode ?? null;
        resolve();
      };
    });
    const wait = async ms => {
      let timer;
      try {
        await Promise.race([exited, new Promise(resolve => {
          timer = setTimeout(resolve, ms);
          timer.unref();
        })]);
      } finally {
        clearTimeout(timer);
      }
    };

    try {
      if (!stopped) {
        child.once('exit', onExit);
        child.once('close', onExit);
        try { child.stdin.end(); } catch { /* 管道可能已关闭，继续等待退出。 */ }
        await wait(graceMs);
        let treeKilled = false;
        if (!stopped && process.platform === 'win32' && this.#spawned?.child === child
          && this.#spawned.pid === pid && Number.isSafeInteger(pid) && pid > 0
          && child.exitCode === null && child.signalCode === null) {
          // Windows 下 child.kill('SIGTERM') 会直接硬杀父进程导致跳过整树清理，先执行 taskkill /T /F。
          treeKilled = true;
          const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
          await new Promise(resolve => {
            execFile(taskkill, ['/PID', String(pid), '/T', '/F'],
              { windowsHide: true, timeout: Math.max(1, termWaitMs + killWaitMs) }, () => resolve());
          });
          await wait(termWaitMs);
        }
        for (const [signal, ms] of [['SIGTERM', termWaitMs], ['SIGKILL', killWaitMs]]) {
          if (stopped) break;
          if (!treeKilled && signal === 'SIGKILL' && process.platform === 'win32' && this.#spawned?.child === child
            && this.#spawned.pid === pid && Number.isSafeInteger(pid) && pid > 0
            && child.exitCode === null && child.signalCode === null) {
            const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
            await new Promise(resolve => {
              execFile(taskkill, ['/PID', String(pid), '/T', '/F'],
                { windowsHide: true, timeout: Math.max(1, killWaitMs) }, () => resolve());
            });
            if (stopped) break;
          }
          try { child.kill(signal); } catch { /* 以退出事件为准。 */ }
          await wait(ms);
        }
        if (!stopped) console.error('ACP 停止超时，强制终止后仍未确认退出，PID=' + pid);
      }
      return { stopped, timedOut: !stopped, exitCode, signalCode, pid };
    } finally {
      child?.off?.('exit', onExit);
      child?.off?.('close', onExit);
      if (stopped && child) {
        for (const stream of [child.stdin, child.stdout, child.stderr]) {
          if (!stream?.destroyed) stream?.destroy?.();
        }
        if (this.child === child) this.child = null;
        if (this.#spawned?.child === child) this.#spawned = null;
      }
    }
  }

  /** 统一写入有界诊断环形缓冲：限制单行长度与总行数。 */
  #pushStderr(line) {
    if (!line) return;
    const text = String(line).length > 2000 ? `${String(line).slice(0, 2000)}...[truncated]` : String(line);
    this.stderrRing.push(text);
    if (this.stderrRing.length > 200) {
      this.stderrRing.splice(0, this.stderrRing.length - 200);
    }
  }

  /** @param {string} line */
  #handleStdoutLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      // 容错：若外围插件意外输出非 JSON 文本，记入诊断缓冲而不崩溃
      this.#pushStderr(`[non-json stdout] ${trimmed.slice(0, 300)}`);
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      this.#pushStderr(`[non-object stdout] ${trimmed.slice(0, 300)}`);
      return;
    }

    // 1. 响应消息（针对我们发出的请求）
    if (msg.id !== undefined && msg.method === undefined) {
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (waiter.timer) clearTimeout(waiter.timer);
      if (msg.error) {
        const err = new Error(
          `ACP ${waiter.method} 失败（${msg.error.code}）：${msg.error.message}` +
          (msg.error.data ? ` — ${typeof msg.error.data === 'string' ? msg.error.data : JSON.stringify(msg.error.data)}` : ''),
        );
        err.rpcCode = msg.error.code;
        err.rpcData = msg.error.data;
        waiter.reject(err);
      } else {
        waiter.resolve(msg.result);
      }
      return;
    }

    // 2. 服务端发起的双向 RPC 请求（例如 session/request_permission）
    if (msg.id !== undefined && typeof msg.method === 'string') {
      this.#handleServerRequest(msg);
      return;
    }

    // 3. 服务端推送的通知（例如 session/update）
    if (msg.method && msg.params) {
      try {
        if (msg.method === 'session/update') this.onSessionUpdate(msg.params);
        else this.onNotification(msg.method, msg.params);
      } catch (error) {
        this.#pushStderr(`[${msg.method}] ${error.message}`);
      }
    }
  }

  /** @param {{ id: number | string, method: string, params?: object }} msg */
  async #handleServerRequest(msg) {
    if (msg.method === 'session/request_permission') {
      let result;
      try {
        if (this.onPermissionRequest) {
          result = await this.onPermissionRequest(msg.params || {});
        } else {
          // 默认策略：自动选择第一个 allow 选项（由上层工作区锁与 DSH 权限模式兜底）
          const options = Array.isArray(msg.params?.options) ? msg.params.options : [];
          const allow = options.find((opt) => opt.kind === 'allow_once' || opt.optionId === 'allow-once') || options[0];
          result = allow
            ? { outcome: { outcome: 'selected', optionId: allow.optionId } }
            : { outcome: { outcome: 'cancelled' } };
        }
      } catch {
        result = { outcome: { outcome: 'cancelled' } };
      }
      this.#writeResponse(msg.id, result);
      return;
    }

    // 未知服务端请求：返回标准 method not found
    if (this.isAlive()) {
      try {
        this.child.stdin.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: `Method not supported by client: ${msg.method}` },
          }) + '\n',
          'utf8',
        );
      } catch {
        // 忽略
      }
    }
  }

  #writeResponse(id, result) {
    if (!this.isAlive()) return;
    try {
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n', 'utf8');
    } catch {
      // 忽略
    }
  }

  #rejectAllPending(error) {
    for (const [id, waiter] of this.pending.entries()) {
      this.pending.delete(id);
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }
}
