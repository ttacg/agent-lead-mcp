import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DshAcpClient } from '../src/acp-client.mjs';
import { CodexClient } from '../src/codex-client.mjs';
import { DeepSeekOrchestrator } from '../src/orchestrator.mjs';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'audit-batch1-'));
}

test('D01: sessionLocks 同步记录 childPid，stop_unconfirmed 时保留 childPid', async (t) => {
  const root = tempDir();
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd);
  const orch = new DeepSeekOrchestrator({
    stateDir: path.join(root, 'state'),
    executor: 'codex',
    clientFactory: ({ desktop }) => ({
      initialized: true,
      isAlive: () => true,
      getChildPid: () => process.pid,
      async start() {},
      async checkIsolation() {},
      async stop() { return { stopped: !desktop }; },
      async request(method) {
        if (method === 'session/new') return { sessionId: desktop ? 'sess-desk' : 'sess-normal' };
        if (method === 'session/prompt') return { stopReason: 'stop' };
        return {};
      },
    }),
  });
  t.after(async () => {
    await orch.shutdown().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  await orch.runTask({ cwd, prompt: 'normal', waitSeconds: 5 });
  const normalLease = orch.sessionLocks.scan({ pruneStale: false }).find((l) => l.sessionId === 'sess-normal');
  assert.equal(normalLease?.childPid, process.pid);

  await orch.runTask({ cwd, prompt: 'desk', desktop: true, waitSeconds: 5 });
  const deskLease = orch.sessionLocks.scan({ pruneStale: false }).find((l) => l.sessionId === 'sess-desk');
  assert.equal(deskLease?.childPid, process.pid);
  assert.equal(deskLease?.stopUnconfirmed, true);
});

test('D02: Windows 下 DshAcpClient.stop() 优先终止整棵子进程树', { skip: process.platform !== 'win32', timeout: 10000 }, async (t) => {
  const root = tempDir();
  const childPidFile = path.join(root, 'grandchild.pid');
  const acpScript = `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const readline = require('node:readline');
    const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
    fs.writeFileSync(${JSON.stringify(childPidFile)}, String(grand.pid));
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
      }
    });
    setInterval(() => {}, 10000);
  `;
  const realClient = new DshAcpClient({ executable: process.execPath, args: ['-e', acpScript] });
  t.after(async () => {
    await realClient.stop(200).catch(() => {});
    if (fs.existsSync(childPidFile)) {
      const pid = Number(fs.readFileSync(childPidFile, 'utf8'));
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  await realClient.start();
  let grandPid = 0;
  for (let i = 0; i < 50; i++) {
    if (fs.existsSync(childPidFile)) {
      grandPid = Number(fs.readFileSync(childPidFile, 'utf8'));
      if (grandPid > 0) break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(grandPid > 0, '孙子进程应已启动');

  const result = await realClient.stop(50, { termWaitMs: 1000, killWaitMs: 1000 });
  assert.equal(result.stopped, true);

  let grandAlive = true;
  for (let i = 0; i < 30; i++) {
    try { process.kill(grandPid, 0); } catch (err) {
      if (err.code === 'ESRCH') { grandAlive = false; break; }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(grandAlive, false, 'taskkill /T /F 应连同孙子进程一并清理');
});

test('D03: Codex turn/completed 终态消息观测抛错时仍会结束 completed Promise', async () => {
  const client = new CodexClient({
    stateDir: os.tmpdir(),
    executable: process.execPath,
    logDir: null,
    onSessionUpdate: (payload) => {
      if (payload?.update?.sessionUpdate === 'agent_final_message') {
        throw new Error('disk full');
      }
    },
  });
  const record = { sessionId: 'thread-1', cwd: os.tmpdir(), model: 'gpt-5', sandbox: 'read-only' };
  client.threads.set('thread-1', record);
  client.isAlive = () => true;
  client.rpc.request = async (method) => {
    if (method === 'turn/start') {
      queueMicrotask(() => {
        client.rpc.onNotification('turn/completed', {
          threadId: 'thread-1',
          turn: {
            id: 'turn-1',
            status: 'completed',
            items: [{ type: 'agentMessage', phase: 'final_answer', text: 'done' }],
          },
        });
      });
      return { turn: { id: 'turn-1' } };
    }
    return {};
  };
  const result = await client.request('session/prompt', {
    sessionId: 'thread-1',
    prompt: [{ type: 'text', text: 'hi' }],
    sandbox: 'read-only',
  });
  assert.equal(result.stopReason, 'completed');
  assert.match(result.auditError, /disk full/);
});

test('D04: 共享执行器 session/prompt 发生传输错误且进程仍存活时保锁', async (t) => {
  const root = tempDir();
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd);
  let task;
  const orch = new DeepSeekOrchestrator({
    stateDir: path.join(root, 'state'),
    clientFactory: () => ({
      initialized: true,
      isAlive: () => true,
      getChildPid: () => process.pid,
      async start() {},
      async stop() { return { stopped: true }; },
      async request(method) {
        if (method === 'session/new') return { sessionId: 'shared-epipe' };
        if (method === 'session/prompt') {
          const err = new Error('write EPIPE');
          err.code = 'EPIPE';
          throw err;
        }
        return {};
      },
    }),
  });
  t.after(async () => {
    if (task) {
      orch.locks.forceRelease(task.taskId);
      orch.gate.forceRelease(task.taskId);
    }
    orch.sessionLocks.forceRelease('dsh/shared-epipe');
    await orch.shutdown().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  task = await orch.runTask({ cwd, prompt: 'epipe', waitSeconds: 5 });
  assert.equal(task.status, 'failed');
  assert.match(task.finalizeErrors.join(), /stop_unconfirmed/);
  assert.equal(orch.locks.listActiveLocks()[0]?.stopUnconfirmed, true);
  assert.equal(orch.gate.listActiveSlots()[0]?.stopUnconfirmed, true);
  assert.equal(orch.sessionLocks.scan({ pruneStale: false })[0]?.stopUnconfirmed, true);
});

test('D05: shutdown 等待启动中的任务完成专属客户端停止与回滚', async (t) => {
  const root = tempDir();
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd);
  let resolveStart;
  let stopCalled = false;
  const orch = new DeepSeekOrchestrator({
    stateDir: path.join(root, 'state'),
    executor: 'codex',
    clientFactory: () => ({
      initialized: true,
      isAlive: () => true,
      getChildPid: () => process.pid,
      start() {
        return new Promise((resolve) => { resolveStart = resolve; });
      },
      async checkIsolation() {},
      async stop() { stopCalled = true; return { stopped: true }; },
      async request() { return { sessionId: 'never' }; },
    }),
  });
  t.after(() => {
    clearInterval(orch.cancelPollTimer);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const runPromise = orch.runTask({ cwd, prompt: 'starting', desktop: true, waitSeconds: 5 }).catch((e) => e);
  for (let i = 0; i < 50 && !resolveStart; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(resolveStart, 'dedicated.start 应已开始');
  assert.equal(orch.startingTasks.size, 1);

  const shutdownPromise = orch.shutdown();
  resolveStart();
  const [runErr] = await Promise.all([runPromise, shutdownPromise]);
  assert.equal(stopCalled, true);
  assert.ok(runErr instanceof Error);
  assert.equal(orch.startingTasks.size, 0);
  assert.equal(orch.locks.listActiveLocks().length, 0);
  assert.equal(orch.desktopLocks.listActiveLocks().length, 0);
  assert.equal(orch.gate.listActiveSlots().length, 0);
});

test('D08: 共享客户端退出后释放 inactive 会话的 sessionLocks，其他窗口可恢复', async (t) => {
  const root = tempDir();
  const stateDir = path.join(root, 'state');
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd);
  let hooksRef;
  const orchA = new DeepSeekOrchestrator({
    stateDir,
    clientFactory: (hooks) => {
      hooksRef = hooks;
      return {
        initialized: true,
        isAlive: () => true,
        getChildPid: () => process.pid,
        async start() {},
        async stop() { return { stopped: true }; },
        async request(method) {
          if (method === 'session/new') return { sessionId: 'sess-crash' };
          if (method === 'session/prompt') return { stopReason: 'end_turn' };
          return {};
        },
      };
    },
  });
  const orchB = new DeepSeekOrchestrator({
    stateDir,
    clientFactory: () => ({
      initialized: true,
      isAlive: () => true,
      getChildPid: () => process.pid,
      async start() {},
      async stop() { return { stopped: true }; },
      async request(method) {
        if (method === 'session/resume') return { sessionId: 'sess-crash' };
        return {};
      },
    }),
  });
  t.after(async () => {
    await orchA.shutdown().catch(() => {});
    await orchB.shutdown().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  await orchA.runTask({ cwd, prompt: 'first', waitSeconds: 5 });
  assert.equal(orchA.sessionLocks.scan({ pruneStale: false }).length, 1);

  hooksRef.onExit({ code: 1, signal: null, stderr: [], expected: false });
  assert.equal(orchA.sessionLocks.scan({ pruneStale: false }).length, 0);
  assert.equal(orchA.sessions.has('sess-crash'), true, '历史会话展示记录仍应保留');

  const resumed = await orchB.openSession({ cwd, sessionId: 'sess-crash' });
  assert.equal(resumed.action, 'resumed');
  assert.equal(resumed.sessionId, 'sess-crash');
});
