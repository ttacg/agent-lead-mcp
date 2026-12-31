import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CodexClient } from '../src/codex-client.mjs';
import { DeepSeekOrchestrator } from '../src/orchestrator.mjs';
import { StateStore } from '../src/state-store.mjs';
import { WorktreeManager } from '../src/worktree-manager.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function cleanEnv(overrides = {}) {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(AGENT_LEAD_|GEMINI_|DSH_|HTTP_PROXY|HTTPS_PROXY|NO_PROXY)/i.test(k)),
  );
  return { ...base, ...overrides };
}

const testCleanups = new WeakMap();

function getCleanupState(t) {
  let state = testCleanups.get(t);
  if (!state) {
    state = { shutdowns: [], dirs: [] };
    testCleanups.set(t, state);
    t.after(async () => {
      for (const fn of state.shutdowns.reverse()) {
        await fn();
      }
      for (const dir of state.dirs.reverse()) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
  return state;
}

function trackShutdown(t, fn) {
  getCleanupState(t).shutdowns.push(fn);
}

function makeTempDir(t, prefix) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  getCleanupState(t).dirs.push(dir);
  return dir;
}

function initGitRepo(dir) {
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { windowsHide: true, encoding: 'utf8' });
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test User');
  git('config', 'user.email', 'test@example.com');
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n', 'utf8');
  git('add', 'README.md');
  git('commit', '-m', 'init');
  return git;
}

function createCodexHarness(t, opts = {}) {
  const root = makeTempDir(t, 'alm-pr-cx-');
  const cwd = path.join(root, 'repo');
  const extra = path.join(root, 'extra');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(extra, { recursive: true });
  const stateDir = path.join(root, 'codex');
  const lockDir = path.join(root, 'locks');
  const calls = [];
  const clients = [];

  const createOrch = (orchOpts = {}) => {
    const orch = new DeepSeekOrchestrator({
      executor: 'codex',
      stateDir,
      lockDir,
      clientFactory(hooks) {
        const c = new CodexClient({
          stateDir,
          executable: 'codex',
          desktopDrainTimeoutMs: opts.desktopDrainTimeoutMs ?? 5000,
          ...(opts.ephemeral !== undefined ? { ephemeral: opts.ephemeral } : {}),
          ...hooks,
        });
        clients.push(c);
        c.start = async () => {};
        c.isAlive = () => true;
        c.stop = async () => {};
        c.rpc.initialized = true;
        c.rpc.request = async (method, p) => {
          if (opts.onRpc) {
            const handled = await opts.onRpc(method, p, c, hooks);
            if (handled !== undefined) return handled;
          }
          const threadId = p.threadId;
          if (method === 'model/list') {
            return { data: [{ model: 'test-model', inputModalities: ['text'], supportedReasoningEfforts: [] }] };
          }
          if (method === 'thread/start' || method === 'thread/resume') {
            return { thread: { id: threadId || randomUUID() }, model: 'test-model' };
          }
          if (method === 'mcpServerStatus/list') {
            return { data: [{ name: 'cua_repl', tools: { js: {} } }] };
          }
          if (method === 'turn/start') {
            calls.push(p);
            if (p.input.some((i) => i.text === 'hold')) {
              return { turn: { id: `turn-${calls.length}` } };
            }
            c.rpc.onNotification('turn/completed', { threadId, turn: { id: `turn-${calls.length}`, status: 'completed' } });
            return { turn: { id: `turn-${calls.length}` } };
          }
          if (method === 'turn/interrupt') {
            if (!opts.ignoreInterrupt) {
              c.rpc.onNotification('turn/completed', { threadId, turn: { id: p.turnId, status: 'interrupted' } });
            }
            return {};
          }
          return {};
        };
        return c;
      },
      ...orchOpts,
    });
    trackShutdown(t, () => orch.shutdown());
    return orch;
  };

  return { root, cwd, extra, stateDir, lockDir, calls, clients, createOrch };
}

test('F01: 跨重启续接只读会话时，权限升级遇锁冲突失败不污染原会话沙箱', async (t) => {
  const { cwd, extra, stateDir, createOrch, calls } = createCodexHarness(t, { ephemeral: false });

  const orch1 = createOrch();
  const initial = await orch1.runTask({ cwd, prompt: 'initial review', sandbox: 'read-only' });
  assert.equal(initial.sandbox, 'read-only');
  await orch1.shutdown();

  // 模拟进程重启后另一任务占用目标工作区
  const orch2 = createOrch();
  const blocker = await orch2.runTask({ cwd: extra, prompt: 'hold', waitSeconds: 0 });
  await assert.rejects(
    orch2.runTask({
      sessionId: initial.sessionId,
      prompt: 'upgrade attempt',
      sandbox: 'workspace-write',
      writableRoots: [extra],
    }),
    /WORKSPACE_BUSY/,
  );

  const metaFile = path.join(stateDir, 'threads', `${initial.sessionId}.json`);
  assert.equal(JSON.parse(fs.readFileSync(metaFile, 'utf8')).sandbox, 'read-only');

  await orch2.cancelTask(blocker.taskId);
  const next = await orch2.runTask({ sessionId: initial.sessionId, prompt: 'follow up' });
  assert.equal(next.sandbox, 'read-only');
  assert.equal(calls.at(-1).sandboxPolicy.type, 'readOnly');
});

test('F02: 同一未加载只读会话并发恢复时只派发一个任务', async (t) => {
  let resumeCount = 0;
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const { cwd, createOrch, calls } = createCodexHarness(t, {
    ephemeral: false,
    async onRpc(method, p) {
      if (method === 'thread/resume') {
        resumeCount += 1;
        if (resumeCount === 1) await firstGate;
        return { thread: { id: p.threadId }, model: 'test-model' };
      }
      return undefined;
    },
  });

  const orch1 = createOrch();
  const seed = await orch1.runTask({ cwd, prompt: 'seed', sandbox: 'read-only' });
  await orch1.shutdown();

  const orch2 = createOrch();
  await orch2.ensureClient();
  const p1 = orch2.runTask({ sessionId: seed.sessionId, prompt: 'hold', sandbox: 'read-only', waitSeconds: 0 });
  const p2 = orch2.runTask({ sessionId: seed.sessionId, prompt: 'concurrent', sandbox: 'read-only', waitSeconds: 0 });
  releaseFirst();

  const settled = await Promise.allSettled([p1, p2]);
  const fulfilled = settled.filter((r) => r.status === 'fulfilled');
  const rejected = settled.filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].reason.message, /会话.*正在恢复或启动中|SESSION_BUSY/);
  assert.equal(resumeCount, 1);
  assert.equal(calls.filter((c) => c.threadId === seed.sessionId).length, 2);
});

