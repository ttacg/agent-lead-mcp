import assert from 'node:assert/strict';
import test from 'node:test';
import { DshAcpClient } from '../src/acp-client.mjs';
import { CodexClient, resolveCodexExecutable, sandboxProxyArgs } from '../src/codex-client.mjs';
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

test('仅隔离 Windows 离线命令中显式标记的回环代理，保留主进程和其他代理配置', () => {
  const proxy = 'http://127.0.0.1:18080';
  const env = Object.freeze({ HTTP_PROXY: proxy, HTTPS_PROXY: proxy });
  // 未显式设置 sandbox 代理标记时，不主动清空任何代理
  assert.deepEqual(sandboxProxyArgs('win32', env), []);
  // 显式设置回环代理标记时，仅清空精确匹配项
  assert.deepEqual(sandboxProxyArgs('win32', { ...env, AGENT_LEAD_SANDBOX_PROXY: proxy }), [
    '-c', 'shell_environment_policy.set.HTTP_PROXY=""', '-c', 'shell_environment_policy.set.HTTPS_PROXY=""',
  ]);
  // 向后兼容旧变量 GEMINI_SANDBOX_PROXY
  assert.deepEqual(sandboxProxyArgs('win32', { HTTP_PROXY: proxy, GEMINI_SANDBOX_PROXY: proxy }), [
    '-c', 'shell_environment_policy.set.HTTP_PROXY=""',
  ]);
  assert.deepEqual(sandboxProxyArgs('linux', { ...env, AGENT_LEAD_SANDBOX_PROXY: proxy }), []);
  assert.deepEqual(sandboxProxyArgs('win32', { HTTP_PROXY: 'http://other:1234', AGENT_LEAD_SANDBOX_PROXY: proxy }), []);
  // 含凭据的代理 URL 不做注入
  const authProxy = 'http://user:pass@127.0.0.1:18080';
  assert.deepEqual(sandboxProxyArgs('win32', { HTTP_PROXY: authProxy, AGENT_LEAD_SANDBOX_PROXY: authProxy }), []);
});

test('安装器标记自定义回环代理，沙箱只隔离匹配项', t => {
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-plugin-'));
  t.after(() => fs.rmSync(config, { recursive: true, force: true }));
  const proxy = 'http://localhost:7890';
  execFileSync(process.execPath, ['scripts/install-plugin.mjs', '--gemini-config', config, '--proxy', proxy]);
  const file = path.join(config, 'plugins', 'agent-lead-mcp', 'mcp_config.json');
  const { env } = JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers['agent-lead'];
  assert.equal(env.AGENT_LEAD_SANDBOX_PROXY, proxy);
  assert.equal(sandboxProxyArgs('win32', env).length, 4);
  assert.deepEqual(sandboxProxyArgs('win32', { ...env, HTTP_PROXY: 'http://127.0.0.1:18080' }),
    ['-c', 'shell_environment_policy.set.HTTPS_PROXY=""']);
  assert.deepEqual(sandboxProxyArgs('linux', env), []);
  const remote = 'http://other:7890';
  assert.deepEqual(sandboxProxyArgs('win32', { HTTP_PROXY: remote, AGENT_LEAD_SANDBOX_PROXY: remote }), []);
});

test('会话写入根绑定实际工作目录，切换只读时不携带写权限', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-policy-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const client = new CodexClient({ stateDir, executable: 'codex' });
  const cwd = path.join(stateDir, '工作树 A');
  const sessionId = 'test';
  client.threads.set(sessionId, { sessionId, cwd });
  const calls = [];
  client.rpc.request = async (method, params) => {
    assert.equal(method, 'turn/start');
    assert.equal(params.cwd, cwd);
    calls.push(params.sandboxPolicy);
    client.rpc.onNotification('turn/completed', { threadId: sessionId, turn: { status: 'interrupted' } });
  };
  for (const sandbox of ['workspace-write', 'read-only']) {
    await client.request('session/prompt', { sessionId, sandbox, prompt: [] });
  }
  assert.deepEqual(calls, [
    { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true },
    { type: 'readOnly', networkAccess: false },
  ]);
});

const defaultRoot = 'C:\\Program Files\\WindowsApps';
const packageName = (version) => 'OpenAI.Codex_' + version + '_x64__example';
const packageFile = (name, root = defaultRoot) => root + '\\' + name + '\\app\\resources\\codex.exe';

function probe({ executable, env = {}, platform = 'win32', files = [], names = [], error } = {}) {
  const scans = [];
  const result = resolveCodexExecutable({
    executable, env, platform,
    existsSync: (file) => files.includes(file),
    readdirSync: (root) => {
      scans.push(root);
      if (error) throw error;
      return names;
    },
    execFileSync: () => { throw new Error('stubbed reg unavailable'); },
    readFileSync: () => { throw new Error('stubbed config unavailable'); },
  });
  return { result, scans };
}

