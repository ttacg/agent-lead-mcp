/**
 * DeepSeekOrchestrator 核心逻辑单元测试（不依赖真实模型额度）：
 * 覆盖会话创建/续接、同步返回与后台等待、原生取消、超时保护、外部 CLI 取消、进程崩溃自恢复与会话 resume。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DeepSeekOrchestrator } from '../src/orchestrator.mjs';
import { WorktreeManager } from '../src/worktree-manager.mjs';

/** 构造可控的模拟 ACP 客户端（严格遵循 ACP v1 消息格式） */
function createFakeAcpClient(hooks, behavior = {}) {
  let alive = false;
  let initialized = false;
  let seq = 1;
  const activePrompts = new Map();
  const persisted = behavior.persisted || new Map();

  const client = {
    isAlive: () => alive,
    get initialized() {
      return initialized;
    },
    async start() {
      alive = true;
      initialized = true;
      return { protocolVersion: 1, agentInfo: { name: 'fake-dsh-acp' } };
    },
    async stop() {
      alive = false;
      initialized = false;
    },
    simulateCrash() {
      alive = false;
      initialized = false;
      for (const [sid, p] of activePrompts.entries()) {
        activePrompts.delete(sid);
        const err = new Error('fake crash');
        err.code = 'ACP_PROCESS_EXITED';
        p.reject(err);
      }
      hooks.onExit({ code: 1, signal: null, stderr: ['simulated fatal'], expected: false });
    },
    notify(method, params) {
      if (method === 'session/cancel') {
        const p = activePrompts.get(params.sessionId);
        if (p) {
          activePrompts.delete(params.sessionId);
          clearTimeout(p.timer);
          setTimeout(() => p.resolve({ stopReason: 'cancelled' }), 30);
        }
      }
    },
    request(method, params) {
      if (method === 'session/new') {
        const sessionId = `session-fake-${seq++}`;
        persisted.set(sessionId, { sessionId, cwd: params.cwd });
        return Promise.resolve({
          sessionId,
          configOptions: [
            { id: 'model', currentValue: 'example-provider/example-model' },
            { id: 'reasoning_effort', currentValue: 'high' },
          ],
        });
      }
      if (method === 'session/list') {
        const list = [...persisted.values()].filter((s) => !params.cwd || s.cwd === params.cwd);
        return Promise.resolve({ sessions: list });
      }
      if (method === 'session/resume') {
        if (!persisted.has(params.sessionId)) {
          return Promise.reject(new Error(`unknown session: ${params.sessionId}`));
        }
        return Promise.resolve({
          configOptions: [
            { id: 'model', currentValue: 'example-provider/example-model' },
            { id: 'reasoning_effort', currentValue: 'high' },
          ],
        });
      }
      if (method === 'session/close') {
        return Promise.resolve({});
      }
      if (method === 'session/prompt') {
        const text = params.prompt?.[0]?.text || '';
        const delayMs = text.includes('SLOW') ? 5000 : 40;
        return new Promise((resolve, reject) => {
          hooks.onSessionUpdate({
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'c1',
              title: 'pwsh',
              kind: 'execute',
              status: 'in_progress',
              rawInput: { command: 'node --test' },
            },
          });
          const timer = setTimeout(() => {
            activePrompts.delete(params.sessionId);
            hooks.onSessionUpdate({
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'c1',
                status: 'completed',
                content: [{ type: 'content', content: { type: 'text', text: 'ok' } }],
              },
            });
            hooks.onSessionUpdate({
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: `DONE: ${text}` },
              },
            });
            hooks.onSessionUpdate({
              sessionId: params.sessionId,
              update: { sessionUpdate: 'usage_update', used: 1200, size: 128000 },
            });
            resolve({ stopReason: 'end_turn' });
          }, delayMs);
          activePrompts.set(params.sessionId, { resolve, reject, timer });
        });
      }
      return Promise.reject(new Error(`unexpected method: ${method}`));
    },
  };
  return client;
}

