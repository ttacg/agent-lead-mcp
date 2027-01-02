import { withSqliteGate } from './workspace-lock.mjs';
/**
 * OpenCode 数据与状态目录隔离辅助模块。
 *
 * 仅覆写 XDG_DATA_HOME 与 XDG_STATE_HOME，保留 XDG_CONFIG_HOME 与 XDG_CACHE_HOME
 * 不变，从而复用用户原生 opencode.json 与静态二进制缓存，避免桌面端 opencode.db
 * 出现未读刷屏并减少 C 盘占用。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { resolveOpenCodeDataDir, resolveOpenCodeIsolateData } from './config.mjs';

/**
 * 判断两个路径是否指向同一位置（Windows 下忽略大小写）。
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function isSamePath(a, b) {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

// 通过 SQLite 读取已提交的 WAL，忽略导入时重新生成的行号和时间戳。
function credentialHashes(home) {
  const file = path.join(home, 'opencode', 'opencode.db');
  if (!fs.existsSync(file)) return new Set();
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 2000');
    const columns = db.prepare('PRAGMA table_info(credential)').all().map(row => row.name);
    if (!columns.includes('integration_id') || !columns.includes('value')) return new Set();
    const active = columns.includes('active') ? ' WHERE active = 1' : '';
    const rows = db.prepare('SELECT integration_id, value FROM credential' + active).all();
    return new Set(rows.map(row => createHash('sha256').update(JSON.stringify(row)).digest('hex')));
  } finally {
    db.close();
  }
}

// stdout 和 stderr 都可能含密钥。仅报告操作名和退出状态，不转发原始异常或输出。
function runAuth(executable, action, env, input) {
  const result = spawnSync(executable, ['auth', action, '--standalone'], {
    env, input, windowsHide: true, timeout: 30_000, maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error?.code === 'ENOENT') return null;
  if (result.error || result.status !== 0) {
    if (!result.error && /unknown (command|argument|option)|unrecognized (command|option)|invalid choice|opencode auth (login|logout)/i.test(result.stderr)) {
      return null;
    }
    throw new Error(`OpenCode auth ${action} --standalone failed (${result.error?.code ?? result.status ?? result.signal})`);
  }
  return result.stdout;
}

function syncCredentials(executable, env, sourceHome, dataHome, stateHome) {
  const source = credentialHashes(sourceHome);
  if (!source.size) return false;
  const matches = () => {
    const target = credentialHashes(dataHome);
    return [...source].every(hash => target.has(hash));
  };
  if (matches()) return false;

  const childEnv = { ...env };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  const input = runAuth(executable, 'export', { ...childEnv, XDG_DATA_HOME: sourceHome });
  if (!input) return false;
  try {
    if (!runAuth(executable, 'import', {
      ...childEnv, XDG_DATA_HOME: dataHome, XDG_STATE_HOME: stateHome,
    }, input)) return false;
  } finally {
    input.fill(0);
  }
  if (!matches()) throw new Error('OpenCode auth import --standalone: credential verification failed');
  return true;
}

/**
 * 准备 OpenCode ACP 子进程的隔离环境变量与目录，按需同步 SQLite 凭据或旧版 auth.json。
 * 绝不打印或返回任何凭据内容。
 *
 * @param {object} options
 * @param {string} options.stateDir 编排器状态根目录
 * @param {string} [options.executable] OpenCode CLI 路径或命令名
 * @param {NodeJS.ProcessEnv} [options.env] 环境变量来源（默认 process.env）
 * @param {string} [options.homeDir] 用户主目录（默认 os.homedir()）
 * @returns {{ enabled: boolean, env: Record<string, string>, dataHome: string | null, stateHome: string | null, authSynced: boolean }}
 */