test('显式命令名或有效路径优先于 GEMINI_CODEX_BIN，命中后不扫描', () => {
  const env = { GEMINI_CODEX_BIN: 'codex-env.exe' };
  const file = 'D:\\My Tools\\codex.exe';
  assert.deepEqual(probe({ executable: 'codex-cli.exe', env }), { result: 'codex-cli.exe', scans: [] });
  assert.deepEqual(probe({ executable: file, env, files: [file] }), { result: file, scans: [] });
});

test('显式路径失效或为空时，直接使用 GEMINI_CODEX_BIN 的有效路径或命令名', () => {
  const file = 'D:\\Tools\\codex.exe';
  const env = { GEMINI_CODEX_BIN: file };
  for (const executable of ['C:\\old\\codex.exe', './missing/codex', '']) {
    assert.deepEqual(probe({ executable, env, files: [file] }), { result: file, scans: [] });
  }
  assert.deepEqual(probe({ env: { GEMINI_CODEX_BIN: 'codex-env' } }), { result: 'codex-env', scans: [] });
});

test('商店升级后跳过失效的 GEMINI_CODEX_BIN，在自定义 ProgramFiles 中优先找到新版本', () => {
  const root = 'D:\\Program Files\\WindowsApps';
  const old = packageName('26.1209.2770.0');
  const current = packageName('26.1210.0.0');
  const fallback = 'D:\\backup\\codex.exe';
  const env = { ProgramFiles: 'D:\\Program Files', GEMINI_CODEX_BIN: packageFile(old, root), OAR_CODEX_BIN: fallback };
  const file = packageFile(current, root);
  assert.deepEqual(probe({ env, names: [current], files: [file, fallback] }), { result: file, scans: [root] });
});

test('WindowsApps 按各段数字比较版本，跳过缺少可执行文件的残留包及无关包', () => {
  for (const [older, newer] of [
    ['26.9.1.0', '26.12.0.0'],
    ['26.1201.5006.0', '26.1209.2770.0'],
    ['26.1209.2770.0', '26.1210.0.0'],
    ['26.1210.9.0', '26.1210.10.0'],
    ['26.1210.10.9', '26.1210.10.12'],
  ]) {
    const unrelated = 'OpenAI.CodexBeta_99.0.0.0_x64__example';
    const names = [unrelated, packageName(older), packageName(newer), packageName('27.0.0.0')];
    const files = [packageFile(unrelated), packageFile(packageName(older)), packageFile(packageName(newer))];
    assert.deepEqual(probe({ names, files }), { result: packageFile(packageName(newer)), scans: [defaultRoot] });
  }
});

test('WindowsApps 不存在或无权读取时，安全回退至有效的 OAR_CODEX_BIN', () => {
  const file = 'E:\\backup\\codex.exe';
  for (const code of ['ENOENT', 'EACCES']) {
    const error = Object.assign(new Error(code), { code });
    const env = { OAR_CODEX_BIN: file };
    assert.deepEqual(probe({ env, files: [file], error }), { result: file, scans: [defaultRoot] });
  }
});

test('Windows 无可用安装且 OAR_CODEX_BIN 缺失或无效时返回 codex.exe', () => {
  for (const value of [undefined, '', 'missing.exe', 'C:\\missing\\codex.exe']) {
    const env = { GEMINI_CODEX_BIN: '', OAR_CODEX_BIN: value };
    assert.equal(probe({ env, names: [packageName('27.0.0.0')] }).result, 'codex.exe');
  }
});

test('非 Windows 平台跳过商店扫描，使用有效的 OAR_CODEX_BIN 或返回 codex', () => {
  const file = '/opt/bin/codex';
  const options = { platform: 'linux', env: { OAR_CODEX_BIN: file } };
  assert.deepEqual(probe({ ...options, files: [file] }), { result: file, scans: [] });
  assert.deepEqual(probe(options), { result: 'codex', scans: [] });
});

test('WindowsApps 无权列举时，通过 HKCU 注册表发现最新商店版 codex.exe', () => {
  const newerRoot = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1212.4238.0_x64__2p2nqsd0c76g0';
  const olderRoot = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0';
  const newerExe = newerRoot + '\\app\\resources\\codex.exe';
  const olderExe = olderRoot + '\\app\\resources\\codex.exe';
  const result = resolveCodexExecutable({
    env: { OAR_CODEX_BIN: 'D:\\old\\codex.exe' },
    platform: 'win32',
    existsSync: (file) => [newerExe, olderExe, 'D:\\old\\codex.exe'].includes(file),
    readdirSync: () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); },
    execFileSync: (_cmd, args) => {
      if (args.includes('/v')) {
        const root = args[1].includes('26.1212') ? newerRoot : olderRoot;
        return `\r\n${args[1]}\r\n    PackageRootFolder    REG_SZ    ${root}\r\n`;
      }
      return [
        'HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0',
        'HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.Codex_26.1212.4238.0_x64__2p2nqsd0c76g0',
      ].join('\r\n');
    },
    readFileSync: () => { throw new Error('should not read config.toml'); },
  });
  assert.equal(result, newerExe);
});

