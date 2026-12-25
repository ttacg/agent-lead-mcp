import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  PACKAGE_VERSION,
  SERVER_NAME,
  classifyProxyUrl,
  resolveAcpMode,
  resolveCodexBinEnv,
  resolveDshPermissionMode,
  resolveOpenCodeBin,
  resolveSandboxProxy,
  resolveStateDir,
  resolveWorktreeGcEnabled,
} from '../src/config.mjs';
import { DeepSeekOrchestrator } from '../src/orchestrator.mjs';
import { StateStore } from '../src/state-store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function cleanEnv(overrides = {}) {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(AGENT_LEAD_|GEMINI_|DSH_|HTTP_PROXY|HTTPS_PROXY|NO_PROXY)/i.test(k)),
  );
  return { ...base, ...overrides };
}

test('package.json、plugin.json 与 MCP serverInfo 版本号保持一致', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const plugin = JSON.parse(fs.readFileSync(path.join(repoRoot, 'plugin', 'plugin.json'), 'utf8'));
  assert.equal(PACKAGE_VERSION, pkg.version);
  assert.equal(plugin.version, pkg.version);
  assert.equal(plugin.name, SERVER_NAME);

  const tempState = fs.mkdtempSync(path.join(os.tmpdir(), 'alm-ver-'));
  const child = spawn(process.execPath, [path.join(repoRoot, 'src', 'mcp-server.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: cleanEnv({ AGENT_LEAD_STATE_DIR: tempState }),
  });
  try {
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const response = await new Promise((resolve) => {
      rl.once('line', (line) => resolve(JSON.parse(line)));
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    });
    assert.equal(response.result.serverInfo.name, SERVER_NAME);
    assert.equal(response.result.serverInfo.version, pkg.version);
  } finally {
    child.stdin.end();
    await new Promise((resolve) => child.once('exit', resolve));
    fs.rmSync(tempState, { recursive: true, force: true });
  }
});

test('双轨环境变量优先级：AGENT_LEAD_* 优先于旧变量且 none 压过 ENABLE_DSH', () => {
  assert.equal(
    resolveStateDir({ AGENT_LEAD_STATE_DIR: '/new', GEMINI_DSH_STATE_DIR: '/old' }, '/fallback'),
    '/new',
  );
  assert.equal(resolveStateDir({ GEMINI_DSH_STATE_DIR: '/old' }, '/fallback'), '/old');
  assert.equal(resolveStateDir({}, '/fallback'), '/fallback');

  assert.equal(resolveAcpMode({ AGENT_LEAD_ACP: 'none', GEMINI_LEAD_ENABLE_DSH: '1' }), 'none');
  assert.equal(resolveAcpMode({ AGENT_LEAD_ACP: 'opencode', GEMINI_LEAD_ACP: 'dsh' }), 'opencode');
  assert.equal(resolveAcpMode({ GEMINI_LEAD_ENABLE_DSH: '1' }), 'dsh');
  assert.equal(resolveAcpMode({}), 'none');
  assert.throws(() => resolveAcpMode({ AGENT_LEAD_ACP: 'invalid-mode' }), /不支持的 ACP 模式/);

  assert.equal(resolveOpenCodeBin({ AGENT_LEAD_OPENCODE_BIN: 'oc-new', GEMINI_OPENCODE_BIN: 'oc-old' }), 'oc-new');
  assert.equal(resolveOpenCodeBin({}), 'opencode');
  assert.equal(resolveCodexBinEnv({ AGENT_LEAD_CODEX_BIN: 'cx-new', GEMINI_CODEX_BIN: 'cx-old' }), 'cx-new');
  assert.equal(resolveSandboxProxy({}), '');
  assert.equal(resolveSandboxProxy({ AGENT_LEAD_SANDBOX_PROXY: 'http://127.0.0.1:9001', GEMINI_SANDBOX_PROXY: 'http://127.0.0.1:9002' }), 'http://127.0.0.1:9001');
  assert.equal(resolveWorktreeGcEnabled({ AGENT_LEAD_WORKTREE_GC: '0', GEMINI_LEAD_WORKTREE_GC: '1' }), false);
  assert.equal(resolveWorktreeGcEnabled({ GEMINI_LEAD_WORKTREE_GC: '1' }), true);
  assert.equal(resolveDshPermissionMode({}), 'workspace-write');
  assert.equal(resolveDshPermissionMode({ DSH_PERMISSION_MODE: 'danger-full-access' }), 'danger-full-access');

  const redacted = classifyProxyUrl('http://alice:s3cr3t@127.0.0.1:8080');
  assert.equal(redacted.hasCredentials, true);
  assert.equal(redacted.sanitized.includes('s3cr3t'), false);
  assert.equal(redacted.sanitized.includes('alice'), false);
});