export function prepareOpenCodeIsolationEnv({ stateDir, executable, env = process.env, homeDir = os.homedir() }) {
  if (!resolveOpenCodeIsolateData(env)) {
    return { enabled: false, env: {}, dataHome: null, stateHome: null, authSynced: false };
  }

  const baseDir = resolveOpenCodeDataDir(env, path.join(stateDir, 'opencode'));
  const dataHome = path.join(baseDir, 'data');
  const stateHome = path.join(baseDir, 'state');
  const opencodeDataDir = path.join(dataHome, 'opencode');

  fs.mkdirSync(opencodeDataDir, { recursive: true });
  fs.mkdirSync(stateHome, { recursive: true });

  const sourceDataHome = env.XDG_DATA_HOME?.trim()
    ? path.resolve(env.XDG_DATA_HOME.trim())
    : path.join(homeDir, '.local', 'share');
  const srcAuth = path.join(sourceDataHome, 'opencode', 'auth.json');
  const dstAuth = path.join(opencodeDataDir, 'auth.json');
  const authMarker = path.join(opencodeDataDir, '.synced-auth-marker');
  const credManifest = path.join(baseDir, '.synced-credentials.json');

  let authSynced = false;
  let staleCredentialsDetected = false;
  withSqliteGate(path.join(baseDir, 'init.sqlite'), () => {
    if (isSamePath(srcAuth, dstAuth)) return;
    if (executable) authSynced = syncCredentials(executable, env, sourceDataHome, dataHome, stateHome);
    // 仅记录凭据 SHA-256 哈希集合（绝不存明文），检测源已撤销但隔离库仍保留的旧凭据。
    try {
      const currentSource = credentialHashes(sourceDataHome);
      const currentTarget = credentialHashes(dataHome);
      let prevSynced = [];
      if (fs.existsSync(credManifest)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(credManifest, 'utf8'));
          if (Array.isArray(parsed)) prevSynced = parsed;
        } catch { prevSynced = []; }
      }
      staleCredentialsDetected = prevSynced.some((h) => !currentSource.has(h) && currentTarget.has(h));
      const nextManifest = [...currentSource].sort();
      if (nextManifest.length > 0 || fs.existsSync(credManifest)) {
        const tmpManifest = `${credManifest}.${process.pid}.tmp`;
        fs.writeFileSync(tmpManifest, JSON.stringify(nextManifest), { mode: 0o600 });
        fs.renameSync(tmpManifest, credManifest);
      }
    } catch { /* 诊断清单失败不影响主启动 */ }
    const lstat = fs.lstatSync(srcAuth, { throwIfNoEntry: false });
    if (lstat) {
      const stat = lstat.isSymbolicLink() ? fs.statSync(srcAuth, { throwIfNoEntry: false }) : lstat;
      if (stat?.isFile()) {
        const srcBuf = fs.readFileSync(srcAuth);
        let needsWrite = true;
        if (fs.existsSync(dstAuth)) {
          try {
            const dstBuf = fs.readFileSync(dstAuth);
            needsWrite = Buffer.compare(srcBuf, dstBuf) !== 0;
          } catch {
            needsWrite = true;
          }
        }
        if (needsWrite) {
          const tmpAuth = `${dstAuth}.${process.pid}.tmp`;
          try {
            fs.writeFileSync(tmpAuth, srcBuf, { mode: 0o600 });
            fs.renameSync(tmpAuth, dstAuth);
          } catch (err) {
            try { fs.unlinkSync(tmpAuth); } catch { /* ignore cleanup error */ }
            throw err;
          }
          try {
            fs.chmodSync(dstAuth, 0o600);
          } catch {
            // Windows 或特定文件系统可能不支持 POSIX 权限位，忽略即可。
          }
          try { fs.writeFileSync(authMarker, new Date().toISOString(), { mode: 0o600 }); } catch { /* ignore */ }
          authSynced = true;
        }
      }
    } else if (fs.existsSync(authMarker) && fs.existsSync(dstAuth)) {
      // 源 auth.json 已移除且隔离副本由本工具同步写入时，同步撤销该副本。
      try { fs.unlinkSync(dstAuth); } catch { /* ignore */ }
      try { fs.unlinkSync(authMarker); } catch { /* ignore */ }
      authSynced = true;
    }
  }, { timeoutMs: 75_000 });

  return {
    enabled: true,
    env: {
      XDG_DATA_HOME: dataHome,
      XDG_STATE_HOME: stateHome,
    },
    dataHome,
    stateHome,
    authSynced,
    ...(staleCredentialsDetected ? { staleCredentialsDetected: true } : {}),
  };
}