test('短任务同步完成、长任务转后台并支持原生取消与释放锁', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdl-orch-'));
  const proj = path.join(root, 'app');
  fs.mkdirSync(proj, { recursive: true });

  const persisted = new Map();
  let lastClient = null;
  const orch = new DeepSeekOrchestrator({
    stateDir: path.join(root, 'state'),
    clientFactory: (hooks) => {
      lastClient = createFakeAcpClient(hooks, { persisted });
      return lastClient;
    },
  });

  try {
    // 1. 同步短任务直接返回完整结果
    const r1 = await orch.runTask({ cwd: proj, prompt: '实现基础功能', waitSeconds: 5 });
    assert.equal(r1.status, 'completed');
    assert.equal(r1.responseText, 'DONE: 实现基础功能');
    assert.equal(r1.toolCallSummary.total, 1);
    assert.equal(r1.usage.used, 1200);
    assert.equal(orch.locks.listActiveLocks().length, 0);

    // 2. 长任务超过 waitSeconds 自动转后台，并阻止同目录并发
    const r2 = await orch.runTask({ sessionId: r1.sessionId, prompt: 'SLOW 耗时重构', waitSeconds: 0 });
    assert.equal(r2.status, 'running');
    assert.equal(orch.locks.listActiveLocks().length, 1);

    await assert.rejects(
      () => orch.runTask({ cwd: proj, prompt: '并发写入', waitSeconds: 1 }),
      (err) => err.code === 'WORKSPACE_BUSY',
    );

    // 3. 原生取消任务，释放目录锁
    const cancelled = await orch.cancelTask(r2.taskId, 'test_cancel');
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(orch.locks.listActiveLocks().length, 0);

    // 4. 模拟底层进程崩溃 -> 任务标记 crashed -> 下次调用自动重启并 resume 原会话
    const r3 = await orch.runTask({ sessionId: r1.sessionId, prompt: 'SLOW 触发崩溃', waitSeconds: 0 });
    assert.equal(r3.status, 'running');
    lastClient.simulateCrash();
    const afterCrash = await orch.waitTask({ taskId: r3.taskId, waitSeconds: 2 });
    assert.equal(afterCrash.status, 'crashed');
    assert.equal(orch.locks.listActiveLocks().length, 0);

    const r4 = await orch.runTask({ sessionId: r1.sessionId, cwd: proj, prompt: '崩溃后恢复继续', waitSeconds: 5 });
    assert.equal(r4.status, 'completed');
    assert.equal(r4.sessionId, r1.sessionId);
    assert.equal(r4.responseText, 'DONE: 崩溃后恢复继续');
  } finally {
    await orch.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('新建会话尊重 Provider default 并支持动态切换推理强度及外部取消', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdl-orch-eff-'));
  const proj = path.join(root, 'app');
  fs.mkdirSync(proj, { recursive: true });

  const setCalls = [];
  const effortOptions = [
    { value: '', name: 'Provider default' },
    { value: 'low', name: 'Low' },
    { value: 'high', name: 'High' },
    { value: 'max', name: 'Max' },
  ];
  const orch = new DeepSeekOrchestrator({
    stateDir: path.join(root, 'state'),
    clientFactory: (hooks) => {
      const base = createFakeAcpClient(hooks);
      const origRequest = base.request.bind(base);
      base.request = (method, params) => {
        if (method === 'session/new') {
          return Promise.resolve({
            sessionId: 'session-effort-1',
            configOptions: [
              { id: 'model', currentValue: 'example-provider/example-model' },
              { id: 'reasoning_effort', currentValue: '', options: effortOptions },
            ],
          });
        }
        if (method === 'session/set_config_option') {
          setCalls.push(params);
          return Promise.resolve({
            configOptions: [
              { id: 'model', currentValue: 'example-provider/example-model' },
              { id: 'reasoning_effort', currentValue: params.value, options: effortOptions },
            ],
          });
        }
        return origRequest(method, params);
      };
      return base;
    },
  });

  try {
    // 1. 不强制覆盖为 high，默认保留 Provider default ("")
    const opened = await orch.openSession({ cwd: proj });
    assert.equal(opened.reasoningEffort, '');
    assert.equal(setCalls.length, 0);

    // 2. 支持动态切换到 low / high / default，并拒绝模型不支持的枚举值（如 medium）
    const toLow = await orch.openSession({ cwd: proj, sessionId: opened.sessionId, reasoningEffort: 'low' });
    assert.equal(toLow.reasoningEffort, 'low');
    const toHigh = await orch.openSession({ cwd: proj, sessionId: opened.sessionId, reasoningEffort: 'high' });
    assert.equal(toHigh.reasoningEffort, 'high');
    const toDefault = await orch.openSession({ cwd: proj, sessionId: opened.sessionId, reasoningEffort: 'default' });
    assert.equal(toDefault.reasoningEffort, '');
    assert.equal(setCalls.length, 3);
    await assert.rejects(
      () => orch.openSession({ cwd: proj, sessionId: opened.sessionId, reasoningEffort: 'medium' }),
      /可用选项/,
    );

    // 3. 验证外部取消信号文件触发原生取消并统计 sessionHealth
    const running = await orch.runTask({ sessionId: opened.sessionId, prompt: 'SLOW 外部取消测试', waitSeconds: 0 });
    assert.equal(running.status, 'running');
    orch.store.requestExternalCancel(running.taskId, 'unit_external_cancel');
    const done = await orch.waitTask({ taskId: running.taskId, waitSeconds: 5 });
    assert.equal(done.status, 'cancelled');
    assert.equal(done.sessionHealth.completedTasks, 1);
    assert.equal(orch.locks.listActiveLocks().length, 0);
  } finally {
    await orch.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('共享桌面锁冲突返回清晰 DESKTOP_BUSY 且 wincu snapshot 计入图片交互', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdl-orch-desk-'));
  const projA = path.join(root, 'a');
  const projB = path.join(root, 'b');
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });

  const lockDir = path.join(root, 'locks');
  const makeFactory = () => (hooks) => {
    const base = createFakeAcpClient(hooks);
    base.checkIsolation = async () => assert.equal(hooks.desktop, true);
    const origRequest = base.request.bind(base);
    base.request = (method, params) => {
      if (method === 'session/prompt') {
        hooks.onSessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'snap-1',
            title: 'mcp__wincu__windows_computer_use_snapshot',
            kind: 'other',
            status: 'in_progress',
          },
        });
      }
      return origRequest(method, params);
    };
    return base;
  };

  const orchA = new DeepSeekOrchestrator({ stateDir: path.join(root, 'state-a'), lockDir, clientFactory: makeFactory() });
  const orchB = new DeepSeekOrchestrator({ stateDir: path.join(root, 'state-b'), lockDir, executor: 'codex', clientFactory: makeFactory() });

  try {
    const running = await orchA.runTask({ cwd: projA, prompt: 'SLOW 占用桌面', desktop: true, waitSeconds: 0 });
    assert.equal(running.status, 'running');

    // 不同项目目录也应因共享桌面锁冲突而报清晰的 DESKTOP_BUSY
    await assert.rejects(
      () => orchB.runTask({ cwd: projB, prompt: '同时操作桌面', desktop: true, waitSeconds: 1 }),
      (err) => err.code === 'DESKTOP_BUSY' && /桌面锁已被占用/.test(err.message) && !/WORKSPACE_BUSY/.test(err.message),
    );

    const cancelled = await orchA.cancelTask(running.taskId, 'release_desktop');
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.sessionHealth.imageInteractions, 1);
    assert.equal(orchA.desktopLocks.listActiveLocks().length, 0);

    // 释放后另一执行者可正常获取桌面锁并统计 snapshot 图片交互
    const ok = await orchB.runTask({ cwd: projB, prompt: '桌面截图核验', desktop: true, waitSeconds: 5 });
    assert.equal(ok.status, 'completed');
    assert.equal(ok.sessionHealth.imageInteractions, 1);
  } finally {
    await Promise.allSettled([orchA.shutdown(), orchB.shutdown()]);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('同目录只读任务（codex read-only + dsh access=read）允许并发且互斥写任务', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdl-orch-rw-'));
  const proj = path.join(root, 'repo');
  fs.mkdirSync(proj, { recursive: true });
  const lockDir = path.join(root, 'locks');

  const dsh = new DeepSeekOrchestrator({
    stateDir: path.join(root, 'state'),
    lockDir,
    executor: 'dsh',
    clientFactory: (hooks) => createFakeAcpClient(hooks),
  });
  const codex = new DeepSeekOrchestrator({
    stateDir: path.join(root, 'state', 'codex'),
    lockDir,
    executor: 'codex',
    clientFactory: (hooks) => createFakeAcpClient(hooks),
  });

  try {
    const tRead1 = await dsh.runTask({ cwd: proj, prompt: 'SLOW 调研目录结构', access: 'read', waitSeconds: 0 });
    const tRead2 = await codex.runTask({ cwd: proj, prompt: 'SLOW 独立只读审查', sandbox: 'read-only', waitSeconds: 0 });
    assert.equal(tRead1.lockMode, 'read');
    assert.equal(tRead2.lockMode, 'read');
    assert.equal(dsh.locks.listActiveLocks().length, 2);

    // 同一目录在有只读锁时发起写任务必须互斥
    await assert.rejects(
      () => dsh.runTask({ cwd: proj, prompt: '写文件改动', waitSeconds: 1 }),
      (err) => err.code === 'WORKSPACE_BUSY',
    );

    const [done1, done2] = await Promise.all([
      dsh.cancelTask(tRead1.taskId, 'done'),
      codex.cancelTask(tRead2.taskId, 'done'),
    ]);
    assert.equal(done1.status, 'cancelled');
    assert.equal(done2.status, 'cancelled');
    assert.equal(dsh.locks.listActiveLocks().length, 0);
  } finally {
    await Promise.allSettled([dsh.shutdown(), codex.shutdown()]);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Git worktree 隔离支持同仓双写并发，并在建会话失败时自动回滚', async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gdl-orch-wt-')));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', repo], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'README.md'), '# base\n', 'utf8');
  execFileSync('git', ['-C', repo, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'init'], { stdio: 'ignore' });

  const lockDir = path.join(root, 'locks');
  const worktrees = new WorktreeManager(path.join(root, 'worktrees'));

  const makeWtFactory = (fileToWrite) => {
    const sessionCwds = new Map();
    return (hooks) => {
      const base = createFakeAcpClient(hooks);
      const origRequest = base.request.bind(base);
      base.request = async (method, params) => {
        if (method === 'session/new') {
          const r = await origRequest(method, params);
          sessionCwds.set(r.sessionId, params.cwd);
          return r;
        }
        if (method === 'session/prompt') {
          const cwd = sessionCwds.get(params.sessionId);
          if (cwd) {
            fs.writeFileSync(path.join(cwd, fileToWrite), `written by ${fileToWrite}\n`, 'utf8');
          }
        }
        return origRequest(method, params);
      };
      return base;
    };
  };

  const dsh = new DeepSeekOrchestrator({
    stateDir: path.join(root, 'state'),
    lockDir,
    worktreeManager: worktrees,
    executor: 'dsh',
    clientFactory: makeWtFactory('dsh-feature.txt'),
  });
  const codex = new DeepSeekOrchestrator({
    stateDir: path.join(root, 'state', 'codex'),
    lockDir,
    worktreeManager: worktrees,
    executor: 'codex',
    clientFactory: makeWtFactory('codex-fix.txt'),
  });
  const brokenOrch = new DeepSeekOrchestrator({
    stateDir: path.join(root, 'state-broken'),
    lockDir,
    worktreeManager: worktrees,
    executor: 'dsh',
    clientFactory: (hooks) => {
      const base = createFakeAcpClient(hooks);
      base.request = (method) => {
        if (method === 'session/new') return Promise.reject(new Error('模拟建会话失败'));
        return Promise.resolve({});
      };
      return base;
    },
  });

  try {
    // 1. 双写任务同仓并发走 worktree 隔离
    const [t1, t2] = await Promise.all([
      dsh.runTask({ cwd: repo, prompt: 'DSH 并发写', isolation: 'worktree', waitSeconds: 5 }),
      codex.runTask({ cwd: repo, prompt: 'Codex 并发写', isolation: 'worktree', waitSeconds: 5 }),
    ]);

    assert.equal(t1.status, 'completed');
    assert.equal(t2.status, 'completed');
    assert.equal(t1.isolation, 'worktree');
    assert.equal(t2.isolation, 'worktree');
    assert.equal(fs.realpathSync.native(t1.baseCwd), fs.realpathSync.native(repo));
    assert.equal(fs.realpathSync.native(t2.baseCwd), fs.realpathSync.native(repo));
    assert.notEqual(t1.cwd, t2.cwd);
    assert.ok(t1.worktree.branch.startsWith('agent/dsh-'));
    assert.ok(t2.worktree.branch.startsWith('agent/codex-'));
    assert.ok(t1.worktree.changedFiles.includes('dsh-feature.txt'));
    assert.ok(t2.worktree.changedFiles.includes('codex-fix.txt'));

    // 主仓库保持干净，未被污染
    assert.equal(fs.existsSync(path.join(repo, 'dsh-feature.txt')), false);
    assert.equal(fs.existsSync(path.join(repo, 'codex-fix.txt')), false);

    // 2. 清理后分支与工作目录彻底移除
    const cleaned1 = worktrees.cleanup({ taskId: t1.taskId, deleteBranch: true, force: true });
    const cleaned2 = worktrees.cleanup({ taskId: t2.taskId, deleteBranch: true, force: true });
    assert.equal(cleaned1.worktreeRemoved, true);
    assert.equal(cleaned1.branchDeleted, true);
    assert.equal(cleaned2.worktreeRemoved, true);
    assert.equal(cleaned2.branchDeleted, true);
    assert.equal(worktrees.list().length, 0);

    // 3. 建会话失败应回滚清理刚创建的 worktree，不残留垃圾目录/分支
    await assert.rejects(
      () => brokenOrch.runTask({ cwd: repo, prompt: '会失败的任务', isolation: 'worktree', waitSeconds: 2 }),
      /模拟建会话失败/,
    );
    assert.equal(worktrees.list().length, 0);
  } finally {
    await Promise.allSettled([dsh.shutdown(), codex.shutdown(), brokenOrch.shutdown()]);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Codex 编排器参数校验、只读续接继承、跨重启 cwd 恢复与精简结果回收', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdl-orch-codex-'));
  const proj = path.join(root, 'repo');
  const codexStateDir = path.join(root, 'state', 'codex');
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(path.join(codexStateDir, 'threads'), { recursive: true });

  const promptCalls = [];
  const makeOrch = () => new DeepSeekOrchestrator({
    stateDir: codexStateDir,
    executor: 'codex',
    clientFactory: (hooks) => {
      const base = createFakeAcpClient(hooks);
      const origRequest = base.request.bind(base);
      base.request = async (method, params) => {
        if (method === 'session/new') {
          const sid = 'codex-thr-1';
          fs.writeFileSync(
            path.join(codexStateDir, 'threads', `${sid}.json`),
            JSON.stringify({ sessionId: sid, cwd: params.cwd, sandbox: params.sandbox || 'workspace-write', updatedAt: new Date().toISOString() }),
          );
          return {
            sessionId: sid,
            configOptions: [
              { id: 'model', currentValue: 'example-model-a' },
              { id: 'reasoning_effort', currentValue: 'low', options: ['low', 'medium', 'high'] },
            ],
          };
        }
        if (method === 'session/resume') {
          const meta = JSON.parse(fs.readFileSync(path.join(codexStateDir, 'threads', `${params.sessionId}.json`), 'utf8'));
          return {
            configOptions: [
              { id: 'model', currentValue: 'example-model-a' },
              { id: 'reasoning_effort', currentValue: 'low', options: ['low', 'medium', 'high'] },
            ],
            sandbox: meta.sandbox,
          };
        }
        if (method === 'session/prompt') {
          promptCalls.push(params);
          const isSlow = params.prompt[0].text.includes('SLOW');
          if (!isSlow) {
            hooks.onSessionUpdate({
              sessionId: params.sessionId,
              update: { sessionUpdate: 'tool_call', toolCallId: 'edit-1', title: 'fileChange', kind: 'edit', rawInput: 'update:a.mjs', changedPaths: ['a.mjs'] },
            });
            hooks.onSessionUpdate({
              sessionId: params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '过程播报' } },
            });
            hooks.onSessionUpdate({
              sessionId: params.sessionId,
              update: { sessionUpdate: 'agent_final_message', content: { type: 'text', text: '纯净最终答复' } },
            });
            hooks.onSessionUpdate({
              sessionId: params.sessionId,
              update: { sessionUpdate: 'usage_update', used: 500, size: 258400, totalTokens: 900, cachedInputTokens: 300, outputTokens: 80 },
            });
            return { stopReason: 'completed' };
          }
        }
        return origRequest(method, params);
      };
      return base;
    },
  });

  const orch1 = makeOrch();
  let orch2;
  try {
    await assert.rejects(() => orch1.runTask({ cwd: proj, prompt: 'test', waitSeconds: Number.NaN }), /wait_seconds 必须是有效数字/);
    await assert.rejects(() => orch1.runTask({ cwd: proj, prompt: 'test', timeoutSeconds: Number.POSITIVE_INFINITY }), /timeout_seconds 必须是有效数字/);
    await assert.rejects(
      () => orch1.runTask({ cwd: proj, prompt: 'test', isolation: 'worktree', sandbox: 'read-only' }),
      /无需启用 worktree/,
    );

    // 1. 首轮显式 read-only，验证纯净 final_answer、editedFiles、完整 usage 且不含 codexDelegations
    const r1 = await orch1.runTask({ cwd: proj, prompt: '第一轮审查', sandbox: 'read-only', waitSeconds: 5 });
    assert.equal(r1.status, 'completed');
    assert.equal(r1.sandbox, 'read-only');
    assert.equal(r1.lockMode, 'read');
    assert.equal(r1.responseText, '纯净最终答复');
    assert.deepEqual(r1.toolCallSummary.editedFiles, ['a.mjs']);
    assert.equal('codexDelegations' in r1.toolCallSummary, false);
    assert.equal(r1.usage.totalTokens, 900);

    // 2. 内存续接不传 sandbox，应继续保持 read-only 与 read 锁
    const r2 = await orch1.runTask({ sessionId: r1.sessionId, prompt: '第二轮追问', waitSeconds: 5 });
    assert.equal(r2.sandbox, 'read-only');
    assert.equal(r2.lockMode, 'read');
    assert.equal(promptCalls.at(-1).sandbox, 'read-only');

    // 3. 模拟重启后新建编排器实例，清掉 snapshot 中任务记录仅保留 threads/<id>.json，不传 cwd 和 sandbox 也能恢复
    await orch1.shutdown();
    orch2 = makeOrch();
    orch2.store.writeSnapshot({ acpAlive: false, acpInitialized: false, sessions: [], activeLocks: [], desktopLocks: [], tasks: [] });
    const r3 = await orch2.runTask({ sessionId: r1.sessionId, prompt: '跨重启续接', waitSeconds: 5 });
    assert.equal(r3.status, 'completed');
    assert.equal(r3.cwd, fs.realpathSync.native(proj));
    assert.equal(r3.sandbox, 'read-only');
    assert.equal(r3.lockMode, 'read');
  } finally {
    await Promise.allSettled([orch1.shutdown(), orch2?.shutdown()]);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