test('Codex 默认 native 会话支持跨重启续接及显式沙箱切换', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alm-native-resume-'));
  const cwd = path.join(root, 'repo');
  const codexStateDir = path.join(root, 'codex');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.join(codexStateDir, 'threads'), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const resumeCalls = [];
  const createOrch = () => new DeepSeekOrchestrator({
    executor: 'codex',
    stateDir: codexStateDir,
    lockDir: path.join(root, 'locks'),
    clientFactory: (hooks) => {
      const savedPath = (sid) => path.join(codexStateDir, 'threads', `${sid}.json`);
      return {
        start: async () => {},
        stop: async () => {},
        isAlive: () => true,
        initialized: true,
        getSavedSessionMeta: (sid) => {
          const file = savedPath(sid);
          return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
        },
        async request(method, params) {
          if (method === 'session/new') {
            const sid = 'thr-native-1';
            fs.writeFileSync(savedPath(sid), JSON.stringify({
              sessionId: sid,
              cwd: params.cwd,
              sandbox: params.sandbox || 'native',
              updatedAt: new Date().toISOString(),
            }));
            return {
              sessionId: sid,
              configOptions: [{ id: 'model', currentValue: 'example-model-a' }],
            };
          }
          if (method === 'session/resume') {
            resumeCalls.push(params);
            const meta = JSON.parse(fs.readFileSync(savedPath(params.sessionId), 'utf8'));
            return {
              configOptions: [{ id: 'model', currentValue: 'example-model-a' }],
              sandbox: params.sandbox || meta.sandbox,
            };
          }
          if (method === 'session/prompt') {
            hooks.onSessionUpdate({
              sessionId: params.sessionId,
              update: { sessionUpdate: 'agent_final_message', content: { type: 'text', text: 'ok' } },
            });
            return { stopReason: 'completed' };
          }
          return {};
        },
        notify: () => {},
      };
    },
  });

  // 第一轮：默认省略 sandbox（持久化为 native）
  const firstOrch = createOrch();
  const first = await firstOrch.runTask({ cwd, prompt: 'initial native turn' });
  assert.equal(first.status, 'completed');
  assert.equal(first.sandbox, 'native');
  await firstOrch.shutdown();

  // 第二轮：模拟重启，省略 sandbox 续接 -> 不抛错且保持 native
  const secondOrch = createOrch();
  const resumedNative = await secondOrch.runTask({ sessionId: first.sessionId, prompt: 'resume native' });
  assert.equal(resumedNative.status, 'completed');
  assert.equal(resumedNative.sandbox, 'native');
  assert.equal(resumeCalls.at(-1).sandbox, 'native');
  await secondOrch.shutdown();

  // 第三轮：模拟重启，显式切 read-only
  const thirdOrch = createOrch();
  const resumedReadOnly = await thirdOrch.runTask({ sessionId: first.sessionId, sandbox: 'read-only', prompt: 'review' });
  assert.equal(resumedReadOnly.status, 'completed');
  assert.equal(resumedReadOnly.sandbox, 'read-only');
  assert.equal(resumeCalls.at(-1).sandbox, 'read-only');
  await thirdOrch.shutdown();
});