test('P1-2: 专属桌面进程取消超时后强停，drain 漏发 item/completed 按超时退出并释放锁', async (t) => {
  // Node 22 下 cancelTimer/drainTimer 均为 unref，需保持事件循环存活直到断言完成。
  const keepAlive = setTimeout(() => {}, 5000);
  trackShutdown(t, () => clearTimeout(keepAlive));
  // 1. 取消等待超时后强停 dedicated
  let stoppedCount = 0;
  const h1 = createCodexHarness(t, { ignoreInterrupt: true });
  const orch1 = h1.createOrch({ cancelWaitMs: 80 });
  const origFactory = orch1.clientFactory;
  orch1.clientFactory = (hooks) => {
    const c = origFactory(hooks);
    c.stop = async () => {
      stoppedCount += 1;
      c.rpc.onExit({ code: null, signal: 'SIGKILL', stderr: [], expected: true });
    };
    return c;
  };
  const desk1 = await orch1.runTask({ cwd: h1.cwd, desktop: true, prompt: 'hold', waitSeconds: 0 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(orch1.desktopLocks.listActiveLocks().length, 1);
  const cancelled = await orch1.cancelTask(desk1.taskId, 'timeout');
  assert.notEqual(cancelled.status, 'running');
  assert.ok(stoppedCount >= 1);
  assert.equal(orch1.desktopLocks.listActiveLocks().length, 0);
  assert.equal(orch1.locks.listActiveLocks().length, 0);

  // 2. desktopCalls 漏发 item/completed 时受 desktopDrainTimeoutMs 限制
  const h2 = createCodexHarness(t, { desktopDrainTimeoutMs: 100 });
  const orch2 = h2.createOrch({ cancelWaitMs: 2000 });
  const desk2 = await orch2.runTask({ cwd: h2.cwd, desktop: true, prompt: 'hold', waitSeconds: 0 });
  await new Promise((resolve) => setImmediate(resolve));
  h2.clients[0].rpc.onNotification('item/started', {
    threadId: desk2.sessionId,
    item: { type: 'mcpToolCall', id: 'hung-mcp', server: 'cua_repl', tool: 'js' },
  });
  const start = Date.now();
  const done2 = await orch2.cancelTask(desk2.taskId, 'user_cancel');
  assert.equal(done2.status, 'cancelled');
  assert.ok(Date.now() - start < 1500);
  assert.equal(orch2.desktopLocks.listActiveLocks().length, 0);
});

test('F03 & F10/P2-5: 运行中任务不被快照挤出，超限已落盘旧任务裁剪后仍可读取', async (t) => {
  const root = makeTempDir(t, 'alm-pr-snap-');
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd, { recursive: true });
  let releaseLong;
  const longGate = new Promise((resolve) => { releaseLong = resolve; });

  const orch = new DeepSeekOrchestrator({
    executor: 'opencode',
    openCode: true,
    stateDir: path.join(root, 'state'),
    maxRetainedFinishedTasks: 5,
    clientFactory: () => ({
      start: async () => {},
      stop: async () => {},
      isAlive: () => true,
      initialized: true,
      async request(method, params) {
        if (method === 'session/new') {
          return { sessionId: randomUUID(), configOptions: [] };
        }
        if (method === 'session/prompt') {
          if (params.prompt[0]?.text?.includes('LONG_TASK')) {
            await longGate;
          }
          return { stopReason: 'end_turn' };
        }
        return {};
      },
      notify: () => {},
    }),
  });
  trackShutdown(t, async () => { releaseLong(); await orch.shutdown(); });

  const longTask = await orch.runTask({ cwd, prompt: 'LONG_TASK', access: 'read', waitSeconds: 0 });
  const shortIds = [];
  for (let i = 0; i < 31; i++) {
    const done = await orch.runTask({ cwd, prompt: `short-${i}`, access: 'read', waitSeconds: 5 });
    assert.equal(done.status, 'completed');
    shortIds.push(done.taskId);
  }

  const snap = orch.store.readSnapshot();
  assert.ok(snap.tasks.some((item) => item.taskId === longTask.taskId && item.status === 'running'));
  // 内存中应保留 1 个运行中 + 5 个已结束 = 6 个任务
  assert.equal(orch.tasks.size, 6);
  assert.equal(orch.tasks.has(shortIds[0]), false);
  // 已裁剪的任务仍可从 .result.json 读取
  const archived = await orch.waitTask({ taskId: shortIds[0], waitSeconds: 0 });
  assert.equal(archived.taskId, shortIds[0]);
  assert.equal(archived.status, 'completed');

  releaseLong();
  assert.equal((await orch.waitTask({ taskId: longTask.taskId, waitSeconds: 5 })).status, 'completed');
});

test('F04: OpenCode 编排器拒绝读取或取消归属 dsh 的跨进程任务', async (t) => {
  const root = makeTempDir(t, 'alm-pr-exec-');
  const store = new StateStore(root);
  store.writeSnapshot({
    acpAlive: false,
    sessions: [],
    tasks: [{
      taskId: 'task-d5a00001-a',
      executor: 'dsh',
      status: 'running',
      startedAt: new Date().toISOString(),
      cwd: root,
    }],
  });

  const oc = new DeepSeekOrchestrator({ executor: 'opencode', openCode: true, stateDir: root });
  trackShutdown(t, () => oc.shutdown());

  await assert.rejects(oc.waitTask({ taskId: 'task-d5a00001-a', waitSeconds: 0 }), /未找到任务/);
  await assert.rejects(oc.cancelTask('task-d5a00001-a'), /未找到任务/);
  assert.equal(fs.readdirSync(store.cancelDir).length, 0);
});

test('F06: ACP 会话控制请求无响应时触发超时', async (t) => {
  const root = makeTempDir(t, 'alm-pr-acp-to-');
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd, { recursive: true });
  const seenOptions = [];
  const orch = new DeepSeekOrchestrator({
    executor: 'opencode',
    openCode: true,
    stateDir: path.join(root, 'state'),
    controlTimeoutMs: 60,
    sessionOpenTimeoutMs: 80,
    clientFactory: () => ({
      start: async () => {},
      stop: async () => {},
      isAlive: () => true,
      initialized: true,
      async request(method, _params, options) {
        seenOptions.push([method, options?.timeoutMs]);
        return new Promise((_resolve, reject) => {
          setTimeout(() => {
            const err = new Error(`timeout ${method}`);
            err.code = 'ACP_REQUEST_TIMEOUT';
            reject(err);
          }, options?.timeoutMs || 5000);
        });
      },
      notify: () => {},
    }),
  });
  trackShutdown(t, () => orch.shutdown());

  await assert.rejects(orch.openSession({ cwd }), { code: 'ACP_REQUEST_TIMEOUT' });
  await assert.rejects(orch.listSessions({ cwd }), { code: 'ACP_REQUEST_TIMEOUT' });
  assert.deepEqual(seenOptions, [['session/new', 80], ['session/list', 60]]);
});

