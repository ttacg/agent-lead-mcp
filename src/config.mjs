/**
 * 统一版本信息、双轨环境变量解析与代理 URL 安全校验。
 *
 * 兼容原则：
 * - 新变量前缀 `AGENT_LEAD_*` 优先。
 * - 完整兜底既有 `GEMINI_*` / `DSH_*` / `OAR_CODEX_BIN` 环境变量，确保零破坏升级。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const packageJsonPath = path.resolve(__dirname, '..', 'package.json');
const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));

export const PACKAGE_VERSION = pkg.version;
export const SERVER_NAME = 'agent-lead-mcp';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * 解析状态存储根目录。
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [fallbackDir]
 * @returns {string}
 */
export function resolveStateDir(env = process.env, fallbackDir = path.resolve(__dirname, '..', '.state')) {
  const raw = env.AGENT_LEAD_STATE_DIR?.trim() || env.GEMINI_DSH_STATE_DIR?.trim();
  if (!raw) return fallbackDir;
  // 相对路径锚定到包根目录，防止不同 cwd 启动的窗口分裂出独立锁域。
  return path.isAbsolute(raw) ? raw : path.resolve(__dirname, '..', raw);
}

/**
 * 解析 ACP 槽位模式：'none' | 'opencode' | 'dsh'。
 * 显式设置的 AGENT_LEAD_ACP / GEMINI_LEAD_ACP（含 'none'）优先于旧的 *_ENABLE_DSH 开关。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {'none' | 'opencode' | 'dsh'}
 */
export function resolveAcpMode(env = process.env) {
  const raw = env.AGENT_LEAD_ACP?.trim() || env.GEMINI_LEAD_ACP?.trim() || '';
  if (raw) {
    const normalized = raw.toLowerCase();
    if (!['none', 'opencode', 'dsh'].includes(normalized)) {
      throw new Error(`不支持的 ACP 模式：${raw}（仅支持 none、opencode、dsh）。`);
    }
    return /** @type {'none' | 'opencode' | 'dsh'} */ (normalized);
  }
  if (env.AGENT_LEAD_ENABLE_DSH === '1' || env.GEMINI_LEAD_ENABLE_DSH === '1') {
    return 'dsh';
  }
  return 'none';
}

/**
 * 解析 OpenCode 可执行文件路径或命令名。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveOpenCodeBin(env = process.env) {
  return env.AGENT_LEAD_OPENCODE_BIN?.trim() || env.GEMINI_OPENCODE_BIN?.trim() || 'opencode';
}

/**
 * 解析显式覆盖的 Codex 可执行文件路径或命令名。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveCodexBinEnv(env = process.env) {
  return env.AGENT_LEAD_CODEX_BIN?.trim() || env.GEMINI_CODEX_BIN?.trim() || '';
}

/**
 * 解析仅用于 Windows 离线沙箱清空的回环代理标记。
 * 不再内置任何个人默认端口。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveSandboxProxy(env = process.env) {
  return env.AGENT_LEAD_SANDBOX_PROXY?.trim() || env.GEMINI_SANDBOX_PROXY?.trim() || '';
}

/**
 * 解析 OpenCode 默认模型（未设置时留空以继承原生配置）。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveOpenCodeDefaultModel(env = process.env) {
  return env.AGENT_LEAD_OPENCODE_MODEL ?? env.GEMINI_OPENCODE_DEFAULT_MODEL ?? '';
}

/**
 * 解析 OpenCode 默认推理强度（未设置时留空以继承原生配置）。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveOpenCodeDefaultEffort(env = process.env) {
  return env.AGENT_LEAD_OPENCODE_EFFORT ?? env.GEMINI_OPENCODE_DEFAULT_EFFORT ?? '';
}

/**
 * 解析是否启用自动过期 worktree 回收（默认关闭）。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
export function resolveWorktreeGcEnabled(env = process.env) {
  const val = env.AGENT_LEAD_WORKTREE_GC ?? env.GEMINI_LEAD_WORKTREE_GC;
  return val === '1';
}

/**
 * 严格解析布尔环境变量。
 * @param {string | undefined} raw
 * @param {boolean} defaultValue
 * @param {string} name
 * @returns {boolean}
 */
function parseBooleanEnv(raw, defaultValue, name) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return defaultValue;
  }
  const normalized = String(raw).trim().toLowerCase();
  if (['1', 'true', 'on', 'yes'].includes(normalized)) return true;
  if (['0', 'false', 'off', 'no'].includes(normalized)) return false;
  throw new Error(`环境变量 ${name} 必须是布尔值（1/0/true/false/on/off/yes/no），当前值：${String(raw).trim()}`);
}

/**
 * 解析是否对新建 Codex 线程默认启用无痕模式（ephemeral: true）。
 * 默认开启，避免后台任务污染桌面端会话列表与 C 盘 rollout。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
export function resolveCodexEphemeral(env = process.env) {
  const raw = env.AGENT_LEAD_CODEX_EPHEMERAL ?? env.GEMINI_CODEX_EPHEMERAL;
  return parseBooleanEnv(raw, true, 'AGENT_LEAD_CODEX_EPHEMERAL');
}

/**
 * 解析 Codex App Server SQLite 日志目录（--log-dir）。
 * 为空时回退 fallbackDir；设为 0/false/off/none 时禁用覆写。
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string | null} [fallbackDir]
 * @returns {string | null}
 */
