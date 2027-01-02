/**
 * 并发派发健壮性加固单元测试：
 * 1. 新建会话初始化期间的 pendingSessions 竞态与异常回滚释放（含 closeSession 互斥）。
 * 2. 闲置会话自动回收（maxIdleSessions、TTL、0 值语义、4 态失败处理、单飞防过量、非活跃裁剪与 shutdown 协同）。
 * 3. orch_tasks_wait 自动反查 executor（cursor 完整前缀、task_id 反查、错误 cursor 不误绑、显式报错与 P2-1 兼容）。
 * 4. WorkspaceLockManager 只读 listActiveLocks 与多目录释锁容错。
 * 5. CodexClient.#catalog() 并发分页去重与失败重试。
 * 6. getStatusSnapshot() 取消等待超时告警（CANCEL_WAIT_TIMED_OUT）。
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CodexClient } from '../src/codex-client.mjs';
import { resolveMaxIdleSessions, resolveSessionIdleTtlMs } from '../src/config.mjs';
import { DeepSeekOrchestrator } from '../src/orchestrator.mjs';
import { StateStore } from '../src/state-store.mjs';
import { WorkspaceLockManager } from '../src/workspace-lock.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return dir;
}

function cleanupTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function cleanEnv(extra = {}) {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(AGENT_LEAD_|GEMINI_|DSH_)/.test(k)),
  );
  return { ...base, ...extra };
}

class MockAcpClient {
  constructor(hooks, opts = {}) {
    this.hooks = hooks;
    this.opts = opts;
    this.alive = true;
    this.initialized = false;
    this.seq = 1;
    this.closedSessions = [];
    this.configCalls = [];
    this.onSetConfig = opts.onSetConfig || null;
    this.onClose = opts.onClose || null;
    this.onPrompt = opts.onPrompt || null;
  }

  isAlive() {
    return this.alive;
  }

  async start() {
    this.initialized = true;
    return { protocolVersion: 1 };
  }

  async stop() {
    this.alive = false;
    this.initialized = false;
  }

  notify(method, params) {
    if (this.opts.onNotify) this.opts.onNotify(method, params);
  }

  async request(method, params = {}) {
    if (method === 'session/new') {
      const sessionId = `ses-${this.seq++}`;
      return {
        sessionId,
        configOptions: [
          { id: 'model', currentValue: 'mock-model', options: ['mock-model', 'alt-model'] },
          { id: 'reasoning_effort', currentValue: 'low', options: ['', 'low', 'medium'] },
        ],
      };
    }
    if (method === 'session/list') {
      return { sessions: [] };
    }
    if (method === 'session/set_config_option') {
      this.configCalls.push(params);
      if (this.onSetConfig) await this.onSetConfig(params);
      return {
        configOptions: [
          { id: 'model', currentValue: params.configId === 'model' ? params.value : 'mock-model', options: ['mock-model', 'alt-model'] },
          { id: 'reasoning_effort', currentValue: params.configId === 'reasoning_effort' ? params.value : 'low', options: ['', 'low', 'medium'] },
        ],
      };
    }
    if (method === 'session/close') {
      if (this.onClose) await this.onClose(params);
      this.closedSessions.push(params.sessionId);
      return {};
    }
    if (method === 'session/prompt') {
      if (this.onPrompt) return this.onPrompt(params);
      this.hooks.onSessionUpdate?.({
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_final_message', content: { type: 'text', text: 'ok' } },
      });
      return { stopReason: 'end_turn' };
    }
    return {};
  }
}

test('config 解析 maxIdleSessions 与 sessionIdleTtlMs 支持合法 0 并拒绝非法值', () => {
  assert.equal(resolveMaxIdleSessions({}), 8);
  assert.equal(resolveMaxIdleSessions({ AGENT_LEAD_MAX_IDLE_SESSIONS: '0' }), 0);
  assert.equal(resolveMaxIdleSessions({ AGENT_LEAD_MAX_IDLE_SESSIONS: '12' }), 12);
  assert.throws(() => resolveMaxIdleSessions({ AGENT_LEAD_MAX_IDLE_SESSIONS: '-1' }), /非负整数/);
  assert.throws(() => resolveMaxIdleSessions({ AGENT_LEAD_MAX_IDLE_SESSIONS: 'abc' }), /非负整数/);

  assert.equal(resolveSessionIdleTtlMs({}), 1_800_000);
  assert.equal(resolveSessionIdleTtlMs({ AGENT_LEAD_SESSION_IDLE_TTL_MS: '0' }), 0);
  assert.equal(resolveSessionIdleTtlMs({ AGENT_LEAD_SESSION_IDLE_TTL_MS: '5000' }), 5000);
  assert.throws(() => resolveSessionIdleTtlMs({ AGENT_LEAD_SESSION_IDLE_TTL_MS: '1.5' }), /非负整数/);
});

test('1. 新建会话初始化期间 pendingSessions 阻止并发 reuseLatest 与 closeSession，且异常回滚无残留', async (t) => {
  const root = makeTempDir(t, 'alm-conc-init-');
  const workDir = path.join(root, 'repo');
  fs.mkdirSync(workDir);

  let enteredConfig;
  const configEntered = new Promise((r) => { enteredConfig = r; });
  let releaseConfig;
  const configGate = new Promise((r) => { releaseConfig = r; });
  let shouldFailConfig = false;

  let client;
  const orch = new DeepSeekOrchestrator({
    stateDir: path.join(root, 'state'),
    executor: 'opencode',
    openCode: true,
    idleSweepIntervalMs: 0,
    clientFactory: (hooks) => {
      client = new MockAcpClient(hooks, {
        onSetConfig: async () => {
          enteredConfig();
          await configGate;
          if (shouldFailConfig) throw new Error('config boom');
        },
      });
      return client;
    },
  });
  t.after(async () => {
    await orch.shutdown();
    cleanupTempDir(root);
  });

  // 发起新建会话任务（指定 reasoningEffort 触发异步 session/set_config_option）
  const firstPromise = orch.runTask({
    cwd: workDir,
    prompt: 'first',
    reasoningEffort: 'medium',
    waitSeconds: 5,
  });

  await configEntered;
  assert.ok(orch.sessions.has('ses-1'));
  assert.ok(orch.pendingSessions.has('ses-1'));

  // 并发 reuseLatest 必须命中 SESSION_BUSY
  await assert.rejects(
    () => orch.runTask({ cwd: workDir, reuseLatest: true, prompt: 'racer', waitSeconds: 0 }),
    (err) => err.code === 'SESSION_BUSY',
  );

  // 并发 closeSession 必须命中 SESSION_BUSY，不会误删正在初始化的会话
  await assert.rejects(
    () => orch.closeSession('ses-1'),
    (err) => err.code === 'SESSION_BUSY',
  );

  releaseConfig();
  const firstRes = await firstPromise;
  assert.equal(firstRes.status, 'completed');
  assert.equal(firstRes.sessionId, 'ses-1');
  assert.equal(orch.pendingSessions.size, 0);

  // 验证初始化失败回滚时 pendingSessions 同样释放，不留下永久 SESSION_BUSY
  shouldFailConfig = true;
  await assert.rejects(
    () => orch.runTask({ cwd: workDir, prompt: 'fail-init', reasoningEffort: 'medium', waitSeconds: 0 }),
    /config boom/,
  );
  assert.equal(orch.pendingSessions.size, 0);
  assert.equal(orch.sessions.has('ses-2'), false);
});

test('2. 闲置会话自动回收：数量上限、TTL、0 值语义、4 态失败处理、单飞与非活跃裁剪', async (t) => {
  const root = makeTempDir(t, 'alm-conc-evict-');
  const d1 = path.join(root, 'd1');
  const d2 = path.join(root, 'd2');
  const d3 = path.join(root, 'd3');
  const d4 = path.join(root, 'd4');
  for (const d of [d1, d2, d3, d4]) fs.mkdirSync(d);

  // A. maxIdleSessions=2 & ttl=0：保留最近 2 个闲置会话，不触碰 running/pending/dedicated
  let client;
  let closeDelayMs = 0;
  const closeBehavior = new Map();
  const orch = new DeepSeekOrchestrator({
    stateDir: path.join(root, 'state-a'),
    executor: 'opencode',
    openCode: true,
    maxIdleSessions: 2,
    sessionIdleTtlMs: 0,
    idleSweepIntervalMs: 0,
    clientFactory: (hooks) => {
      client = new MockAcpClient(hooks, {
        onClose: async ({ sessionId }) => {
          if (closeDelayMs > 0) await new Promise((r) => setTimeout(r, closeDelayMs));
          const mode = closeBehavior.get(sessionId);
          if (mode === 'error') throw new Error('close refused');
          if (mode === 'timeout') {
            throw Object.assign(new Error('timeout'), { code: 'ACP_REQUEST_TIMEOUT' });
          }
        },
      });
      return client;
    },
  });
  let orchB = null;
  t.after(async () => {
    if (orchB) await orchB.shutdown();
    await orch.shutdown();
    cleanupTempDir(root);
  });

  const s1 = await orch.openSession({ cwd: d1 });
  orch.sessions.get(s1.sessionId).lastUsedAt = '2026-01-01T00:00:01.000Z';
  const s2 = await orch.openSession({ cwd: d2 });
  orch.sessions.get(s2.sessionId).lastUsedAt = '2026-01-01T00:00:02.000Z';
  const s3 = await orch.openSession({ cwd: d3 });
  orch.sessions.get(s3.sessionId).lastUsedAt = '2026-01-01T00:00:03.000Z';

  // 等待异步回收完成
  if (orch.evictPromise) await orch.evictPromise;
  assert.equal(orch.sessions.has(s1.sessionId), false);
  assert.equal(orch.sessions.has(s2.sessionId), true);
  assert.equal(orch.sessions.has(s3.sessionId), true);
  assert.deepEqual(client.closedSessions, [s1.sessionId]);

  // 并发触发不会过量回收
  closeDelayMs = 20;
  const s4 = await orch.openSession({ cwd: d4 });
  orch.sessions.get(s4.sessionId).lastUsedAt = '2026-01-01T00:00:04.000Z';
  await Promise.all([orch.evictPromise, new Promise((r) => setTimeout(r, 5))]);
  assert.equal(orch.sessions.size, 2);
  assert.equal(orch.sessions.has(s2.sessionId), false);
  assert.equal(orch.sessions.has(s3.sessionId), true);
  assert.equal(orch.sessions.has(s4.sessionId), true);

  // 明确失败 -> 保留记录并进入冷却；超时 -> activeInProcess=false
  closeDelayMs = 0;
  closeBehavior.set(s3.sessionId, 'error');
  closeBehavior.set(s4.sessionId, 'timeout');
  orch.maxIdleSessions = 0;
  // 追加新会话触发回收
  const s5 = await orch.openSession({ cwd: d1 });
  orch.sessions.get(s5.sessionId).lastUsedAt = '2026-01-01T00:00:05.000Z';
  if (orch.evictPromise) await orch.evictPromise;
  assert.equal(orch.sessions.has(s3.sessionId), true);
  assert.ok(orch.sessions.get(s3.sessionId).evictCooldownUntil > Date.now());
  assert.equal(orch.sessions.has(s4.sessionId), true);
  assert.equal(orch.sessions.get(s4.sessionId).activeInProcess, false);
  assert.equal(orch.sessions.has(s5.sessionId), false);

  // 客户端退出时直接清理失效记录（不再发 RPC）
  const s6 = await orch.openSession({ cwd: d2 });
  orch.sessions.get(s6.sessionId).lastUsedAt = '2026-01-01T00:00:06.000Z';
  client.alive = false;
  // 人工注入过期的 10 个非活跃记录验证裁剪
  for (let i = 0; i < 10; i++) {
    orch.sessions.set(`inactive-${i}`, {
      sessionId: `inactive-${i}`,
      cwd: d1,
      activeInProcess: false,
      activeTaskId: null,
      lastUsedAt: `2025-01-01T00:00:${String(i).padStart(2, '0')}.000Z`,
    });
  }
  await orch.runTask({ cwd: d3, prompt: 'trigger-sweep', waitSeconds: 5 }).catch(() => {});
  if (orch.evictPromise) await orch.evictPromise;
  const remainingInactive = [...orch.sessions.values()].filter((s) => s.sessionId.startsWith('inactive-'));
  assert.ok(remainingInactive.length <= 8);

  // B. sessionIdleTtlMs=50ms：超时即回收
  orchB = new DeepSeekOrchestrator({
    stateDir: path.join(root, 'state-b'),
    executor: 'opencode',
    openCode: true,
    maxIdleSessions: 8,
    sessionIdleTtlMs: 50,
    idleSweepIntervalMs: 0,
    clientFactory: (hooks) => new MockAcpClient(hooks),
  });

  const old = await orchB.openSession({ cwd: d1 });
  orchB.sessions.get(old.sessionId).lastUsedAt = new Date(Date.now() - 500).toISOString();
  await orchB.openSession({ cwd: d2 });
  if (orchB.evictPromise) await orchB.evictPromise;
  assert.equal(orchB.sessions.has(old.sessionId), false);
});

test('3. orch_tasks_wait 自动反查 executor（含完整 cursor 前缀与 P2-1 错误隔离）', async (t) => {
  const stateDir = makeTempDir(t, 'alm-conc-wait-');
  const codexStore = new StateStore(path.join(stateDir, 'codex'));
  const ocStore = new StateStore(stateDir);

  codexStore.writeResult('task-c0000001-a', {
    taskId: 'task-c0000001-a',
    executor: 'codex',
    sessionId: 'ses-c1',
    status: 'completed',
    responseText: 'codex done',
    cwd: stateDir,
  });
  ocStore.writeResult('task-0c000002-b', {
    taskId: 'task-0c000002-b',
    executor: 'opencode',
    sessionId: 'ses-o1',
    status: 'completed',
    responseText: 'opencode done',
    cwd: stateDir,
  });
  ocStore.writeSnapshot({
    acpAlive: false,
    sessions: [],
    tasks: [{
      taskId: 'task-0c000003-r',
      executor: 'opencode',
      status: 'running',
      startedAt: new Date().toISOString(),
      cwd: stateDir,
    }],
  });

  const child = spawn(process.execPath, [path.join(repoRoot, 'src', 'mcp-server.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: cleanEnv({ AGENT_LEAD_STATE_DIR: stateDir, AGENT_LEAD_ACP: 'opencode' }),
  });
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  });
  let seq = 1;
  const callTool = (name, args) => new Promise((resolve) => {
    const id = seq++;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  });
  t.after(async () => {
    child.stdin.end();
    if (child.exitCode === null) await new Promise((resolve) => child.once('exit', resolve));
    cleanupTempDir(stateDir);
  });

  // 省略 executor 混排等待：自动定位 codex 与 opencode
  const res = await callTool('orch_tasks_wait', {
    mode: 'all',
    wait_seconds: 0,
    tasks: [
      { task_id: 'task-c0000001-a' },
      { task_id: 'task-0c000002-b' },
      // 传入其他任务的 cursor 前缀，不应误绑为 opencode
      { task_id: 'task-c0000001-a', cursor: 'opencode/task-other/running/0/' },
    ],
  });
  assert.equal(res.result.isError, false);
  const body = JSON.parse(res.result.content[0].text);
  assert.equal(body.completedCount, 3);
  assert.equal(body.tasks[0].executor, 'codex');
  assert.equal(body.tasks[1].executor, 'opencode');
  assert.equal(body.tasks[2].executor, 'codex');

  // 显式传错 executor 仍严格只查指定侧
  const explicitWrong = await callTool('orch_tasks_wait', {
    mode: 'all',
    wait_seconds: 0,
    tasks: [{ task_id: 'task-0c000002-b', executor: 'codex' }],
  });
  const wrongBody = JSON.parse(explicitWrong.result.content[0].text);
  assert.equal(wrongBody.errorCount, 1);
  assert.equal(wrongBody.tasks[0].status, 'error');

  // P2-1：混合非法 ID 与运行中任务（省略 executor）不炸整次请求，不提前返回
  const mixed = await callTool('orch_tasks_wait', {
    mode: 'any',
    wait_seconds: 0.3,
    tasks: [{ task_id: 'task-does-not-exist' }, { task_id: 'task-0c000003-r' }],
  });
  const mixedBody = JSON.parse(mixed.result.content[0].text);
  assert.equal(mixedBody.timedOut, true);
  assert.equal(mixedBody.completedCount, 0);
  assert.equal(mixedBody.runningCount, 1);
  assert.equal(mixedBody.errorCount, 1);
});

test('4. WorkspaceLockManager 只读 listActiveLocks 与多目录 release 容错及回滚保错', (t) => {
  const root = makeTempDir(t, 'alm-conc-lock-');
  t.after(() => cleanupTempDir(root));
  const lockDir = path.join(root, 'locks');
  const dirA = path.join(root, 'a');
  const dirB = path.join(root, 'b');
  const dirC = path.join(root, 'c');
  for (const d of [dirA, dirB, dirC]) fs.mkdirSync(d);

  const mgr = new WorkspaceLockManager(lockDir);
  // 写入一个死进程僵尸锁：listActiveLocks 应过滤但不删除文件
  const deadFile = path.join(lockDir, 'dead.lock.json');
  const canonicalC = fs.realpathSync.native(dirC);
  fs.writeFileSync(deadFile, JSON.stringify({
    pid: 999999,
    taskId: 'dead-t',
    sessionId: 's0',
    cwd: canonicalC,
    compareKey: process.platform === 'win32' ? canonicalC.toLowerCase() : canonicalC,
  }));
  assert.equal(mgr.listActiveLocks().length, 0);
  assert.equal(fs.existsSync(deadFile), true);

  // acquire 持有多目录锁（主锁 dirA + 额外锁 dirB）
  mgr.acquire({ taskId: 'multi-1', sessionId: 's1', cwd: dirA, roots: [dirB] });
  const heldEntries = [...mgr.held.values()];
  assert.equal(heldEntries.length, 2);
  const extraLockFile = heldEntries.find((e) => e.cwd === fs.realpathSync.native(dirB)).lockFile;

  // 模拟额外目录锁删除时报 EPERM，验证主锁被清、额外锁保留且 #hasHeldTask 仍拦截重复获取
  const origRmSync = fs.rmSync;
  let blockExtra = true;
  fs.rmSync = (target, opts) => {
    if (blockExtra && target === extraLockFile) {
      throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
    }
    return origRmSync(target, opts);
  };
  try {
    assert.throws(() => mgr.release('multi-1'), (err) => err.code === 'EPERM');
    // 主锁已删除，但额外锁仍存在 -> mgr.held.has('multi-1') 为 false，但判重仍必须拦截
    assert.equal(mgr.held.has('multi-1'), false);
    assert.equal(mgr.held.size, 1);
    assert.throws(
      () => mgr.acquire({ taskId: 'multi-1', sessionId: 's1', cwd: dirC }),
      /duplicate task/,
    );
  } finally {
    fs.rmSync = origRmSync;
    blockExtra = false;
  }

  // 解除模拟故障后可彻底释放
  assert.equal(mgr.release('multi-1'), true);
  assert.equal(mgr.held.size, 0);

  // acquire 回滚失败不覆盖原始 WORKSPACE_BUSY 错误和 conflict
  mgr.acquire({ taskId: 'holder', sessionId: 's1', cwd: dirA });
  const origRmSync2 = fs.rmSync;
  fs.rmSync = (target, opts) => {
    if (String(target).endsWith('.lock.json')) {
      throw Object.assign(new Error('busy during rollback'), { code: 'EBUSY' });
    }
    return origRmSync2(target, opts);
  };
  try {
    assert.throws(
      () => mgr.acquire({ taskId: 'contender', sessionId: 's2', cwd: dirB, roots: [dirA] }),
      (err) => err.code === 'WORKSPACE_BUSY' && err.conflict?.taskId === 'holder' && /锁回滚失败/.test(err.message),
    );
  } finally {
    fs.rmSync = origRmSync2;
  }
  mgr.release('contender');
  // 损坏锁仍抛 INVALID_LOCK
  const corrupt = path.join(lockDir, 'corrupt.lock.json');
  fs.writeFileSync(corrupt, '{bad json');
  assert.throws(() => mgr.listActiveLocks(), (err) => err.code === 'INVALID_LOCK');
  fs.rmSync(corrupt, { force: true });
  mgr.releaseAll();
});

test('5. CodexClient.#catalog 并发分页去重，首次失败后可重试成功', async (t) => {
  const stateDir = makeTempDir(t, 'alm-conc-cat-');
  t.after(() => cleanupTempDir(stateDir));
  const client = new CodexClient({ stateDir, executable: 'codex' });
  let modelListCalls = 0;
  let failOnce = true;

  client.rpc.request = async (method, params) => {
    if (method === 'model/list') {
      modelListCalls++;
      await new Promise((r) => setTimeout(r, 25));
      if (failOnce) {
        failOnce = false;
        throw new Error('temporary network error');
      }
      if (!params.cursor) {
        return {
          data: [{ id: 'm1', model: 'm1', hidden: false, inputModalities: ['text'], isDefault: true, defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }],
          nextCursor: 'p2',
        };
      }
      return {
        data: [{ id: 'm2', model: 'm2', hidden: false, inputModalities: ['text'], isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] }],
        nextCursor: null,
      };
    }
    throw new Error(`unexpected ${method}`);
  };

  // 并发两次请求在首次失败时应同时失败且仅发起 1 次 RPC
  const firstBatch = await Promise.allSettled([client.models(), client.models()]);
  assert.equal(firstBatch[0].status, 'rejected');
  assert.equal(firstBatch[1].status, 'rejected');
  assert.equal(modelListCalls, 1);

  // 重试时并发三次请求应共用 1 轮两页分页 RPC
  const secondBatch = await Promise.all([client.models(), client.models(), client.models()]);
  assert.equal(modelListCalls, 3); // 1(失败) + 2(分页 p1 + p2)
  assert.deepEqual(secondBatch[0].map((m) => m.model), ['m1', 'm2']);
  assert.deepEqual(secondBatch[1], secondBatch[0]);
  assert.deepEqual(secondBatch[2], secondBatch[0]);
});

test('6. getStatusSnapshot 仅对取消等待超时的运行中任务发出 CANCEL_WAIT_TIMED_OUT 告警', async (t) => {
  const root = makeTempDir(t, 'alm-conc-warn-');
  // Node 22 下取消等待计时器已 unref，测试期间需单独保活事件循环。
  const keepAlive = setTimeout(() => {}, 5000);
  t.after(() => clearTimeout(keepAlive));
  const workDir = path.join(root, 'repo');
  fs.mkdirSync(workDir);

  let releasePrompt;
  const promptGate = new Promise((r) => { releasePrompt = r; });

  const orch = new DeepSeekOrchestrator({
    stateDir: path.join(root, 'state'),
    executor: 'opencode',
    openCode: true,
    cancelWaitMs: 30,
    idleSweepIntervalMs: 0,
    clientFactory: (hooks) => new MockAcpClient(hooks, {
      onPrompt: async () => {
        await promptGate;
        return { stopReason: 'cancelled' };
      },
    }),
  });
  t.after(async () => {
    releasePrompt();
    await orch.shutdown();
    cleanupTempDir(root);
  });

  const started = await orch.runTask({ cwd: workDir, prompt: 'hang', waitSeconds: 0 });
  assert.equal(orch.getStatusSnapshot().warnings, undefined);

  await orch.cancelTask(started.taskId, 'test_timeout');
  const snap = orch.getStatusSnapshot({ cwd: workDir });
  assert.equal(Array.isArray(snap.warnings), true);
  assert.equal(snap.warnings.length, 1);
  assert.equal(snap.warnings[0].code, 'CANCEL_WAIT_TIMED_OUT');
  assert.equal(snap.warnings[0].taskId, started.taskId);
  assert.equal(snap.warnings[0].sessionId, started.sessionId);

  releasePrompt();
  await orch.waitTask({ taskId: started.taskId, waitSeconds: 5 });
  assert.equal(orch.getStatusSnapshot().warnings, undefined);
});