test('F09: DSH access=read 注入只读提示并在 danger-full-access 下拒绝权限请求', async (t) => {
  const root = makeTempDir(t, 'alm-pr-dsh-ro-');
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd, { recursive: true });
  const prevMode = process.env.DSH_PERMISSION_MODE;
  process.env.DSH_PERMISSION_MODE = 'danger-full-access';
  t.after(() => {
    if (prevMode === undefined) delete process.env.DSH_PERMISSION_MODE;
    else process.env.DSH_PERMISSION_MODE = prevMode;
  });

  const prompts = [];
  let permOutcome;
  let capturedHooks;
  const orch = new DeepSeekOrchestrator({
    executor: 'dsh',
    stateDir: path.join(root, 'state'),
    clientFactory: (hooks) => {
      capturedHooks = hooks;
      return {
        start: async () => {},
        stop: async () => {},
        isAlive: () => true,
        initialized: true,
        async request(method, params) {
          if (method === 'session/new') return { sessionId: 'dsh-ro-1', configOptions: [] };
          if (method === 'session/prompt') {
            prompts.push(params.prompt[0]?.text || '');
            permOutcome = await capturedHooks.onPermissionRequest({
              sessionId: 'dsh-ro-1',
              toolCall: { toolCallId: 'c1' },
              options: [{ optionId: 'allow-once', kind: 'allow_once' }],
            });
            return { stopReason: 'end_turn' };
          }
          return {};
        },
        notify: () => {},
      };
    },
  });
  trackShutdown(t, () => orch.shutdown());

  const res = await orch.runTask({ cwd, prompt: 'inspect only', access: 'read' });
  assert.equal(res.status, 'completed');
  assert.match(prompts[0], /Read-only reconnaissance/);
  assert.deepEqual(permOutcome, { outcome: { outcome: 'cancelled' } });
  assert.match(fs.readFileSync(res.logPath, 'utf8'), /read_only_permission_denied/);
});