test('注册表不可用时，通过 CODEX_HOME config.toml 的 CODEX_CLI_PATH 兜底发现', () => {
  const cliPath = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1212.4238.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe';
  const result = resolveCodexExecutable({
    env: { CODEX_HOME: 'C:\\Users\\Demo\\.codex', OAR_CODEX_BIN: 'D:\\old\\codex.exe' },
    platform: 'win32',
    existsSync: (file) => [cliPath, 'D:\\old\\codex.exe'].includes(file),
    readdirSync: () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); },
    execFileSync: () => { throw new Error('reg failed'); },
    readFileSync: (file) => {
      assert.equal(file, 'C:\\Users\\Demo\\.codex\\config.toml');
      return `model = "example-model-a"\nCODEX_CLI_PATH = '${cliPath}'\n`;
    },
  });
  assert.equal(result, cliPath);
});

test('CodexClient 支持 sandbox 透传与持久化、精简 models、事件分离及完整用量回收', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-codex-proto-'));
  const cwd = path.join(stateDir, 'proj');
  fs.mkdirSync(cwd, { recursive: true });
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const updates = [];
  const client = new CodexClient({
    stateDir,
    executable: 'codex',
    onSessionUpdate: (u) => updates.push(u.update),
  });

  const rpcCalls = [];
  client.rpc.request = async (method, params, options) => {
    rpcCalls.push({ method, params, options });
    if (method === 'model/list') {
      return {
        data: [
          {
            id: 'example-model-a',
            model: 'example-model-a',
            displayName: 'Example Model A',
            description: 'Very long marketing text that should be stripped',
            isDefault: true,
            defaultReasoningEffort: 'low',
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
          },
          { id: 'hidden-model', model: 'hidden-model', hidden: true, supportedReasoningEfforts: [] },
        ],
        nextCursor: null,
      };
    }
    if (method === 'thread/start') {
      return { thread: { id: 'thr-1' }, model: 'example-model-a', reasoningEffort: 'low' };
    }
    if (method === 'turn/start') {
      queueMicrotask(() => {
        client.rpc.onNotification('item/completed', {
          threadId: 'thr-1',
          item: { type: 'agentMessage', id: 'm1', phase: 'commentary', text: '正在检查' },
        });
        client.rpc.onNotification('item/started', {
          threadId: 'thr-1',
          item: {
            type: 'fileChange',
            id: 'fc1',
            changes: [{ kind: { type: 'update' }, path: 'src/a.mjs', diff: 'HUGE_DIFF_IGNORED' }],
          },
        });
        client.rpc.onNotification('item/completed', {
          threadId: 'thr-1',
          item: {
            type: 'fileChange',
            id: 'fc1',
            status: 'completed',
            changes: [{ kind: { type: 'update' }, path: 'src/a.mjs', diff: 'HUGE_DIFF_IGNORED' }],
          },
        });
        client.rpc.onNotification('item/completed', {
          threadId: 'thr-1',
          item: { type: 'commandExecution', id: 'cmd1', status: 'completed', exitCode: 2, aggregatedOutput: 'err' },
        });
        client.rpc.onNotification('thread/tokenUsage/updated', {
          threadId: 'thr-1',
          tokenUsage: {
            last: { inputTokens: 1200 },
            total: { totalTokens: 3400, cachedInputTokens: 800, outputTokens: 150, reasoningOutputTokens: 20 },
            modelContextWindow: 258400,
          },
        });
        client.rpc.onNotification('item/completed', {
          threadId: 'thr-1',
          item: { type: 'agentMessage', id: 'm2', phase: 'final_answer', text: '最终结论' },
        });
        client.rpc.onNotification('turn/completed', {
          threadId: 'thr-1',
          turn: { status: 'completed', error: null, items: [] },
        });
      });
      return { turn: { id: 'turn-1' } };
    }
    return {};
  };

  const models = await client.models();
  assert.equal(models.length, 1);
  assert.equal('description' in models[0], false);
  assert.equal('id' in models[0], false);

  const opened = await client.request('session/new', { cwd, sandbox: 'read-only' });
  assert.equal(opened.sessionId, 'thr-1');
  assert.equal(rpcCalls.find((c) => c.method === 'thread/start').params.sandbox, 'read-only');
  assert.equal(rpcCalls.find((c) => c.method === 'thread/start').options.timeoutMs, 90000);

  await client.request('session/set_config_option', { sessionId: 'thr-1', configId: 'reasoning_effort', value: 'high' });
  await assert.rejects(
    () => client.request('session/set_config_option', { sessionId: 'thr-1', configId: 'reasoning_effort', value: 'invalid-tier' }),
    /不支持 reasoning_effort/,
  );

  const savedMeta = client.getSavedSessionMeta('thr-1');
  assert.equal(savedMeta.sandbox, 'read-only');
  assert.equal(savedMeta.reasoningEffort, 'high');

  const promptRes = await client.request('session/prompt', {
    sessionId: 'thr-1',
    prompt: [{ type: 'text', text: '测试' }],
  });
  assert.equal(promptRes.stopReason, 'completed');
  assert.equal(rpcCalls.find((c) => c.method === 'turn/start').params.sandboxPolicy.type, 'readOnly');

  const finalUpdate = updates.find((u) => u.sessionUpdate === 'agent_final_message');
  assert.equal(finalUpdate.content.text, '最终结论');
  const thoughtUpdate = updates.find((u) => u.sessionUpdate === 'agent_thought_chunk');
  assert.equal(thoughtUpdate.content.text, '正在检查');
  const fcUpdate = updates.find((u) => u.sessionUpdate === 'tool_call' && u.kind === 'edit');
  assert.deepEqual(fcUpdate.changedPaths, ['src/a.mjs']);
  assert.equal(fcUpdate.rawInput.includes('HUGE_DIFF_IGNORED'), false);
  const cmdDone = updates.find((u) => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'cmd1');
  assert.equal(cmdDone.status, 'failed');
  const usageUpdate = updates.find((u) => u.sessionUpdate === 'usage_update');
  assert.equal(usageUpdate.totalTokens, 3400);
  assert.equal(usageUpdate.cachedInputTokens, 800);
  for (const networkAccess of [true, false]) {
    await client.request('session/prompt', {
      sessionId: 'thr-1', prompt: [{ type: 'text', text: 'probe' }],
      permissions: { requested: { networkAccess } },
    });
    const turn = rpcCalls.findLast(c => c.method === 'turn/start').params;
    assert.equal(turn.sandboxPolicy.networkAccess, networkAccess);
    assert.equal(turn.sandboxPolicy.type, 'readOnly');
    assert.equal(turn.input.some(i => i.text?.includes('SEC_E_NO_CREDENTIALS')),
      networkAccess && process.platform === 'win32');
    assert.equal(turn.input.at(-1).text, 'probe');
  }
});

