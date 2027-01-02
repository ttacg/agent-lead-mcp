#!/usr/bin/env node
/**
 * 将 agent-lead-mcp 安装为独立的 Google Antigravity 原生插件，
 * 或输出可供 Claude Code / Cursor / Windsurf / Claude Desktop 直接复用的标准 MCP 配置 JSON。
 *
 * 安全设计：
 * - 严格校验 --plugin-name 与 --server-name，杜绝路径穿越与越界递归删除。
 * - 仅操作带有托管标记（或已知插件清单名称）的目录，拒绝覆盖/删除非托管目录。
 * - 不再静默继承或持久化环境变量中的 HTTP_PROXY / HTTPS_PROXY，且拒绝写入含账密的代理 URL。
 * - --codex-bin / --opencode-bin 保留裸命令名，不对裸命令名执行 path.resolve。
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { PACKAGE_VERSION, classifyProxyUrl } from '../src/config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const sourcePluginDir = path.join(repoRoot, 'plugin');
const MANAGED_MARKER = '.agent-lead-managed';
const PLUGIN_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SERVER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const KNOWN_PLUGIN_NAMES = new Set(['agent-lead-mcp', 'gemini-deepseek-lead']);

const { values } = parseArgs({
  options: {
    'gemini-config': { type: 'string', default: path.join(os.homedir(), '.gemini', 'config') },
    'state-dir': { type: 'string', default: path.join(repoRoot, '.state') },
    'plugin-name': { type: 'string', default: 'agent-lead-mcp' },
    'server-name': { type: 'string', default: 'agent-lead' },
    'acp': { type: 'string', default: 'none' },
    'node-bin': { type: 'string', default: process.execPath },
    'codex-bin': { type: 'string' },
    'opencode-bin': { type: 'string' },
    'proxy': { type: 'string', default: '' },
    'dsh-permission-mode': { type: 'string', default: 'workspace-write' },
    'print-mcp-config': { type: 'boolean', default: false },
    'force': { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
    'remove': { type: 'boolean', default: false },
  },
});

const pluginName = values['plugin-name'];
const serverName = values['server-name'];
const acpMode = values.acp.toLowerCase();

if (!PLUGIN_NAME_RE.test(pluginName)) {
  throw new Error(`非法的 --plugin-name：${pluginName}（仅允许小写字母、数字和连字符，长度 1-64）。`);
}
if (!SERVER_NAME_RE.test(serverName)) {
  throw new Error(`非法的 --server-name：${serverName}（仅允许小写字母、数字、连字符和下划线，长度 1-64）。`);
}
if (!['none', 'opencode', 'dsh'].includes(acpMode)) {
  throw new Error(`非法的 --acp：${values.acp}（仅支持 none、opencode 或 dsh）。`);
}
if (!['workspace-write', 'danger-full-access'].includes(values['dsh-permission-mode'])) {
  throw new Error('Use --dsh-permission-mode workspace-write or danger-full-access.');
}

/** 仅对含路径分隔符的值执行 path.resolve，保留裸命令名（如 codex / opencode）。 */
function normalizeExecutable(value) {
  const trimmed = value.trim();
  if (!trimmed) return '';
  return /[\\/]/.test(trimmed) ? path.resolve(trimmed).replace(/\\/g, '/') : trimmed;
}

const proxyUrl = values.proxy?.trim() || '';
let sandboxProxy = '';
if (proxyUrl) {
  const info = classifyProxyUrl(proxyUrl);
  if (info.hasCredentials) {
    throw new Error('拒绝将包含认证信息（username:password）的代理 URL 写入配置或打印输出，请在运行环境外部注入代理变量。');
  }
  if (info.hasQueryOrHash) {
    throw new Error('拒绝将包含查询参数或片段（? / #）的代理 URL 写入配置或打印输出，避免泄露内嵌令牌。');
  }
  if (!info.valid) {
    throw new Error('非法的 --proxy 地址：仅支持 http:// 或 https:// URL。');
  }
  if (info.isLoopback) {
    sandboxProxy = proxyUrl;
  }
}