test('P2-2: OpenCode 拒绝 desktop=true 与 subagents=true 且不占桌面锁', async (t) => {
  const root = makeTempDir(t, 'alm-pr-oc-desk-');
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd, { recursive: true });
  const orch = new DeepSeekOrchestrator({
    executor: 'opencode',
    openCode: true,
    stateDir: path.join(root, 'state'),
  });
  trackShutdown(t, () => orch.shutdown());

  await assert.rejects(orch.runTask({ cwd, prompt: 'ui', desktop: true }), /OpenCode.*desktop/);
  await assert.rejects(orch.runTask({ cwd, prompt: 'sub', subagents: true }), /subagents/);
  assert.equal(orch.desktopLocks.listActiveLocks().length, 0);
});

test('P1-1/F05 & P2-3: worktree 崩溃残留 running 与 detached HEAD 可安全清理', (t) => {
  const root = makeTempDir(t, 'alm-pr-wt-');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const git = initGitRepo(repo);
  const wtDir = path.join(root, 'state', 'worktrees');
  const manager = new WorktreeManager(wtDir);

  // 1. P1-1 / F05：模拟崩溃后元数据残留 lastTaskStatus = 'running'，无实际锁与存活进程
  const wt1 = manager.create({ taskId: 'task-c0a50001-a', executor: 'codex', cwd: repo, title: 'crashed' });
  manager.recordUsage({
    status: 'running',
    taskId: 'task-c0a50001-a',
    startedAt: new Date().toISOString(),
    worktree: wt1,
  });
  const uninspected = manager.list({ inspect: false }).find((w) => w.worktreeId === 'task-c0a50001-a');
  assert.ok(uninspected.protectionReasons.includes('ACTIVE_LOCK'));
  const inspected = manager.list({ inspect: true }).find((w) => w.worktreeId === 'task-c0a50001-a');
  assert.equal(inspected.cleanupEligible, true);
  assert.equal(manager.cleanup({ taskId: 'task-c0a50001-a', deleteBranch: true }).worktreeRemoved, true);

  // 2. P2-3：detached HEAD 创建的 worktree
  git('checkout', '--detach');
  const wt2 = manager.create({ taskId: 'task-de7a0002-b', executor: 'codex', cwd: repo, title: 'detached-clean' });
  assert.equal(wt2.baseBranch, null);
  const cleanReview = manager.list({ inspect: true }).find((w) => w.worktreeId === 'task-de7a0002-b');
  assert.equal(cleanReview.mergeState, 'merged');
  assert.equal(cleanReview.cleanupEligible, true);

  // 在 worktree 中提交一个未合入的新提交 -> 应判定 unmerged 并拒绝清理
  fs.writeFileSync(path.join(wt2.worktreeRoot, 'feature.txt'), 'hello\n', 'utf8');
  execFileSync('git', ['-C', wt2.worktreeRoot, 'add', 'feature.txt'], { windowsHide: true });
  execFileSync('git', [
    '-C', wt2.worktreeRoot, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-m', 'feat',
  ], { windowsHide: true });
  const unmergedReview = manager.list({ inspect: true }).find((w) => w.worktreeId === 'task-de7a0002-b');
  assert.equal(unmergedReview.mergeState, 'unmerged');
  assert.ok(unmergedReview.protectionReasons.includes('UNMERGED_COMMITS'));
  assert.throws(() => manager.cleanup({ taskId: 'task-de7a0002-b' }), /UNMERGED_COMMITS/);

  // 合并到主仓当前 HEAD 后 -> 应恢复 merged 并可安全清理
  git('merge', '--ff-only', wt2.branch);
  const mergedReview = manager.list({ inspect: true }).find((w) => w.worktreeId === 'task-de7a0002-b');
  assert.equal(mergedReview.mergeState, 'merged');
  assert.equal(mergedReview.cleanupEligible, true);
  assert.equal(manager.cleanup({ taskId: 'task-de7a0002-b', deleteBranch: true }).worktreeRemoved, true);
});

