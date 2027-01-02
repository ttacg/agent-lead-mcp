#!/usr/bin/env node
/**
 * 离线环境自检工具（doctor，含临时可写/硬链接探测并自动清理）。
 *
 * 特点：
 * - 绝不启动真实模型或消耗订阅额度。
 * - 检查 Node >= 22.13.0、node:sqlite 事务能力、目标状态目录硬链接原子发布、Git、Codex/OpenCode 与代理配置。
 * - 代理检查严格脱敏，绝不打印含用户名/密码的原始 URL。
 * - 仅当存在 error 级阻塞项时退出码为 1，确保无模型环境的 CI 稳定返回 0。
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  PACKAGE_VERSION,
  classifyProxyUrl,
  resolveAcpMode,
  resolveCodexEphemeral,
  resolveCodexLogDir,
  resolveOpenCodeBin,
  resolveOpenCodeDataDir,
  resolveOpenCodeIsolateData,
  resolveSandboxProxy,
  resolveStateDir,
} from '../src/config.mjs';
import { resolveCodexExecutable, supportsCodexLogDir } from '../src/codex-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIN_NODE = [22, 13, 0];

const { values } = parseArgs({
  options: {
    json: { type: 'boolean', default: false },
    'state-dir': { type: 'string' },
    acp: { type: 'string' },
    'codex-bin': { type: 'string' },
    'opencode-bin': { type: 'string' },
  },
});

function parseNodeVersion(v) {
  const parts = v.replace(/^v/, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

function versionAtLeast(actual, required) {
  for (let i = 0; i < 3; i++) {
    if (actual[i] !== required[i]) return actual[i] > required[i];
  }
  return true;
}

function probeBinary(cmd, args = ['--version']) {
  try {
    const out = execFileSync(cmd, args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, version: String(out || '').trim().split(/\r?\n/)[0] || 'unknown' };
  } catch (err) {
    return { ok: false, error: err?.code === 'ENOENT' ? 'not_found' : (err?.message || String(err)) };
  }
}

async function runDoctor() {
  const checks = [];

  // 1. Node.js 版本
  const nodeVer = parseNodeVersion(process.version);
  const nodeOk = versionAtLeast(nodeVer, MIN_NODE);
  checks.push({
    name: 'node_version',
    status: nodeOk ? 'ok' : 'error',
    detail: nodeOk
      ? `${process.version} (>= v${MIN_NODE.join('.')})`
      : `${process.version} is older than required v${MIN_NODE.join('.')}`,
  });

  const rawStateEnv = process.env.AGENT_LEAD_STATE_DIR?.trim() || process.env.GEMINI_DSH_STATE_DIR?.trim() || '';
  const defaultState = resolveStateDir(process.env, path.resolve(__dirname, '..', '.state'));
  const targetState = path.resolve(values['state-dir'] || defaultState);
  if (!values['state-dir'] && rawStateEnv && !path.isAbsolute(rawStateEnv)) {
    checks.push({
      name: 'state_dir_env',
      status: 'warn',
      detail: `Relative state dir "${rawStateEnv}" resolved to ${targetState}; prefer an absolute path for deterministic multi-window locking`,
    });
  }
  // 在状态目录最近的现有祖先目录上验证磁盘事务，避免留下空目录。
  let probeDir = targetState;
  while (!fs.existsSync(probeDir) && path.dirname(probeDir) !== probeDir) probeDir = path.dirname(probeDir);

  try {
    const { DatabaseSync } = await import('node:sqlite');
    const temp = fs.mkdtempSync(path.join(probeDir, '.doctor-sqlite-'));
    try {
      const db = new DatabaseSync(path.join(temp, 'probe.sqlite'));
      try {
        db.exec("CREATE TABLE t (val TEXT); BEGIN IMMEDIATE; INSERT INTO t VALUES ('ok'); COMMIT;");
        if (db.prepare('SELECT val FROM t').get()?.val !== 'ok') throw new Error('unexpected query result');
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
    }
    checks.push({ name: 'node_sqlite', status: 'ok', detail: 'On-disk CREATE TABLE, BEGIN IMMEDIATE, INSERT, COMMIT and readback succeeded' });
  } catch (err) {
    checks.push({ name: 'node_sqlite', status: 'error', detail: err?.message || String(err) });
  }

  // 3. 状态目录可写性与硬链接能力
  try {
    fs.accessSync(probeDir, fs.constants.R_OK | fs.constants.W_OK);
    const nonce = `.doctor-${process.pid}-${randomUUID()}`;
    const src = path.join(probeDir, `${nonce}.src`);
    const dst = path.join(probeDir, `${nonce}.dst`);
    try {
      fs.writeFileSync(src, 'ok', 'utf8');
      fs.linkSync(src, dst);
      checks.push({
        name: 'state_dir_fs',
        status: 'ok',
        detail: `Writable with hard-link support (${probeDir})`,
      });
    } finally {
      for (const f of [dst, src]) {
        try { fs.unlinkSync(f); } catch { /* ignore cleanup error */ }
      }
    }
  } catch (err) {
    checks.push({
      name: 'state_dir_fs',
      status: 'error',
      detail: `State filesystem check failed at ${probeDir}: ${err?.message || err}`,
    });
  }

  // 4. Git（用于 worktree 隔离）
  const gitRes = probeBinary('git', ['--version']);
  checks.push({
    name: 'git',
    status: gitRes.ok ? 'ok' : 'warn',
    detail: gitRes.ok ? gitRes.version : `git unavailable (${gitRes.error}); isolation="worktree" will not work`,
  });

  // 5. Codex 可执行文件探测（离线检查 --version）
  const codexBin = resolveCodexExecutable({ executable: values['codex-bin'] });
  const codexRes = probeBinary(codexBin, ['--version']);
  checks.push({
    name: 'codex',
    status: codexRes.ok ? 'ok' : 'warn',
    detail: codexRes.ok
      ? `${codexBin} (${codexRes.version})`
      : `${codexBin} not runnable (${codexRes.error}); install/login Codex CLI to dispatch codex_* tasks`,
  });

  // 6. ACP 模式与 OpenCode 探测
  let acpMode = 'none';
  try {
    acpMode = values.acp ? values.acp.toLowerCase() : resolveAcpMode(process.env);
    if (!['none', 'opencode', 'dsh'].includes(acpMode)) {
      throw new Error(`unsupported ACP mode: ${acpMode}`);
    }
  } catch (err) {
    checks.push({ name: 'acp_mode', status: 'error', detail: err.message });
    acpMode = 'none';
  }
  const opencodeBin = values['opencode-bin']?.trim() || resolveOpenCodeBin(process.env);
  const opencodeRes = probeBinary(opencodeBin, ['--version']);
  checks.push({
    name: 'opencode',
    status: opencodeRes.ok ? 'ok' : (acpMode === 'opencode' ? 'warn' : 'info'),
    detail: opencodeRes.ok
      ? `${opencodeBin} (${opencodeRes.version})`
      : (acpMode === 'opencode'
        ? `${opencodeBin} not runnable (${opencodeRes.error}); OpenCode ACP mode is enabled`
        : `not enabled (current ACP mode: ${acpMode})`),
  });

  // 7. 会话隔离与日志导流配置（只读展示生效策略，不读取或打印任何凭据）
  try {
    const codexEphemeral = resolveCodexEphemeral(process.env);
    const codexLogDir = resolveCodexLogDir(process.env, path.join(targetState, 'codex', 'logs'));
    const codexLogDirSupported = codexRes.ok ? supportsCodexLogDir({ executable: codexBin }) : null;
    const opencodeIsolateData = resolveOpenCodeIsolateData(process.env);
    const opencodeDataDir = opencodeIsolateData
      ? resolveOpenCodeDataDir(process.env, path.join(targetState, 'opencode'))
      : null;
    checks.push({
      name: 'session_isolation',
      status: 'ok',
      detail: {
        codexEphemeral,
        codexLogDir: codexLogDir
          ? (codexLogDirSupported === false ? 'fallback_native (unsupported_by_cli)' : codexLogDir)
          : 'native',
        codexLogDirSupported,
        opencodeIsolateData,
        opencodeDataDir: opencodeDataDir || 'native',
      },
    });
  } catch (err) {
    checks.push({ name: 'session_isolation', status: 'error', detail: err.message });
  }

  // 8. 代理脱敏检测（绝不输出真实凭据）
  const rawHttpProxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';
  const sandboxProxy = resolveSandboxProxy(process.env);
  const proxyInfo = classifyProxyUrl(rawHttpProxy);
  const sandboxInfo = classifyProxyUrl(sandboxProxy);
  let proxyStatus = 'info';
  if (proxyInfo.hasCredentials || sandboxInfo.hasCredentials) proxyStatus = 'warn';
  else if (rawHttpProxy && !proxyInfo.valid) proxyStatus = 'warn';
  checks.push({
    name: 'proxy',
    status: proxyStatus,
    detail: {
      configured: Boolean(rawHttpProxy),
      type: rawHttpProxy ? (proxyInfo.valid ? (proxyInfo.isLoopback ? 'loopback' : 'remote') : 'invalid') : 'none',
      hasCredentials: proxyInfo.hasCredentials || sandboxInfo.hasCredentials,
      sandboxMarkerConfigured: Boolean(sandboxProxy),
      sandboxIsolated: Boolean(sandboxProxy && sandboxInfo.valid && !sandboxInfo.hasCredentials && sandboxInfo.isLoopback && rawHttpProxy === sandboxProxy),
      ...(proxyInfo.hasCredentials ? { note: 'Proxy credentials detected and redacted from output' } : {}),
    },
  });

  const hasError = checks.some((c) => c.status === 'error');
  const summary = {
    version: PACKAGE_VERSION,
    platform: process.platform,
    arch: process.arch,
    acpMode,
    ok: !hasError,
    checks,
  };

  if (values.json) {
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
  } else {
    console.log(`agent-lead-mcp doctor v${PACKAGE_VERSION} (${process.platform}/${process.arch})`);
    for (const c of checks) {
      const label = c.status.toUpperCase().padEnd(5);
      const detail = typeof c.detail === 'string' ? c.detail : JSON.stringify(c.detail);
      console.log(`  [${label}] ${c.name}: ${detail}`);
    }
    console.log(hasError ? '\nResult: FAILED (blocking errors found)' : '\nResult: OK');
  }
  process.exitCode = hasError ? 1 : 0;
}

await runDoctor();