export function resolveCodexLogDir(env = process.env, fallbackDir = null) {
  const raw = env.AGENT_LEAD_CODEX_LOG_DIR ?? env.GEMINI_CODEX_LOG_DIR;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallbackDir;
  }
  const trimmed = String(raw).trim();
  if (['0', 'false', 'off', 'none'].includes(trimmed.toLowerCase())) {
    return null;
  }
  return path.resolve(trimmed);
}

/**
 * 解析是否启用 OpenCode 数据与状态目录隔离（覆写 XDG_DATA_HOME 与 XDG_STATE_HOME）。
 * 默认开启，避免后台 ACP 任务污染桌面端 opencode.db 与增加 C 盘占用。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
export function resolveOpenCodeIsolateData(env = process.env) {
  const raw = env.AGENT_LEAD_OPENCODE_ISOLATE_DATA ?? env.GEMINI_OPENCODE_ISOLATE_DATA;
  return parseBooleanEnv(raw, true, 'AGENT_LEAD_OPENCODE_ISOLATE_DATA');
}

/**
 * 解析 OpenCode 隔离数据根目录。
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string | null} [fallbackDir]
 * @returns {string | null}
 */
export function resolveOpenCodeDataDir(env = process.env, fallbackDir = null) {
  const raw = env.AGENT_LEAD_OPENCODE_DATA_DIR ?? env.GEMINI_OPENCODE_DATA_DIR;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallbackDir;
  }
  return path.resolve(String(raw).trim());
}

/**
 * 严格解析非负整数环境变量，禁止吞掉合法的 0 值。
 * @param {string | undefined} raw
 * @param {number} defaultValue
 * @param {string} name
 * @returns {number}
 */
function parseNonNegativeInt(raw, defaultValue, name) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return defaultValue;
  }
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`环境变量 ${name} 必须是非负整数，当前值：${text}`);
  }
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`环境变量 ${name} 必须是安全范围内的非负整数，当前值：${text}`);
  }
  return parsed;
}

/**
 * 解析最大保留的活跃闲置会话数（默认 8，0 表示任务完成后回收全部闲置会话）。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {number}
 */
export function resolveMaxIdleSessions(env = process.env) {
  return parseNonNegativeInt(env.AGENT_LEAD_MAX_IDLE_SESSIONS, 8, 'AGENT_LEAD_MAX_IDLE_SESSIONS');
}

/**
 * 解析闲置会话回收 TTL（毫秒，默认 30 分钟；0 表示禁用按时间回收，仅保留数量上限）。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {number}
 */
export function resolveSessionIdleTtlMs(env = process.env) {
  return parseNonNegativeInt(env.AGENT_LEAD_SESSION_IDLE_TTL_MS, 1_800_000, 'AGENT_LEAD_SESSION_IDLE_TTL_MS');
}

/**
 * 解析 DSH 可选兼容模式的默认权限策略（默认收紧为 workspace-write）。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {'workspace-write' | 'danger-full-access'}
 */
export function resolveDshPermissionMode(env = process.env) {
  const mode = env.DSH_PERMISSION_MODE?.trim();
  return mode === 'danger-full-access' ? 'danger-full-access' : 'workspace-write';
}

/**
 * 校验并脱敏代理 URL，用于安装器、沙箱隔离与 doctor 诊断。
 * 绝不原样返回携带用户名/密码的 URL。
 * @param {string} raw
 * @returns {{ valid: boolean, hasCredentials: boolean, isLoopback: boolean, sanitized: string | null }}
 */
export function classifyProxyUrl(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) {
    return { valid: false, hasCredentials: false, hasQueryOrHash: false, isLoopback: false, sanitized: null };
  }
  try {
    const parsed = new URL(text);
    const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    const hasCredentials = Boolean(parsed.username || parsed.password);
    const hasQueryOrHash = Boolean(parsed.search || parsed.hash);
    const hostname = parsed.hostname.toLowerCase();
    const isLoopback = isHttp && LOOPBACK_HOSTS.has(hostname) && Boolean(parsed.port);
    const sanitized = hasCredentials
      ? `${parsed.protocol}//[redacted]@${parsed.host}`
      : `${parsed.protocol}//${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`;
    return {
      valid: isHttp,
      hasCredentials,
      hasQueryOrHash,
      isLoopback,
      sanitized: isHttp ? sanitized : null,
    };
  } catch {
    return { valid: false, hasCredentials: text.includes('@'), hasQueryOrHash: false, isLoopback: false, sanitized: null };
  }
}

export function resolveMaxConcurrentTasks(env = process.env) {
  return parseNonNegativeInt(env.AGENT_LEAD_MAX_CONCURRENT_TASKS, 6, 'AGENT_LEAD_MAX_CONCURRENT_TASKS');
}

export function resolveMaxCodexTasks(env = process.env) {
  return parseNonNegativeInt(env.AGENT_LEAD_MAX_CODEX_TASKS, 3, 'AGENT_LEAD_MAX_CODEX_TASKS');
}

export function resolveMaxOpenCodeTasks(env = process.env) {
  return parseNonNegativeInt(env.AGENT_LEAD_MAX_OPENCODE_TASKS, 4, 'AGENT_LEAD_MAX_OPENCODE_TASKS');
}

export function resolveCodexLogRetentionDays(env = process.env) {
  return parseNonNegativeInt(env.AGENT_LEAD_CODEX_LOG_RETENTION_DAYS, 7, 'AGENT_LEAD_CODEX_LOG_RETENTION_DAYS');
}