test('P2-1, P2-2(schema) & P3-1: MCP 服务区分 error 与完成、移除 opencode desktop、容错 null JSON', async (t) => {
  const stateDir = makeTempDir(t, 'alm-pr-mcp-');
  const store = new StateStore(path.join(stateDir, 'codex'));
  // 写入一个假的存活运行中任务（使用当前测试进程 PID）
  store.writeSnapshot({
    acpAlive: false,
    sessions: [],
    tasks: [{
      taskId: 'task-a1110001-a',
      executor: 'codex',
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
  let invalidReqError = null;
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.id === null && msg.error) {
      invalidReqError = msg.error;
      return;
    }
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  });
  let seq = 1;
  const callRpc = (method, params) => new Promise((resolve) => {
    const id = seq++;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  t.after(async () => {
    child.stdin.end();
    if (child.exitCode === null) await new Promise((resolve) => child.once('exit', resolve));
  });

  // 1. P3-1: 发送合法 JSON null，不应退出，且返回 -32600
  child.stdin.write('null\n');
  const ping = await callRpc('ping', {});
  assert.deepEqual(ping.result, {});
  assert.equal(invalidReqError?.code, -32600);

  // 2. P2-2: opencode_task_run schema 不含 desktop
  const listRes = await callRpc('tools/list', {});
  const ocRun = listRes.result.tools.find((item) => item.name === 'opencode_task_run');
  assert.ok(ocRun);
  assert.equal('desktop' in ocRun.inputSchema.properties, false);

  // 3. P2-1: orch_tasks_wait(mode=any) 混合无效 ID 与运行中任务，不立即返回且 error 不计入 completedCount
  const waitMixed = await callRpc('tools/call', {
    name: 'orch_tasks_wait',
    arguments: {
      mode: 'any',
      wait_seconds: 0.4,
      tasks: [{ task_id: 'task-does-not-exist' }, { task_id: 'task-a1110001-a' }],
    },
  });
  const mixedBody = JSON.parse(waitMixed.result.content[0].text);
  assert.equal(mixedBody.timedOut, true);
  assert.equal(mixedBody.completedCount, 0);
  assert.equal(mixedBody.runningCount, 1);
  assert.equal(mixedBody.errorCount, 1);

  // 全无效任务：timedOut 为 false，completedCount 为 0，errorCount 为 1
  const waitErrOnly = await callRpc('tools/call', {
    name: 'orch_tasks_wait',
    arguments: {
      mode: 'any',
      wait_seconds: 2,
      tasks: [{ task_id: 'task-does-not-exist' }],
    },
  });
  const errBody = JSON.parse(waitErrOnly.result.content[0].text);
  assert.equal(errBody.timedOut, false);
  assert.equal(errBody.completedCount, 0);
  assert.equal(errBody.errorCount, 1);
});

test('F07, F08 & P3-5: 安装器显式输出 none、拒绝内部联接逃逸、拒绝 query/hash 代理', (t) => {
  const tmp = makeTempDir(t, 'alm-pr-inst-');
  const installScript = path.join(repoRoot, 'scripts', 'install-plugin.mjs');

  // F08: --acp none 显式写入 AGENT_LEAD_ACP=none
  const printed = execFileSync(process.execPath, [installScript, '--acp', 'none', '--print-mcp-config'], {
    encoding: 'utf8',
    env: cleanEnv({ GEMINI_LEAD_ENABLE_DSH: '1' }),
  });
  assert.equal(JSON.parse(printed).mcpServers['agent-lead'].env.AGENT_LEAD_ACP, 'none');

  // P3-5: 拒绝含查询参数的代理 URL 且不回显密钥
  const queryProxyRes = spawnSync(process.execPath, [
    installScript, '--print-mcp-config', '--proxy', 'http://proxy.example:8080/?token=topsecret',
  ], { encoding: 'utf8' });
  assert.notEqual(queryProxyRes.status, 0);
  assert.equal((queryProxyRes.stdout + queryProxyRes.stderr).includes('topsecret'), false);

  // F07: 受管插件目录内部子目录替换为 junction 时拒绝覆盖
  const geminiCfg = path.join(tmp, 'cfg');
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  execFileSync(process.execPath, [installScript, '--gemini-config', geminiCfg, '--acp', 'none'], {
    encoding: 'utf8',
    env: cleanEnv(),
  });
  const rulesDir = path.join(geminiCfg, 'plugins', 'agent-lead-mcp', 'rules');
  fs.rmSync(rulesDir, { recursive: true, force: true });
  fs.symlinkSync(outside, rulesDir, 'junction');
  const escapeRes = spawnSync(process.execPath, [
    installScript, '--gemini-config', geminiCfg, '--acp', 'none', '--force',
  ], { encoding: 'utf8', env: cleanEnv() });
  assert.notEqual(escapeRes.status, 0);
  assert.match(escapeRes.stderr, /符号链接|目录联接/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('P3-2: ctl log 输出 assistant_final，ctl watch 错误任务 ID 退出而非死循环', (t) => {
  const stateDir = makeTempDir(t, 'alm-pr-ctl-');
  const store = new StateStore(path.join(stateDir, 'codex'));
  store.appendTaskEvent('task-c7100001-a', {
    type: 'assistant_final',
    text: '最终答复内容验证',
  });

  const logOut = execFileSync(process.execPath, [path.join(repoRoot, 'src', 'ctl.mjs'), '--codex', 'log', 'task-c7100001-a'], {
    encoding: 'utf8',
    env: cleanEnv({ AGENT_LEAD_STATE_DIR: stateDir }),
  });
  assert.match(logOut, /final/);
  assert.match(logOut, /最终答复内容验证/);

  const watchMissing = spawnSync(process.execPath, [
    path.join(repoRoot, 'src', 'ctl.mjs'), '--codex', 'watch', 'task-00000000-z',
  ], {
    encoding: 'utf8',
    env: cleanEnv({ AGENT_LEAD_STATE_DIR: stateDir }),
    timeout: 15000,
  });
  assert.equal(watchMissing.status, 1);
  assert.match(watchMissing.stderr, /未找到 codex 任务记录/);
});

test('P3-4: OpenCode edit 工具通过 locations 上报的路径计入 editedFiles，read 工具不误计', async (t) => {
  const root = makeTempDir(t, 'alm-pr-oc-loc-');
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd, { recursive: true });
  let capturedHooks;
  const orch = new DeepSeekOrchestrator({
    executor: 'opencode',
    openCode: true,
    stateDir: path.join(root, 'state'),
    clientFactory: (hooks) => {
      capturedHooks = hooks;
      return {
        start: async () => {},
        stop: async () => {},
        isAlive: () => true,
        initialized: true,
        async request(method, params) {
          if (method === 'session/new') return { sessionId: 'oc-loc-1', configOptions: [] };
          if (method === 'session/prompt') {
            capturedHooks.onSessionUpdate({
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'read-1',
                title: 'read',
                kind: 'read',
                status: 'in_progress',
                locations: [{ path: '/repo/read.txt' }],
              },
            });
            capturedHooks.onSessionUpdate({
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'edit-1',
                title: 'write',
                kind: 'edit',
                status: 'pending',
                locations: [],
              },
            });
            capturedHooks.onSessionUpdate({
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'edit-1',
                kind: 'edit',
                status: 'completed',
                locations: [{ path: '/repo/edited.txt' }],
              },
            });
            return { stopReason: 'end_turn' };
          }
          return {};
        },
        notify: () => {},
      };
    },
  });
  trackShutdown(t, () => orch.shutdown());

  const res = await orch.runTask({ cwd, prompt: 'edit a file' });
  assert.equal(res.status, 'completed');
  assert.deepEqual(res.toolCallSummary.editedFiles, ['/repo/edited.txt']);
});