const serverScript = path.join(repoRoot, 'src', 'mcp-server.mjs').replace(/\\/g, '/');
const stateDir = path.resolve(values['state-dir']).replace(/\\/g, '/');
const nodeBin = normalizeExecutable(values['node-bin']) || process.execPath.replace(/\\/g, '/');

const renderedEnv = {
  AGENT_LEAD_STATE_DIR: stateDir,
  AGENT_LEAD_ACP: acpMode,
  ...(acpMode === 'dsh' ? { DSH_PERMISSION_MODE: values['dsh-permission-mode'] } : {}),
  ...(values['codex-bin'] ? { AGENT_LEAD_CODEX_BIN: normalizeExecutable(values['codex-bin']) } : {}),
  ...(values['opencode-bin'] ? { AGENT_LEAD_OPENCODE_BIN: normalizeExecutable(values['opencode-bin']) } : {}),
  ...(proxyUrl ? {
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    ...(sandboxProxy ? { AGENT_LEAD_SANDBOX_PROXY: sandboxProxy } : {}),
    NO_PROXY: '127.0.0.1,localhost,::1',
  } : {}),
};

const renderedMcpConfig = {
  mcpServers: {
    [serverName]: {
      command: nodeBin,
      args: [serverScript],
      env: renderedEnv,
    },
  },
};

if (values['print-mcp-config']) {
  process.stdout.write(JSON.stringify(renderedMcpConfig, null, 2) + '\n');
  process.exit(0);
}

const pluginsRoot = path.resolve(values['gemini-config'], 'plugins');
const targetDir = path.resolve(pluginsRoot, pluginName);
if (path.dirname(targetDir) !== pluginsRoot) {
  throw new Error(`插件目标路径越界：${targetDir}`);
}

