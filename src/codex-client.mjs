import { randomUUID } from 'node:crypto';
import { execFileSync as defaultExecFileSync } from 'node:child_process';
import { publish } from './atomic-json.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { DshAcpClient } from './acp-client.mjs';
import {
  PACKAGE_VERSION,
  classifyProxyUrl,
  resolveCodexBinEnv,
  resolveCodexEphemeral,
  resolveCodexLogDir,
  resolveCodexLogRetentionDays,
  resolveSandboxProxy,
} from './config.mjs';
import { canonicalizeDirectory } from './workspace-lock.mjs';

const clientInfo = { name: 'agent-lead-mcp', title: 'Agent Lead MCP', version: PACKAGE_VERSION };
const text = (value) => ({ type: 'text', text: value });
const CONTROL_RPC_TIMEOUT_MS = 30_000;
// Opening another thread can queue behind native startup while a turn runs.
// Keep cancellation and other controls on their shorter deadline.
const THREAD_OPEN_TIMEOUT_MS = 90_000;
export function truncateHeadTail(text, maxChars = 1500) {
  if (text.length <= maxChars) return text;
  const marker = '\n…中间内容已省略…\n';
  if (maxChars <= marker.length) return text.slice(0, Math.max(0, maxChars));
  const head = Math.ceil((maxChars - marker.length) / 2);
  return text.slice(0, head) + marker + text.slice(text.length - (maxChars - marker.length - head));
}

function pruneLogs(root, current, days) {
  if (!days) return;
  const cutoff = Date.now() - days * 86400000;
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.toLowerCase() === current.toLowerCase()) continue;
      const dir = path.join(root, entry.name);
      try {
        if (fs.lstatSync(dir).mtimeMs >= cutoff) continue;
        // 仅移除空目录或全部由过期日志组成的目录，不跟随链接或递归删除。
        const files = fs.readdirSync(dir, { withFileTypes: true });
        if (!files.every(f => f.isFile() && /\.log(?:[.-][\d.-]+)?$/i.test(f.name)
          && fs.lstatSync(path.join(dir, f.name)).mtimeMs < cutoff)) continue;
        for (const file of files) fs.unlinkSync(path.join(dir, file.name));
        fs.rmdirSync(dir);
      } catch { /* 目录可能仍被其他实例占用。 */ }
    }
  } catch { /* 日志清理失败不影响启动。 */ }
}

const DEFAULT_LOG_DIR = Symbol('default');
const logDirSupportCache = new Map();
const logDirWarnedExecutables = new Set();

/**
 * 探测指定 Codex CLI 的 `app-server` 子命令是否支持 `--log-dir`（结果按 executable 缓存）。
 * 老版本 Codex 不支持该参数时安全降级为 `false`，避免启动报错。
 * @param {object} options
 * @param {string} options.executable Codex 可执行文件路径或命令名
 * @param {typeof defaultExecFileSync} [options.execFileSync] 可注入执行函数（用于单测）
 * @param {Map<string, boolean>} [options.cache] 缓存容器
 * @returns {boolean}
 */