test('DshAcpClient.request 支持请求超时并清理定时器', async () => {
  const client = new DshAcpClient({ executable: process.execPath });
  client.child = { pid: 999999, exitCode: null, signalCode: null, killed: false, stdin: { write: () => true } };
  // 模拟真实子进程管道保活事件循环，避免 Node 22 因超时定时器已 unref 而提前取消测试
  const keepAlive = setTimeout(() => {}, 2000);
  try {
    await assert.rejects(
      () => client.request('model/list', {}, { timeoutMs: 30 }),
      (err) => err.code === 'ACP_REQUEST_TIMEOUT' && /超时/.test(err.message),
    );
    assert.equal(client.pending.size, 0);
  } finally {
    clearTimeout(keepAlive);
  }
});

test('新线程绑定失败退订，取消仅中断对应 Turn，迟到的完成事件不串轮', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-turn-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const client = new CodexClient({ stateDir, executable: 'codex' });
  client.catalog = [];
  const calls = [];
  client.rpc.request = async (method, params) => {
    if (method === 'thread/start') return { thread: { id: 'new' }, model: 'mock' };
    if (method === 'turn/start') return { turn: { id: params.threadId + '-1' } };
    calls.push([method, params]);
  };
  fs.mkdirSync(path.join(client.threadDir, 'new.json'));
  await assert.rejects(client.request('session/new', { cwd: stateDir }));
  assert.deepEqual(calls.shift(), ['thread/unsubscribe', { threadId: 'new' }]);
  const tasks = ['a','b'].map(sessionId => {
    client.threads.set(sessionId, {sessionId,cwd:stateDir});
    return client.request('session/prompt', {sessionId,prompt:[]});
  });
  assert.deepEqual(await client.notify('session/cancel', {sessionId:'a'}), {
    delivered: true, acknowledged: true,
  });
  assert.deepEqual(calls, [['turn/interrupt', { threadId:'a', turnId:'a-1' }]]);
  const end = (threadId,id,status) => client.rpc.onNotification('turn/completed',{threadId,turn:{id,status}});
  end('a','a-0','completed');
  end('a','a-1','interrupted');
  end('b','b-1','completed');
  assert.deepEqual((await Promise.all(tasks)).map(r => r.stopReason), ['interrupted','completed']);
});
