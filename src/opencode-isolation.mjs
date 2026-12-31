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

/**
 * 准备 OpenCode ACP 子进程的隔离环境变量与目录，并按需安全同步 auth.json。
 * 绝不打印或返回任何凭据内容。
 *
 * @param {object} options
 * @param {string} options.stateDir 编排器状态根目录
 * @param {NodeJS.ProcessEnv} [options.env] 环境变量来源（默认 process.env）
 * @param {string} [options.homeDir] 用户主目录（默认 os.homedir()）
 * @returns {{ enabled: boolean, env: Record<string, string>, dataHome: string | null, stateHome: string | null, authSynced: boolean }}
 */
export function prepareOpenCodeIsolationEnv({ stateDir, env = process.env, homeDir = os.homedir() }) {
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

  let authSynced = false;
  if (!isSamePath(srcAuth, dstAuth)) {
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
            fs.writeFileSync(tmpAuth, srcBuf);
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
          authSynced = true;
        }
      }
    }
  }

  return {
    enabled: true,
    env: {
      XDG_DATA_HOME: dataHome,
      XDG_STATE_HOME: stateHome,
    },
    dataHome,
    stateHome,
    authSynced,
  };
}