export function supportsCodexLogDir({
  executable,
  execFileSync = defaultExecFileSync,
  cache = logDirSupportCache,
} = {}) {
  if (!executable || typeof executable !== 'string') return false;
  if (cache.has(executable)) return cache.get(executable);
  let supported = false;
  let timedOut = false;
  try {
    const out = execFileSync(executable, ['app-server', '--help'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    supported = /(^|\s)--log-dir(\s|=|$)/m.test(String(out || ''));
  } catch (err) {
    timedOut = err?.code === 'ETIMEDOUT';
    const combined = `${String(err?.stdout || '')}\n${String(err?.stderr || '')}`;
    supported = /(^|\s)--log-dir(\s|=|$)/m.test(combined);
  }
  // 冷启动超时不写入负面缓存，避免后续调用误判老版本。
  if (!timedOut || supported) cache.set(executable, supported);
  return supported;
}
export function featureArgs({ desktop = false, subagents = false }) {
  const args = subagents ? ['--enable', 'multi_agent', '--enable', 'multi_agent_v2'] : [];
  if (desktop) return [...args, '--enable', 'computer_use'];
  // Only desktop lease holders can load desktop control tools.
  return [...args, '--disable', 'computer_use',
    ...['computer-use', 'unified-computer-use'].flatMap(name => ['-c', 'plugins."' + name + '@openai-bundled".enabled=false']),
    '-c', 'mcp_servers.cua_repl={command="codex",enabled=false}'];
}

// 保留 App Server 联网代理，仅隔离显式标记的本机回环代理，避免离线沙箱反复重配端口。
export function sandboxProxyArgs(platform = process.platform, env = process.env) {
  if (platform !== 'win32') return [];
  const proxy = resolveSandboxProxy(env);
  const info = classifyProxyUrl(proxy);
  if (!info.valid || info.hasCredentials || !info.isLoopback) return [];
  return ['HTTP_PROXY', 'HTTPS_PROXY']
    .filter((key) => env[key] === proxy)
    .flatMap((key) => ['-c', `shell_environment_policy.set.${key}=""`]);
}
const toolKinds = {
  collabAgentToolCall: 'other', commandExecution: 'execute', fileChange: 'edit', mcpToolCall: 'other',
  dynamicToolCall: 'other', webSearch: 'search', imageView: 'read', imageGeneration: 'other',
};

/** 在商店升级或非管理员无权列举 WindowsApps 时，自动查找可用的最新版 Codex 可执行文件。 */
export function resolveCodexExecutable({
  executable, env = process.env, platform = process.platform,
  existsSync = fs.existsSync, readdirSync = fs.readdirSync,
  execFileSync = defaultExecFileSync, readFileSync = fs.readFileSync,
} = {}) {
  // 纯命令名交给系统在 PATH 中查找，带目录的路径则必须存在。
  const isUsable = (value) => value?.trim() && (!/[\\/]/.test(value) || existsSync(value));
  if (isUsable(executable)) return executable;
  const envCodexBin = resolveCodexBinEnv(env);
  if (isUsable(envCodexBin)) return envCodexBin;

  if (platform === 'win32') {
    const root = path.win32.join(env.ProgramFiles || 'C:\\Program Files', 'WindowsApps');
    let names = [];
    try {
      names = readdirSync(root);
    } catch {
      // WindowsApps 可能不存在或无权访问，继续尝试注册表与配置后备路径。
    }

    const packages = [];
    for (const name of names) {
      const match = /^OpenAI\.Codex_(\d+(?:\.\d+)*)(?:_|$)/i.exec(name);
      if (match) packages.push({ name, version: match[1] });
    }
    packages.sort((a, b) => b.version.localeCompare(a.version, 'en', { numeric: true }));
    for (const { name } of packages) {
      const file = path.win32.join(root, name, 'app', 'resources', 'codex.exe');
      if (existsSync(file)) return file;
    }

    // 非管理员环境无法列举 WindowsApps 时，查询当前用户的 AppModel 注册表定位已装商店版包目录。
    const regPackages = [];
    try {
      const out = execFileSync(
        'reg.exe',
        ['query', 'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages'],
        { encoding: 'utf8', windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      for (const line of String(out || '').split(/\r?\n/)) {
        const trimmed = line.trim();
        const pkgName = trimmed.split('\\').at(-1);
        const match = /^OpenAI\.Codex_(\d+(?:\.\d+)*)(?:_|$)/i.exec(pkgName || '');
        if (match) regPackages.push({ key: trimmed, version: match[1] });
      }
      regPackages.sort((a, b) => b.version.localeCompare(a.version, 'en', { numeric: true }));
      for (const pkg of regPackages) {
        try {
          const valOut = execFileSync('reg.exe', ['query', pkg.key, '/v', 'PackageRootFolder'], {
            encoding: 'utf8', windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'],
          });
          const match = /PackageRootFolder\s+REG_\w+\s+(.+)/i.exec(String(valOut || ''));
          const pkgRoot = match?.[1]?.trim();
          if (pkgRoot) {
            const file = path.win32.join(pkgRoot, 'app', 'resources', 'codex.exe');
            if (existsSync(file)) return file;
          }
        } catch {
          // 忽略单条注册表读取失败，继续尝试下一版本。
        }
      }
    } catch {
      // 注册表不可用时继续尝试 config.toml 兜底。
    }

    // 兜底读取用户 Codex 配置中记录的最新 CODEX_CLI_PATH。
    const codexHome = env.CODEX_HOME || (env.USERPROFILE ? path.win32.join(env.USERPROFILE, '.codex') : '');
    if (codexHome) {
      try {
        const configTxt = readFileSync(path.win32.join(codexHome, 'config.toml'), 'utf8');
        const match = /^\s*CODEX_CLI_PATH\s*=\s*['"]([^'"]+)['"]/m.exec(String(configTxt || ''));
        const cliPath = match?.[1]?.trim();
        if (cliPath && existsSync(cliPath)) return cliPath;
      } catch {
        // 配置文件不存在或无权读取时回退至 OAR_CODEX_BIN。
      }
    }
  }

  if (env.OAR_CODEX_BIN?.trim() && existsSync(env.OAR_CODEX_BIN)) return env.OAR_CODEX_BIN;
  return platform === 'win32' ? 'codex.exe' : 'codex';
}

// Adapt Codex's official app-server lifecycle to the existing task recorder.
export class CodexClient {
  constructor({
    stateDir,
    executable,
    onExit = () => {},
    onSessionUpdate,
    desktop = false,
    subagents = false,
    desktopDrainTimeoutMs = 5000,
    ephemeral = resolveCodexEphemeral(process.env),
    instanceId = randomUUID().slice(0, 12),
    logDir = resolveCodexLogDir(process.env, DEFAULT_LOG_DIR),
    execFileSync = defaultExecFileSync,
    supportsLogDir = null,
  }) {
    this.profile = { desktop, subagents };
    this.desktopDrainTimeoutMs = desktopDrainTimeoutMs;
    this.ephemeral = Boolean(ephemeral);
    if (typeof instanceId !== 'string' || !/^[\w-]+$/.test(instanceId)) throw new Error('无效的实例 ID。');
    this.instanceId = instanceId;
    const logs = path.join(stateDir, 'logs');
    this.logDir = logDir === DEFAULT_LOG_DIR ? path.join(logs, instanceId) : logDir || null;
    this.execFileSync = execFileSync;
    this.supportsLogDirOverride = supportsLogDir;
    this.logDirActive = Boolean(this.logDir && supportsLogDir !== false);
    this.threadDir = path.join(stateDir, 'threads');
    fs.mkdirSync(this.threadDir, { recursive: true });
    if (this.logDirActive) fs.mkdirSync(this.logDir, { recursive: true });
    if (this.logDirActive && logDir === DEFAULT_LOG_DIR) pruneLogs(logs, instanceId, resolveCodexLogRetentionDays());
    this.threads = new Map();
    this.turns = new Map();
    this.catalogPromise = null;
    this.onSessionUpdate = onSessionUpdate;
    this.rpc = new DshAcpClient({
      executable: resolveCodexExecutable({ executable }),
      args: this.#buildArgs(this.logDirActive),
      env: { ELECTRON_RUN_AS_NODE: null, CODEX_WINDOWS_REGISTERED_CORE: null, WORKFLOW_CODEX_DELEGATE: '1' },
      label: 'Codex app-server',
      protocolEnvelope: {},
      initializeParams: { clientInfo, capabilities: { experimentalApi: true } },
      onNotification: (method, params) => this.#notification(method, params),
      onExit: (info) => {
        onExit(info);
        for (const turn of this.turns.values()) {
          turn.desktopCalls.clear();
          turn.drained?.();
          turn.finish({ stopReason: info.expected ? 'cancelled' : 'crashed' });
        }
        this.turns.clear();
      },
    });
  }

  /** 构造 codex app-server 启动参数（--log-dir 必须位于 app-server 子命令之后）。 */
  #buildArgs(includeLogDir) {
    return [
      ...sandboxProxyArgs(),
      ...featureArgs(this.profile),
      'app-server',
      ...(includeLogDir && this.logDir ? ['--log-dir', this.logDir] : []),
      '--listen',
      'stdio://',
    ];
  }

  isAlive() { return this.rpc.isAlive(); }
  get initialized() { return this.rpc.initialized; }
  stop(ms) {
    if (!this.profile.desktop && !this.profile.subagents) return this.rpc.stop(ms);
    return this.stopping ||= this.rpc.stop(ms);
  }

  async start() {
    if (this.logDir) {
      const supported = this.supportsLogDirOverride !== null
        ? Boolean(this.supportsLogDirOverride)
        : supportsCodexLogDir({ executable: this.rpc.executable, execFileSync: this.execFileSync });
      this.logDirActive = supported;
      if (supported) {
        fs.mkdirSync(this.logDir, { recursive: true });
      } else if (!logDirWarnedExecutables.has(this.rpc.executable)) {
        logDirWarnedExecutables.add(this.rpc.executable);
        console.error('[codex] 当前 Codex CLI 不支持 --log-dir，已自动降级为默认日志位置。');
      }
      this.rpc.args = this.#buildArgs(this.logDirActive);
    }
    const server = await this.rpc.start();
    this.rpc.notify('initialized');
    return server;
  }

  async #catalog() {
    if (this.catalog) return this.catalog;
    if (this.catalogPromise) return this.catalogPromise;
    // 并发冷启动时复用同一分页拉取请求，失败后清空以允许后续重试
    this.catalogPromise = (async () => {
      const models = [];
      let cursor = null;
      do {
        const page = await this.rpc.request('model/list', { cursor, limit: 100 }, { timeoutMs: CONTROL_RPC_TIMEOUT_MS });
        models.push(...page.data);
        cursor = page.nextCursor;
      } while (cursor);
      this.catalog = models;
      return models;
    })();
    try {
      return await this.catalogPromise;
    } finally {
      this.catalogPromise = null;
    }
  }

  async models() {
    return (await this.#catalog()).filter((model) => !model.hidden).map((model) => ({
      ...(model.id && model.id !== model.model ? { id: model.id } : {}),
      model: model.model,
      ...(model.displayName ? { displayName: model.displayName } : {}),
      inputModalities: model.inputModalities,
      isDefault: model.isDefault,
      defaultReasoningEffort: model.defaultReasoningEffort,
      supportedReasoningEfforts: model.supportedReasoningEfforts.map((item) => item.reasoningEffort),
    }));
  }

  requireVision(name) {
    const model = this.catalog?.find(m => m.model === name || m.id === name);
    if (!model?.inputModalities?.includes('image')) throw new Error('模型未声明图片输入能力 ' + name);
  }

  async inventory(threadId, serverName) {
    const servers = [];
    let cursor = null;
    do {
      const page = await this.rpc.request('mcpServerStatus/list', { threadId, serverName, cursor, detail: 'toolsAndAuthOnly', limit: 100 }, { timeoutMs: 120_000 });
      servers.push(...page.data.map(s => ({ name: s.name, tools: Object.keys(s.tools || {}), authStatus: s.authStatus })));
      cursor = page.nextCursor;
    } while (cursor);
    return servers;
  }

  async features(threadId) {
    const page = await this.rpc.request('experimentalFeature/list', { threadId, limit: 250 }, { timeoutMs: CONTROL_RPC_TIMEOUT_MS });
    return Object.fromEntries(page.data.filter(f => ['computer_use','apps','plugins','multi_agent','multi_agent_v2','image_generation'].includes(f.name)).map(f => [f.name, f.enabled]));
  }

  async checkIsolation(threadId) {
    if (this.profile.desktop) {
      let servers;
      try { servers = await this.inventory(threadId, 'cua_repl'); }
      catch { throw new Error('Computer Use 工具发现失败或超时'); }
      if (!servers.some(s => s.name === 'cua_repl' && s.tools.includes('js'))) throw new Error('Computer Use 不可用：未发现 cua_repl/js');
    }
    if (this.profile.subagents && !(await this.features(threadId)).multi_agent_v2) throw new Error('multi_agent_v2 未开启');
  }

  #threadFile(id) {
    if (typeof id !== 'string' || !/^[\w-]{1,100}$/.test(id)) throw new Error('无效的 Codex 会话 ID。');
    return path.join(this.threadDir, `${id}.json`);
  }

  #savedThread(id) {
    const file = this.#threadFile(id);
    if (!fs.existsSync(file)) throw new Error('该 Codex 会话不属于 Gemini 主控或记录已清理。无痕会话（ephemeral）关闭后不可恢复，可通过 handoff_from 继承摘要或设置 AGENT_LEAD_CODEX_EPHEMERAL=0 启用持久会话。');
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }

  /** 原子持久化 Codex 会话元数据（含 cwd、模型、推理强度与最近沙箱）。 */
  #saveThreadRecord(record) {
    const file = this.#threadFile(record.sessionId);
    publish(file, {
      sessionId: record.sessionId,
      cwd: record.cwd,
      model: record.model,
      reasoningEffort: record.reasoningEffort,
      sandbox: record.sandbox || 'native',
      ephemeral: Boolean(record.ephemeral),
      updatedAt: record.updatedAt || new Date().toISOString(),
    });
  }

  /** 在不冷启动子进程的前提下读取已保存的会话元数据。 */
  getSavedSessionMeta(sessionId) {
    try {
      const file = this.#threadFile(sessionId);
      if (!fs.existsSync(file)) return null;
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
  }

  #options(record) {
    const model = this.catalog.find((entry) => entry.id === record.model || entry.model === record.model);
    return { sessionId: record.sessionId, ephemeral: Boolean(record.ephemeral), configOptions: [
      { id: 'model', currentValue: record.model, options: this.catalog.filter((entry) => !entry.hidden).map((entry) => entry.model) },
      { id: 'reasoning_effort', currentValue: record.reasoningEffort,
        options: ['', ...(model?.supportedReasoningEfforts || []).map((entry) => entry.reasoningEffort)] },
    ] };
  }

  async request(method, params = {}) {
    const { sessionId, cwd } = params;
    const record = this.threads.get(sessionId);
    switch (method) {
      case 'session/new':
      case 'session/resume': {
        const saved = sessionId ? this.#savedThread(sessionId) : null;
        if (saved && saved.ephemeral === true && !this.threads.has(sessionId)) {
          throw new Error(
            'Codex 无痕会话（ephemeral）在关闭或进程重启后不可恢复；请新建会话（可通过 handoff_from 继承前序摘要），或设置 AGENT_LEAD_CODEX_EPHEMERAL=0 启用跨重启持久会话。',
          );
        }
        if (saved && canonicalizeDirectory(saved.cwd).compareKey !== canonicalizeDirectory(cwd).compareKey) {
          throw new Error(`Codex 会话绑定到 ${saved.cwd}。`);
        }
        const requestedSandbox = params.sandbox || saved?.sandbox || 'native';
        if (!['native', 'workspace-write', 'read-only'].includes(requestedSandbox)) {
          throw new Error('sandbox 只接受 workspace-write 或 read-only。');
        }
        await this.#catalog();
        const opened = await this.rpc.request(saved ? 'thread/resume' : 'thread/start', {
          cwd, ...(requestedSandbox === 'native' ? {} : { sandbox: requestedSandbox, approvalPolicy: 'never' }),
          developerInstructions: 'Complete the assigned task within its workspace. ' +
            'Respect the user’s delegation limits and workspace boundaries. ' +
            'Use desktop tools only for a task explicitly marked as holding the desktop lease. If sandbox setup or permission errors persist, report the blocked operation and path to Gemini. Do not create a replacement project copy to work around permissions.',
          ...(saved ? { threadId: sessionId } : { threadSource: 'gemini-lead', ...(this.ephemeral ? { ephemeral: true } : {}) }),
        }, { timeoutMs: THREAD_OPEN_TIMEOUT_MS });
        const openedRecord = {
          sessionId: opened.thread.id,
          openingPolicy: opened.sandbox && { type: opened.sandbox.type, networkAccess: opened.sandbox.networkAccess,
            writableRoots: opened.sandbox.writableRoots, approvalPolicy: opened.approvalPolicy },
          cwd,
          model: opened.model,
          reasoningEffort: opened.reasoningEffort,
          sandbox: requestedSandbox,
          ephemeral: Boolean(saved ? saved.ephemeral : (this.ephemeral || opened.thread?.ephemeral)),
          updatedAt: new Date().toISOString(),
        };
        try {
          if (requestedSandbox !== 'native' && (opened.sandbox && opened.sandbox.type !== (requestedSandbox === 'read-only' ? 'readOnly' : 'workspaceWrite') ||
              opened.approvalPolicy && opened.approvalPolicy !== 'never')) throw new Error('原生线程未接受所需沙箱或审批策略');
          const options = this.#options(openedRecord);
          this.#saveThreadRecord(openedRecord);
          this.threads.set(openedRecord.sessionId, openedRecord);
          return options;
        } catch (error) {
          if (!saved) {
            try {
              await this.request('session/close', { sessionId: openedRecord.sessionId });
            } catch (cause) {
              error.message += ' rollback thread ' + openedRecord.sessionId + ': ' + cause.message;
            }
          }
          throw error;
        }
      }
      case 'session/list': {
        const key = cwd && canonicalizeDirectory(cwd).compareKey;
        const entryKey = (entryCwd) => {
          try {
            return canonicalizeDirectory(entryCwd).compareKey;
          } catch {
            const resolved = path.resolve(entryCwd);
            return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
          }
        };
        const sessions = fs.readdirSync(this.threadDir).filter((name) => name.endsWith('.json'))
          .flatMap((name) => {
            try { return [this.#savedThread(name.slice(0, -5))]; } catch { return []; }
          })
          .filter((entry) => !(entry.ephemeral === true && !this.threads.has(entry.sessionId)))
          .filter((entry) => !key || entryKey(entry.cwd) === key)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        return { sessions };
      }
      case 'session/set_config_option': {
        const { configId, value } = params;
        if (!record) throw new Error('请先打开或恢复 Codex 会话。');
        if (configId === 'model') {
          const model = this.catalog.find((entry) => !entry.hidden && (entry.id === value || entry.model === value));
          if (!model) throw new Error(`当前 Codex 账号未列出模型 ${value}，请查询 codex_session(action=models)。`);
          record.model = model.model;
          record.reasoningEffort = model.defaultReasoningEffort;
        } else if (configId === 'reasoning_effort') {
          const model = this.catalog.find((entry) => entry.model === record.model);
          const supported = (model?.supportedReasoningEfforts || []).map((entry) => entry.reasoningEffort);
          if (value && supported.length > 0 && !supported.includes(value)) {
            throw new Error(`模型 ${record.model} 不支持 reasoning_effort="${value}"，可用选项：${supported.join(', ')}。`);
          }
          record.reasoningEffort = value || model?.defaultReasoningEffort || null;
        }
        record.updatedAt = new Date().toISOString();
        this.#saveThreadRecord(record);
        return this.#options(record);
      }
      case 'session/prompt':
        return this.#prompt(record, params);
      case 'session/close':
        await this.rpc.request('thread/unsubscribe', { threadId: sessionId }, { timeoutMs: CONTROL_RPC_TIMEOUT_MS });
        if (record?.ephemeral === true) fs.rmSync(this.#threadFile(sessionId), { force: true });
        this.threads.delete(sessionId);
        return {};
      default:
        throw new Error(`未知 Codex 会话操作 ${method}。`);
    }
  }

  async #prompt(record, { prompt, desktop, sandbox, permissions, images = [] }) {
    const { writableRoots = [], networkAccess = false, approvalPolicy = 'never' } = permissions?.requested || {};
    if (images.length) this.requireVision(record.model);
    if (Boolean(desktop) !== this.profile.desktop) throw new Error('desktop profile mismatch');
    if (permissions && record.openingPolicy) permissions.threadOpening = record.openingPolicy;
    const threadId = record.sessionId;
    const effectiveSandbox = sandbox || record.sandbox || 'native';
    let finish;
    const completed = new Promise((resolve) => { finish = resolve; });
    const desktopCalls = new Set();
    const turn = { finish, permissions, desktopCalls, streamed: new Set(), finalEmitted: false };
    this.turns.set(threadId, turn);
    const input = [...prompt, ...images.map(i => ({ type: 'localImage', path: path.join(record.cwd, i.path) }))];
    if (networkAccess && process.platform === 'win32') {
      input.unshift(text('For authorized public HTTPS checks on Windows prefer Node.js https with a descriptive User-Agent. Schannel may fail with SEC_E_NO_CREDENTIALS in the sandbox. Keep TLS verification enabled.'));
    }
    if (this.profile.subagents) input.unshift(text('Use native subagents only if useful. Stay in the same sandbox and workspace. Wait for all children and close them before finishing.'));
    if (effectiveSandbox === 'read-only') input.unshift(text('Read-only review. Do not modify files or external state through any tool, including MCP and apps.'));
    if (desktop) input.unshift(text('Desktop lease held. Default browser: Google Chrome. Respect app confirmations.'));
    try {
      turn.started = this.rpc.request('turn/start', {
        threadId, input, ...(effectiveSandbox === 'native' ? {} : { approvalPolicy }), cwd: record.cwd, model: record.model, effort: record.reasoningEffort,
        ...(effectiveSandbox === 'read-only' ? { sandboxPolicy: { type: 'readOnly', networkAccess } } : {}),
        ...(effectiveSandbox === 'workspace-write' ? { sandboxPolicy: {
          type: 'workspaceWrite', writableRoots: [record.cwd, ...writableRoots], networkAccess, excludeTmpdirEnvVar: true, excludeSlashTmp: true,
        } } : {}),
      }, { timeoutMs: CONTROL_RPC_TIMEOUT_MS });
      try {
        turn.id = (await turn.started)?.turn?.id;
      } catch (error) {
        // A lost acknowledgement does not mean the server rejected the turn.
        if (error.code !== 'ACP_REQUEST_TIMEOUT' || this.profile.desktop || this.profile.subagents) throw error;
        return await completed;
      }
      if (permissions && turn.id) permissions.turnAccepted = true;
      const result = await completed;
      // A turn interrupt can precede the last desktop tool completion.
      if (desktopCalls.size && this.isAlive()) {
        let drainTimer;
        try {
          await Promise.race([
            new Promise((resolve) => { turn.drained = resolve; }),
            new Promise((resolve) => {
              drainTimer = setTimeout(resolve, this.desktopDrainTimeoutMs);
              drainTimer.unref();
            }),
          ]);
        } finally {
          if (drainTimer) clearTimeout(drainTimer);
          turn.drained = null;
        }
      }
      if (result.stopReason === 'completed' || effectiveSandbox === 'read-only') {
        record.sandbox = effectiveSandbox;
        record.updatedAt = new Date().toISOString();
        this.#saveThreadRecord(record);
      }
      return result;
    } finally {
      this.turns.delete(threadId);
    }
  }

  notify(method, { sessionId }) {
    if (method !== 'session/cancel') return;
    const turn = this.turns.get(sessionId);
    if (!turn?.started) return Promise.reject(new Error('No active turn'));
    return turn.started.catch(error => {
      if (turn.id) return { turn: { id: turn.id } };
      throw error;
    }).then((res) => {
      const turnId = res?.turn?.id;
      if (!turnId || this.turns.get(sessionId) !== turn) throw new Error('No matching active turn');
      return this.rpc.request('turn/interrupt', {
        threadId: sessionId, turnId,
      }, { timeoutMs: CONTROL_RPC_TIMEOUT_MS }).then(() => ({ delivered: true, acknowledged: true }));
    });
  }

  async steer(sessionId, prompt) {
    const current = this.turns.get(sessionId);
    if (!current) throw new Error('该会话当前没有运行中的 Codex turn。');
    const { turn } = await current.started;
    return this.rpc.request(
      'turn/steer',
      { threadId: sessionId, expectedTurnId: turn.id, input: [text(prompt)] },
      { timeoutMs: CONTROL_RPC_TIMEOUT_MS },
    );
  }

  async capabilities(sessionId) {
    const record = this.threads.get(sessionId);
    if (!record) throw new Error('请先打开或恢复 Codex 会话。');
    const [mcp, skills, features, plugins] = await Promise.allSettled([
      this.inventory(sessionId),
      this.rpc.request('skills/list', { cwds: [record.cwd] }, { timeoutMs: CONTROL_RPC_TIMEOUT_MS }),
      this.features(sessionId),
      this.rpc.request('plugin/list', { marketplaceKinds: ['local'], cwds: [record.cwd] }, { timeoutMs: CONTROL_RPC_TIMEOUT_MS }),
    ]);
    const unavailable = { error: '查询失败或超时' };
    return {
      version: this.rpc.serverInfo?.userAgent?.match(/Codex[^/]*\/([\w.-]+)/i)?.[1],
      profile: this.profile, features: features.value || unavailable,
      computerUse: !this.profile.desktop ? 'disabled' : !mcp.value ? 'unknown' :
        mcp.value.some(s => s.name === 'cua_repl' && s.tools.includes('js')) ? 'discovered' : 'unavailable',
      plugins: plugins.value?.marketplaces?.flatMap(m => m.plugins.filter(p => p.installed).map(p => ({ name: p.name, enabled: p.enabled }))) || unavailable,
      mcp: mcp.value || unavailable,
      skills: skills.value?.data.flatMap(e => e.skills.filter(s => s.enabled !== false).map(s => s.name)) || unavailable,
    };
  }

  #notification(method, params) {
    const sessionId = params?.threadId;
    const active = sessionId ? this.turns.get(sessionId) : null;
    if (!active) return;
    const emit = (sessionUpdate, fields) => this.onSessionUpdate({ sessionId, update: { sessionUpdate, ...fields } });
    if (method === 'thread/settings/updated' && active.permissions) {
      const { sandboxPolicy: p, approvalPolicy } = params.threadSettings;
      if (p) active.permissions.effective = {
        type: p.type, networkAccess: p.networkAccess, approvalPolicy, writableRoots: p.writableRoots,
        excludeTmpdirEnvVar: p.excludeTmpdirEnvVar, excludeSlashTmp: p.excludeSlashTmp,
      };
    }
    const item = params.item;
    if (this.profile.desktop && item?.type === 'mcpToolCall') {
      if (method === 'item/started') active.desktopCalls.add(item.id);
      if (method === 'item/completed') {
        active.desktopCalls.delete(item.id);
        if (!active.desktopCalls.size) active.drained?.();
      }
    }
    if (method === 'item/completed' && item?.type === 'collabAgentToolCall') {
      emit('native_activity', { agent: { kind: item.tool, status: item.status, threadIds: item.receiverThreadIds?.slice(0, 8) } });
    }
    if (method === 'item/completed' && item?.type === 'subAgentActivity') {
      emit('native_activity', { agent: { threadId: item.agentThreadId, kind: item.kind, model: item.model } });
    }
    if (method === 'item/completed' && item?.type === 'imageGeneration' && item.savedPath) {
      emit('native_activity', { savedPath: item.savedPath });
    }
    if (method === 'turn/started') active.id = params.turn?.id;
    if (method === 'item/agentMessage/delta') {
      if (active.streamed.size && !active.streamed.has(params.itemId)) {
        emit('agent_message_chunk', { content: text('\n\n') });
      }
      active.streamed.add(params.itemId);
      emit('agent_message_chunk', { content: text(params.delta) });
    } else if (method === 'item/reasoning/summaryTextDelta' && params.delta) {
      emit('agent_thought_chunk', { content: text(params.delta) });
    } else if (method === 'item/completed' && item?.type === 'agentMessage') {
      if (!active.streamed.has(item.id) && item.text) {
        emit('agent_message_chunk', { content: text(item.text) });
      }
      if (item.phase === 'final_answer' && item.text) {
        active.finalEmitted = true;
        emit('agent_final_message', { content: text(item.text) });
      } else if (item.phase === 'commentary' && item.text) {
        emit('agent_thought_chunk', { content: text(item.text) });
      }
    } else if (method === 'item/started' && toolKinds[item?.type]) {
      const changedPaths = item.type === 'fileChange' && Array.isArray(item.changes)
        ? item.changes.map((change) => change?.path).filter(Boolean)
        : undefined;
      const rawInput = ['mcpToolCall','imageGeneration','collabAgentToolCall'].includes(item.type) ? undefined : item.type === 'fileChange' && Array.isArray(item.changes)
        ? item.changes.map((change) => `${change?.kind?.type || change?.kind || 'edit'}:${change?.path || ''}`).join(', ')
        : (item.arguments || item.command || item.path || item.changes);
      emit('tool_call', {
        toolCallId: item.id,
        title: item.tool ? `${item.server || 'tool'}/${item.tool}` : item.type,
        kind: toolKinds[item.type],
        rawInput,
        ...(changedPaths?.length ? { changedPaths } : {}),
      });
    } else if (method === 'item/completed' && toolKinds[item?.type]) {
      const changedPaths = item.type === 'fileChange' && Array.isArray(item.changes)
        ? item.changes.map((change) => change?.path).filter(Boolean)
        : undefined;
      const fileSummary = changedPaths?.length ? `已变更 ${changedPaths.length} 个文件: ${changedPaths.join(', ')}` : '';
      const mcpText = item.result?.content?.filter(part => part.type === 'text' && !/data:image|[a-z0-9+/]{256}/i.test(part.text)).map(part => part.text).join('\n');
      const exitFailed = item.type === 'commandExecution'
        && item.exitCode !== undefined && item.exitCode !== null && item.exitCode !== 0;
      const status = item.status === 'failed' || exitFailed ? 'failed' : (item.status || 'completed');
      const outputText = status === 'failed'
        ? truncateHeadTail(item.error?.message || fileSummary || item.aggregatedOutput || mcpText || (exitFailed ? `exitCode=${item.exitCode}` : ''))
        : item.error?.message
        || fileSummary
        || item.aggregatedOutput?.slice(-1500)
        || mcpText?.slice(-1500)
        || (exitFailed ? `exitCode=${item.exitCode}` : '');
      emit('tool_call_update', {
        toolCallId: item.id,
        status,
        ...(changedPaths?.length ? { changedPaths } : {}),
        content: [text(outputText)],
      });
    } else if (method === 'thread/tokenUsage/updated') {
      const tu = params?.tokenUsage;
      emit('usage_update', {
        used: tu?.last?.inputTokens ?? null,
        size: tu?.modelContextWindow ?? null,
        totalTokens: tu?.total?.totalTokens ?? null,
        cachedInputTokens: tu?.total?.cachedInputTokens ?? null,
        outputTokens: tu?.total?.outputTokens ?? null,
        reasoningOutputTokens: tu?.total?.reasoningOutputTokens ?? null,
      });
    } else if (method === 'turn/completed') {
      const turn = params?.turn || {};
      if (active.id && turn.id && active.id !== turn.id) return;
      let auditError = null;
      const errObj = turn.error;
      const errMsg = typeof errObj === 'string'
        ? errObj
        : (errObj?.message || (errObj ? JSON.stringify(errObj) : null));
      try {
        if (!active.finalEmitted && Array.isArray(turn.items)) {
          const finalText = turn.items
            .filter((entry) => entry?.type === 'agentMessage' && entry?.phase === 'final_answer' && entry?.text)
            .map((entry) => entry.text)
            .join('\n\n');
          if (finalText) {
            active.finalEmitted = true;
            emit('agent_final_message', { content: text(finalText) });
          }
        }
      } catch (err) {
        auditError = err?.message || String(err);
      } finally {
        active.finish({ stopReason: turn.status || 'completed', error: errMsg, ...(auditError ? { auditError } : {}) });
      }
    }
  }
}