/** 校验已存在目标目录不是符号链接且归属于本工具托管。 */
function assertSafeManagedTarget(dir) {
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink()) {
    throw new Error(`拒绝操作符号链接/目录联接：${dir}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`目标路径不是目录：${dir}`);
  }
  const markerPath = path.join(dir, MANAGED_MARKER);
  if (fs.existsSync(markerPath)) {
    return;
  }
  const manifestPath = path.join(dir, 'plugin.json');
  if (fs.existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (KNOWN_PLUGIN_NAMES.has(manifest?.name)) {
        return;
      }
    } catch {
      // 清单损坏时不视为托管目录
    }
  }
  throw new Error(`拒绝覆盖或删除非托管目录：${dir}（缺少 ${MANAGED_MARKER} 或受信任的 plugin.json）。`);
}

/** 校验目标子路径不是符号链接/目录联接且类型匹配 */
function assertSafeTargetPath(targetPath, expectedType) {
  const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isSymbolicLink()) {
    throw new Error(`拒绝操作符号链接/目录联接：${targetPath}`);
  }
  if (expectedType === 'dir' && !stat.isDirectory()) {
    throw new Error(`目标路径类型冲突（期望目录）：${targetPath}`);
  }
  if (expectedType === 'file' && !stat.isFile()) {
    throw new Error(`目标路径类型冲突（期望文件）：${targetPath}`);
  }
}

/** 递归预检待写入目录与配置文件，防止目标内部存在符号链接/目录联接逃逸 */
function assertSafeInstallTree(srcDir, dstDir) {
  assertSafeTargetPath(dstDir, 'dir');
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      assertSafeInstallTree(srcPath, dstPath);
    } else {
      assertSafeTargetPath(dstPath, 'file');
    }
  }
  if (srcDir === sourcePluginDir) {
    assertSafeTargetPath(path.join(dstDir, 'mcp_config.json'), 'file');
    assertSafeTargetPath(path.join(dstDir, MANAGED_MARKER), 'file');
  }
}

if (values.remove) {
  if (fs.existsSync(targetDir)) {
    assertSafeManagedTarget(targetDir);
    if (!values['dry-run']) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
    console.log(JSON.stringify({ action: 'removed', targetDir, dryRun: values['dry-run'] }, null, 2));
  } else {
    console.log(JSON.stringify({ action: 'not_found', targetDir, dryRun: values['dry-run'] }, null, 2));
  }
  process.exit(0);
}

/** 计算目录内所有常规文件的相对路径 -> SHA-256 映射 */
function hashTree(dir, base = dir, out = {}) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full).replaceAll('\\', '/');
    if (rel === MANAGED_MARKER) continue;
    if (entry.isDirectory()) {
      hashTree(full, base, out);
    } else if (entry.isFile()) {
      out[rel] = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    }
  }
  return out;
}

const upgrading = !!fs.lstatSync(targetDir, { throwIfNoEntry: false });
if (upgrading) {
  assertSafeManagedTarget(targetDir);
  assertSafeInstallTree(sourcePluginDir, targetDir);
  if (!values.force) {
    const existingConfigPath = path.join(targetDir, 'mcp_config.json');
    const renderedText = JSON.stringify(renderedMcpConfig, null, 2) + '\n';
    if (fs.existsSync(existingConfigPath) && fs.readFileSync(existingConfigPath, 'utf8') !== renderedText) {
      throw new Error(`目标插件目录已存在不同配置：${targetDir}。为避免覆盖自定义项，请确认后传入 --force。`);
    }
    const markerPath = path.join(targetDir, MANAGED_MARKER);
    let prevFiles = null;
    if (fs.existsSync(markerPath)) {
      try {
        const markerData = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
        if (markerData?.files && typeof markerData.files === 'object') prevFiles = markerData.files;
      } catch { /* 旧版或非 JSON 标记按无清单处理 */ }
    }
    const baseline = prevFiles || {
      ...hashTree(sourcePluginDir),
      'mcp_config.json': createHash('sha256').update(renderedText).digest('hex'),
    };
    const current = hashTree(targetDir);
    const changed = [];
    for (const [rel, sha] of Object.entries(current)) {
      if (!Object.hasOwn(baseline, rel) || baseline[rel] !== sha) changed.push(rel);
    }
    if (changed.length > 0) {
      throw new Error(`目标插件目录存在新增或修改的自定义文件（${changed.slice(0, 10).join('、')}），为避免数据丢失请确认后传入 --force。`);
    }
  }
}

/** 递归复制目录 */
function copyDir(src, dst) {
  assertSafeTargetPath(dst, 'dir');
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, dstPath);
    } else {
      assertSafeTargetPath(dstPath, 'file');
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

if (!values['dry-run']) {
  fs.mkdirSync(pluginsRoot, { recursive: true });
  const staging = path.join(pluginsRoot, '.' + pluginName + '.staging-' + randomUUID());
  const backup = path.join(pluginsRoot, '.' + pluginName + '.bak-' + randomUUID());
  fs.mkdirSync(staging);
  try {
    // 先完整渲染临时目录，正式路径上只发布已就绪的插件。
    copyDir(sourcePluginDir, staging);
    fs.writeFileSync(path.join(staging, 'mcp_config.json'), JSON.stringify(renderedMcpConfig, null, 2) + '\n');
    const marker = { managedBy: 'agent-lead-mcp', version: PACKAGE_VERSION, pluginName, serverName, files: hashTree(staging) };
    fs.writeFileSync(path.join(staging, MANAGED_MARKER), JSON.stringify(marker, null, 2) + '\n');
    if (upgrading) fs.renameSync(targetDir, backup);
    try {
      fs.renameSync(staging, targetDir);
    } catch (error) {
      // 若恢复也失败，保留备份供人工恢复。
      if (upgrading) fs.renameSync(backup, targetDir);
      throw error;
    }
    if (upgrading) fs.rmSync(backup, { recursive: true, force: true });
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

console.log(JSON.stringify({
  action: 'installed',
  dryRun: values['dry-run'],
  targetDir,
  serverName,
  acp: acpMode,
  mcpCommand: nodeBin,
  serverScript,
  stateDir,
}, null, 2));
