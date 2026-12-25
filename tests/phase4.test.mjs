import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { inspectImages, policy, sources } from '../src/task-inputs.mjs';
import { DeepSeekOrchestrator } from '../src/orchestrator.mjs';
import { CodexClient } from '../src/codex-client.mjs';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
function setup(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lead4-')));
  const [cwd, extra, other] = ['项目 A', 'extra', 'other'].map(n => {
    const dir = path.join(root, n);
    fs.mkdirSync(dir);
    return dir;
  });
  const stateDir = path.join(root, 'codex');
  const calls = [], clients = [];
  const orch = new DeepSeekOrchestrator({ executor: 'codex', stateDir, clientFactory(hooks) {
    const c = new CodexClient({ stateDir, executable: 'codex', ...hooks });
    clients.push(c);
    c.start = async () => {};
    c.isAlive = () => true;
    c.stop = async () => {};
    c.rpc.initialized = true;
    c.rpc.request = async (method, p) => {
      const threadId = p.threadId;
      if (method === 'model/list') return { data: [{ model: 'vision', inputModalities: ['image'], supportedReasoningEfforts: [] }] };
      if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: threadId || randomUUID() }, model: 'vision' };
      if (method === 'experimentalFeature/list') return { data: [{ name: 'multi_agent_v2', enabled: true }] };
      if (method === 'mcpServerStatus/list') return { data: [{ name: 'cua_repl', tools: { js: {} } }] };
      if (method === 'turn/start') {
        calls.push(p);
        c.rpc.onNotification('thread/settings/updated', { threadId, threadSettings: p });
        if (hooks.subagents) {
          c.rpc.onNotification('item/completed', { threadId, item: { type: 'subAgentActivity', kind: 'started', agentThreadId: 'child' } });
          c.rpc.onNotification('thread/tokenUsage/updated', { threadId: 'child', tokenUsage: { total: { totalTokens: 999 } } });
        }
        if (!p.input.some(i => i.text === 'hold')) c.rpc.onNotification('turn/completed', { threadId, turn: { status: 'completed' } });
        return { turn: { id: 'turn' } };
      }
      if (method === 'turn/interrupt') c.rpc.onNotification('turn/completed', { threadId, turn: { status: 'interrupted' } });
      return {};
    };
    return c;
  } });
  t.after(async () => { await orch.shutdown(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, cwd, extra, other, orch, calls, clients };
}

test('multi-root contention rolls back and resumed turns reset network and roots', async t => {
  const { orch, cwd, extra, other, calls } = setup(t);
  const a = await orch.runTask({ cwd, prompt: 'hold', writableRoots: [extra], networkAccess: true, waitSeconds: 0 });
  assert.equal(orch.locks.listActiveLocks().length, 2);
  await assert.rejects(orch.runTask({ cwd: other, prompt: 'test', writableRoots: [extra] }), /WORKSPACE_BUSY/);
  assert.equal(orch.locks.listActiveLocks().length, 2);
  await orch.cancelTask(a.taskId);
  const b = await orch.runTask({ sessionId: a.sessionId, prompt: 'test', sandbox: 'read-only' });
  assert.deepEqual(calls[0].sandboxPolicy.writableRoots, [cwd, extra]);
  assert.equal(calls[0].sandboxPolicy.networkAccess, true);
  assert.deepEqual(calls[1].sandboxPolicy, { type: 'readOnly', networkAccess: false });
  assert.equal(b.permissions.effective.type, 'readOnly');
  assert.equal(orch.locks.listActiveLocks().length, 0);
});

test('invalid combinations, links, worktree source and interactive approvals rejected', t => {
  const { cwd, extra, other } = setup(t);
  const link = path.join(cwd, 'link');
  fs.writeFileSync(path.join(extra, 'a.png'), Buffer.from(png, 'base64'));
  fs.symlinkSync(extra, link, 'junction');
  for (const r of [link, cwd, '.', path.parse(cwd).root, other]) {
    assert.throws(() => policy(cwd, 'workspace-write', [r], false, 'never', { repoRoot: other }));
  }
  assert.throws(() => policy(cwd, 'read-only', [extra], false, 'never'));
  assert.throws(() => policy(cwd, 'read-only', [], false, 'on-request'));
  assert.throws(() => inspectImages(cwd, ['link/a.png']));
});

test('交接保留开发术语、路径和截断前的正文', t => {
  const { cwd, orch } = setup(t);
  const taskId = 'task-b';
  const promptPreview = '优化了 token 消耗，修复了密码校验，检查 cookie 和 password';
  const editedFiles = ['src/token.mjs', 'tests/password-check.js'];
  orch.store.writeResult(taskId, { taskId, executor: 'codex', sessionId: 'old', status: 'completed', cwd,
    promptPreview, responseText: 'a'.repeat(1801) + 'cookie', error: '凭据校验失败', toolCallSummary: { editedFiles } });
  const [result] = sources(orch.store, [taskId]);
  assert.equal(result.goal, promptPreview);
  assert.equal(result.error, '凭据校验失败');
  assert.deepEqual(result.files, editedFiles);
  assert.equal(result.summary, 'a'.repeat(1800) + '…[截断]');
  assert.equal(result.truncated, true);
});

test('交接逐行过滤敏感值，跨行凭据和私钥从严省略', t => {
  const { cwd, orch } = setup(t);
  const taskId = 'task-c';
  function summary(value) {
    orch.store.writeResult(taskId, { taskId, executor: 'codex', sessionId: 'old', status: 'completed', cwd,
      responseText: '开始\n' + value + '\n完成' });
    return sources(orch.store, [taskId])[0].summary;
  }
  for (const line of ['{"access_token":"hidden"}', 'Cookie: id=hidden; session=hidden', '密码为hidden',
    'Authorization: Basic hidden', 'Bearer hidden', 'API_KEY=hidden', '--password hidden',
    'https://user:hidden@example.com', 'sk-0123456789', 'data:image/png;base64,hidden']) {
    assert.equal(summary(line), '开始\n[敏感内容已省略]\n完成');
  }
  for (const value of ['-----BEGIN PRIVATE KEY-----\nhidden', 'password:\nhidden', 'token: |\n  hidden',
    'Bearer\nhidden', 'secret = """\nhidden', 'password="first\nhidden"', '--token\r\nhidden']) {
    assert.equal(summary(value), '[敏感内容已省略]');
  }
});

test('handoff is terminal, bounded, deduplicated, redacted and nonrecursive', async t => {
  const { cwd, orch, calls } = setup(t);
  const ids = ['completed','failed','cancelled'].map((status,i) => {
    const taskId = 'task-' + i;
    orch.store.writeResult(taskId, { taskId, executor: 'codex', sessionId: 'old', status, cwd,
      responseText: 'x'.repeat(20000), error: 'api_key=hidden', permissions: 'hidden', handoffFrom: ['task-dead'] });
    return taskId;
  });
  const r = await orch.runTask({ cwd, handoffFrom: [...ids, ids[0]], prompt: 'review' });
  assert.deepEqual(r.handoffFrom, ids);
  const content = calls[0].input[0].text;
  assert.match(content, /截断/);
  assert.doesNotMatch(content, /hidden|task-dead/);
  assert.ok(content.length < 8000);
  assert.throws(() => sources(orch.store, ['task-dead']));
  for (const value of ['{','{"taskId":"wrong"}','{"status":"running"}']) {
    fs.writeFileSync(path.join(orch.store.tasksDir, 'task-a.result.json'), value);
    assert.throws(() => sources(orch.store, ['task-a']));
  }
  await assert.rejects(orch.runTask({ prompt: 'x', sessionId: r.sessionId, handoffFrom: ids }));
});

test('local images use canonical paths, fingerprints only, with format and size limits', async t => {
  const { cwd, orch, calls, clients } = setup(t);
  const images = ['图 #1.png', '图 &2.png'];
  for (const name of images) fs.writeFileSync(path.join(cwd, name), Buffer.from(png, 'base64'));
  const r = await orch.runTask({ cwd, prompt: 'look', images });
  assert.deepEqual(calls[0].input.slice(1), images.map(name => ({ type: 'localImage', path: path.join(cwd, name) })));
  assert.equal(r.images.length, 2);
  assert.ok(![r, orch.store.readSnapshot(), fs.readFileSync(r.logPath, 'utf8')].some(x => JSON.stringify(x).includes(png)));
  assert.throws(() => clients[0].requireVision('text'));
  for (const values of [['missing.png'], ['../x.png'], Array(7).fill(images[0])]) assert.throws(() => inspectImages(cwd, values));
  const file = path.join(cwd, images[0]);
  fs.writeFileSync(file, 'text');
  assert.throws(() => inspectImages(cwd, images));
  fs.truncateSync(file, 11 * 1024 ** 2);
  assert.throws(() => inspectImages(cwd, images));
  const large = Buffer.alloc(9 * 1024 ** 2);
  Buffer.from(png, 'base64').copy(large);
  Buffer.from(png, 'base64').subarray(-12).copy(large, large.length - 12);
  const names = ['a.png','b.png','c.png'];
  for (const n of names) fs.writeFileSync(path.join(cwd, n), large);
  assert.throws(() => inspectImages(cwd, names), /24 MiB/);
});

for (const mode of ['desktop','subagents']) test(mode + ' holds locks until dedicated process stops and leaves ordinary turns isolated', async t => {
  const { cwd, other, extra, orch, clients } = setup(t);
  const a = await orch.runTask({ cwd, prompt: 'hold', [mode]: true, waitSeconds: 0 });
  await new Promise(resolve => setImmediate(resolve));
  const c = clients[0];
  assert.equal(c.profile[mode], true);
  if (mode === 'desktop') {
    await assert.rejects(orch.runTask({ cwd: extra, desktop: true, prompt: 'test' }), /DESKTOP_BUSY/);
    assert.equal(orch.locks.listActiveLocks().length, 1);
    c.inventory = async () => [];
    await assert.rejects(c.checkIsolation(a.sessionId), /Computer Use/);
  }
  const normal = await orch.runTask({ cwd: other, prompt: 'test' });
  assert.equal(normal.status, 'completed');
  assert.equal(orch.client.profile[mode], false);
  const gate = Promise.withResolvers();
  c.stop = () => gate.promise;
  const pending = orch.cancelTask(a.taskId, mode === 'desktop' ? 'timeout' : 'user_cancel');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(orch.locks.listActiveLocks().length, 1);
  assert.equal(orch.desktopLocks.listActiveLocks().length, Number(mode === 'desktop'));
  gate.resolve();
  const result = await pending;
  assert.equal(result.status, mode === 'desktop' ? 'timed_out' : 'cancelled');
  if (mode === 'subagents') {
    assert.equal(result.subagents.events[0].threadId, 'child');
    assert.equal(result.usage, null);
  }
  assert.equal(orch.locks.listActiveLocks().length + orch.desktopLocks.listActiveLocks().length, 0);
});

test('native agent crash releases only its own lease', async t => {
  const { orch, clients, cwd, other } = setup(t);
  const parent = await orch.runTask({ cwd, prompt: 'hold', subagents: true, waitSeconds: 0 });
  const normal = await orch.runTask({ cwd: other, prompt: 'hold', waitSeconds: 0 });
  clients[0].rpc.onExit({ expected: false });
  assert.equal((await orch.waitTask({ taskId: parent.taskId })).status, 'crashed');
  assert.deepEqual(orch.locks.listActiveLocks().map(l => l.taskId), [normal.taskId]);
  await orch.cancelTask(normal.taskId);
});

test('desktop interrupt waits for in-flight MCP completion', async t => {
  const { orch, clients, cwd } = setup(t);
  const a = await orch.runTask({ cwd, desktop: true, prompt: 'hold', waitSeconds: 0 });
  await new Promise(resolve => setImmediate(resolve));
  const event = { threadId: a.sessionId, item: { type: 'mcpToolCall', id: 'm', server: 'cua_repl', tool: 'js' } };
  const rpc = clients[0].rpc;
  rpc.onNotification('item/started', event);
  const pending = orch.cancelTask(a.taskId);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(orch.desktopLocks.listActiveLocks().length, 1);
  rpc.onNotification('item/completed', event);
  assert.equal((await pending).status, 'cancelled');
  assert.equal(orch.desktopLocks.listActiveLocks().length, 0);
});

test('profiles disable CUA explicitly and refuse unsupported native modes', async t => {
  const { root } = setup(t);
  for (const subagents of [false, true]) {
    const c = new CodexClient({ stateDir: root, executable: 'codex', subagents });
    assert.ok(c.rpc.args.some(a => a.includes('mcp_servers.cua_repl=') && a.includes('enabled=false')));
    assert.equal(c.rpc.args.includes('multi_agent_v2'), subagents);
    assert.ok(!c.rpc.args.some(a => /^(apps|multi_agent)$/.test(a) && !subagents || /sandbox_workspace_write|mcp_servers.godot/.test(a)));
    c.features = async () => ({ multi_agent_v2: false });
    if (subagents) await assert.rejects(c.checkIsolation('id'), /multi_agent_v2/);
  }
});

test('failed permission upgrade cannot change a read-only session', async t => {
  const { cwd, extra, orch } = setup(t);
  const read = await orch.runTask({ cwd, prompt: 'test', sandbox: 'read-only' });
  const busy = await orch.runTask({ cwd: extra, prompt: 'hold', waitSeconds: 0 });
  await assert.rejects(orch.runTask({ sessionId: read.sessionId, prompt: 'x', sandbox: 'workspace-write', writableRoots: [extra] }), /WORKSPACE_BUSY/);
  assert.equal((await orch.runTask({ sessionId: read.sessionId, prompt: 'again' })).sandbox, 'read-only');
  await orch.cancelTask(busy.taskId);
});

test('native turns inherit configuration while read-only stays explicit', async t => {
  const { orch, cwd, calls } = setup(t);
  await orch.runTask({ cwd, prompt: 'native' });
  await orch.runTask({ cwd, prompt: 'review', sandbox: 'read-only' });
  assert.equal('sandboxPolicy' in calls[0], false);
  assert.equal('approvalPolicy' in calls[0], false);
  assert.equal(calls[1].sandboxPolicy.type, 'readOnly');
});

test('OpenCode Go verifies native effort, provider and session identity', async t => {
  const { root, cwd } = setup(t);
  let activeModel = 'example-provider/example-model';
  let activeEffort = 'default';
  let ignoreModelSwitch = false;
  const calls = [];
  const client = { start: async () => {}, stop: async () => {}, isAlive: () => true,
    async request(method, params) {
      if (method === 'session/set_config_option') {
        calls.push([params.configId, params.value]);
        if (params.configId === 'model' && !ignoreModelSwitch) activeModel = params.value;
        if (params.configId === 'effort') activeEffort = params.value;
      }
      return { sessionId: randomUUID(), configOptions: [
        { id: 'model', currentValue: activeModel },
        { id: 'effort', currentValue: activeEffort, options: ['low', 'high', 'max', 'default'] },
      ] };
    } };
  const orch = new DeepSeekOrchestrator({ executor: 'opencode', openCode: true, stateDir: path.join(root, 'go'), clientFactory: () => client });
  try {
    const nativeSession = await orch.openSession({ cwd });
    assert.equal(nativeSession.model, 'example-provider/example-model');
    assert.equal(nativeSession.reasoningEffort, 'default');
    assert.deepEqual(calls, []);
    assert.equal((await orch.openSession({ cwd, reasoningEffort: 'high' })).reasoningEffort, 'high');
    assert.equal((await orch.openSession({ cwd, reasoningEffort: 'low' })).reasoningEffort, 'low');
    assert.equal((await orch.openSession({ cwd, reasoningEffort: 'default' })).reasoningEffort, 'default');
    assert.deepEqual(calls, [['effort', 'high'], ['effort', 'low'], ['effort', 'default']]);
    const switched = await orch.openSession({ cwd, model: 'opencode-go/custom-model' });
    assert.equal(switched.model, 'opencode-go/custom-model');
    assert.deepEqual(calls.slice(3), [['model', 'opencode-go/custom-model']]);
    ignoreModelSwitch = true;
    await assert.rejects(orch.openSession({ cwd, model: 'deepseek/other' }), /Unexpected provider/);
  } finally { await orch.shutdown(); }
});

test('OpenCode access=read uses shared read lock, advisory prompt and forbids worktree', async t => {
  const { root, cwd } = setup(t);
  const prompts = [];
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const client = {
    start: async () => {}, stop: async () => {}, isAlive: () => true,
    async request(method, params) {
      if (method === 'session/new') {
        return { sessionId: randomUUID(), configOptions: [
          { id: 'model', currentValue: 'example-provider/example-model' },
          { id: 'effort', currentValue: 'low', options: ['low', 'high'] },
        ] };
      }
      if (method === 'session/set_config_option') {
        return { configOptions: [
          { id: 'model', currentValue: 'example-provider/example-model' },
          { id: 'effort', currentValue: params.value, options: ['low', 'high'] },
        ] };
      }
      if (method === 'session/prompt') {
        prompts.push(params.prompt[0]?.text || '');
        await gate;
        return { stopReason: 'end_turn' };
      }
      return {};
    },
  };
  const orch = new DeepSeekOrchestrator({ executor: 'opencode', openCode: true, stateDir: path.join(root, 'oc-read'), clientFactory: () => client });
  try {
    await assert.rejects(
      orch.runTask({ cwd, prompt: 'scan', access: 'read', isolation: 'worktree' }),
      /只读任务支持共享读锁并发/,
    );
    const t1 = await orch.runTask({ cwd, prompt: 'first scan', access: 'read', waitSeconds: 0 });
    const t2 = await orch.runTask({ cwd, prompt: 'second scan', access: 'read', waitSeconds: 0 });
    assert.equal(t1.lockMode, 'read');
    assert.equal(t2.lockMode, 'read');
    assert.equal(orch.locks.listActiveLocks().length, 2);
    releaseGate();
    assert.equal((await orch.waitTask({ taskId: t1.taskId })).status, 'completed');
    assert.equal((await orch.waitTask({ taskId: t2.taskId })).status, 'completed');
    assert.equal(prompts.length, 2);
    for (const text of prompts) {
      assert.match(text, /Read-only reconnaissance/);
    }
  } finally {
    releaseGate();
    await orch.shutdown();
  }
});

test('closeSession and shutdown always stop dedicated clients', async t => {
  const { root, cwd } = setup(t);
  const stopped = [];
  const closed = [];
  const shared = { start: async () => {}, stop: async () => { stopped.push('shared'); }, isAlive: () => true, request: async () => ({}) };
  const mkDedicated = (name) => {
    let alive = true;
    return {
      isAlive: () => alive,
      stop: async () => { alive = false; stopped.push(name); },
      request: async (method, params) => { if (method === 'session/close') closed.push(`${name}:${params.sessionId}`); return {}; },
    };
  };
  const orch = new DeepSeekOrchestrator({ executor: 'codex', stateDir: path.join(root, 'ded'), clientFactory: () => shared });
  const d1 = mkDedicated('d1');
  const d2 = mkDedicated('d2');
  orch.sessions.set('s1', { sessionId: 's1', cwd, activeInProcess: true, activeTaskId: null, dedicated: d1, lastUsedAt: new Date().toISOString() });
  orch.sessions.set('s2', { sessionId: 's2', cwd, activeInProcess: true, activeTaskId: null, dedicated: d2, lastUsedAt: new Date().toISOString() });

  await orch.closeSession('s1');
  assert.deepEqual(closed, ['d1:s1']);
  assert.deepEqual(stopped, ['d1']);
  assert.equal(orch.sessions.has('s1'), false);

  await orch.shutdown();
  assert.deepEqual(closed, ['d1:s1', 'd2:s2']);
  assert.deepEqual(stopped, ['d1', 'd2']);
});