test('install-plugin.mjs 拒绝越界名称、非托管目录、凭据代理，并支持裸命令与 --print-mcp-config', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alm-install-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const installScript = path.join(repoRoot, 'scripts', 'install-plugin.mjs');

  // 1. 拒绝路径穿越与非法名称
  for (const badName of ['..', '../escape', 'a/b', 'INVALID_UPPER', '']) {
    const res = spawnSync(process.execPath, [installScript, '--gemini-config', tmp, '--plugin-name', badName], {
      encoding: 'utf8',
    });
    assert.notEqual(res.status, 0);
  }

  // 2. 拒绝覆盖或删除非托管目录
  const unmanaged = path.join(tmp, 'plugins', 'other-plugin');
  fs.mkdirSync(unmanaged, { recursive: true });
  fs.writeFileSync(path.join(unmanaged, 'keep.txt'), 'safe');
  const rmRes = spawnSync(process.execPath, [installScript, '--gemini-config', tmp, '--plugin-name', 'other-plugin', '--remove'], {
    encoding: 'utf8',
  });
  assert.notEqual(rmRes.status, 0);
  assert.equal(fs.existsSync(path.join(unmanaged, 'keep.txt')), true);

  // 3. 拒绝包含认证信息的代理 URL
  const proxyRes = spawnSync(process.execPath, [
    installScript, '--print-mcp-config', '--proxy', 'http://user:secret@127.0.0.1:8080',
  ], { encoding: 'utf8' });
  assert.notEqual(proxyRes.status, 0);
  assert.equal(proxyRes.stdout.includes('secret'), false);

  // 4. --print-mcp-config 输出纯 JSON、不创建目录、不泄露环境代理、保留裸命令名
  const nonExistentCfg = path.join(tmp, 'never-created');
  const printed = execFileSync(process.execPath, [
    installScript,
    '--gemini-config', nonExistentCfg,
    '--acp', 'opencode',
    '--codex-bin', 'codex',
    '--opencode-bin', 'opencode',
    '--print-mcp-config',
  ], {
    encoding: 'utf8',
    env: cleanEnv({ HTTPS_PROXY: 'http://env-user:env-pass@proxy.example:8080' }),
  });
  const parsed = JSON.parse(printed);
  assert.equal(fs.existsSync(nonExistentCfg), false);
  const srv = parsed.mcpServers['agent-lead'];
  assert.equal(srv.env.AGENT_LEAD_ACP, 'opencode');
  assert.equal(srv.env.AGENT_LEAD_CODEX_BIN, 'codex');
  assert.equal(srv.env.AGENT_LEAD_OPENCODE_BIN, 'opencode');
  assert.equal(srv.env.HTTPS_PROXY, undefined);
});

test('ctl.mjs --opencode 按 executor 过滤状态与取消目标', (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alm-ctl-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const store = new StateStore(stateDir);
  store.writeSnapshot({
    acpAlive: false,
    sessions: [],
    tasks: [
      { taskId: 'task-00000001-a', executor: 'dsh', status: 'running', startedAt: '2026-12-25T10:00:00.000Z', durationSeconds: 1, toolCallCount: 0, cwd: stateDir, promptPreview: 'dsh task' },
      { taskId: 'task-00000002-b', executor: 'opencode', status: 'running', startedAt: '2026-12-25T10:00:01.000Z', durationSeconds: 2, toolCallCount: 0, cwd: stateDir, promptPreview: 'opencode task' },
    ],
  });

  const statusOut = execFileSync(process.execPath, [path.join(repoRoot, 'src', 'ctl.mjs'), '--opencode', 'status'], {
    encoding: 'utf8',
    env: cleanEnv({ AGENT_LEAD_STATE_DIR: stateDir }),
  });
  assert.match(statusOut, /task-00000002-b/);
  assert.doesNotMatch(statusOut, /task-00000001-a/);

  const wrongCancel = spawnSync(process.execPath, [
    path.join(repoRoot, 'src', 'ctl.mjs'), '--opencode', 'cancel', 'task-00000001-a', '--json',
  ], {
    encoding: 'utf8',
    env: cleanEnv({ AGENT_LEAD_STATE_DIR: stateDir }),
  });
  assert.equal(wrongCancel.status, 1);

  const rightCancel = execFileSync(process.execPath, [
    path.join(repoRoot, 'src', 'ctl.mjs'), '--opencode', 'cancel', 'task-00000002-b', '--json',
  ], {
    encoding: 'utf8',
    env: cleanEnv({ AGENT_LEAD_STATE_DIR: stateDir }),
  });
  const payload = JSON.parse(rightCancel);
  assert.equal(payload.executor, 'opencode');
  assert.equal(payload.taskId, 'task-00000002-b');
  assert.equal(payload.cancellation.state, 'requested');
});

test('doctor.mjs --json 离线运行返回 0 并脱敏带凭据代理', (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alm-doc-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const res = spawnSync(process.execPath, [
    path.join(repoRoot, 'scripts', 'doctor.mjs'),
    '--json',
    '--state-dir', stateDir,
  ], {
    encoding: 'utf8',
    env: cleanEnv({ HTTPS_PROXY: 'http://bob:topsecret@127.0.0.1:9999' }),
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.stdout.includes('topsecret'), false);
  assert.equal(res.stdout.includes('bob'), false);
  const report = JSON.parse(res.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.version, PACKAGE_VERSION);
  const proxyCheck = report.checks.find((c) => c.name === 'proxy');
  assert.equal(proxyCheck.status, 'warn');
  assert.equal(proxyCheck.detail.hasCredentials, true);
});
