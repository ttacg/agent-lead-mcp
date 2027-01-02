import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DshAcpClient } from '../src/acp-client.mjs';
import { publish } from '../src/atomic-json.mjs';
import { CodexClient } from '../src/codex-client.mjs';
import { DeepSeekOrchestrator } from '../src/orchestrator.mjs';
import { StateStore } from '../src/state-store.mjs';

function tempDir(t, beforeCleanup) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alm-rel-'));
  t.after(async () => {
    try {
      await beforeCleanup?.();
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  return root;
}

/** 每次重连都生成独立回调，保留旧实例以模拟乱序事件。 */
function fixture(t) {
  let orch, timer;
  const turn = Promise.withResolvers();
  const root = tempDir(t, async () => {
    clearTimeout(timer);
    if (!orch) return;
    turn.resolve({ stopReason: 'completed' });
    await Promise.all([...orch.tasks.values()].map(task => task.donePromise));
    await orch.shutdown();
  });
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const clients = [];
  orch = new DeepSeekOrchestrator({
    stateDir: path.join(root, 'state'), cancelWaitMs: 10, idleSweepIntervalMs: 0,
    clientFactory(hooks) {
      const client = {
        ...hooks, initialized: true, isAlive() { return this.initialized; },
        async start() {}, async stop() {}, notify() {},
        async request(method) {
          if (method === 'session/prompt') return turn.promise;
          return { sessionId: 'shared', configOptions: [] };
        },
      };
      clients.push(client);
      return client;
    },
  });
  // 取消等待使用不保持事件循环的计时器，测试期间单独保活。
  timer = setTimeout(() => {}, 5000);
  return { orch, clients, cwd };
}

const update = {
  sessionId: 'shared',
  update: { sessionUpdate: 'config_option_update', configOptions: [{ id: 'model', currentValue: 'late' }] },
};

test('后台快照失败可见、退避有界，恢复后清除告警', async t => {
  const { orch, clients, cwd } = fixture(t);
  await orch.openSession({ cwd });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log = t.mock.method(console, 'error', () => {});
  const write = t.mock.method(orch.store, 'writeSnapshot', () => { throw new Error('disk full'); });
  clients[0].onSessionUpdate(update);
  t.mock.timers.tick(800);
  const warning = orch.getStatusSnapshot().warnings[0];
  assert.equal(warning.code, 'SNAPSHOT_WRITE_FAILED');
  assert.equal(warning.message, 'disk full');
  assert.equal(orch.getStatusSnapshot().alive, true);
  for (const ms of [250, 500, 1000, 2000, 4000, 5000]) t.mock.timers.tick(ms);
  assert.equal(write.mock.callCount(), 6);
  assert.equal(log.mock.callCount(), 6);
  assert.equal(orch.snapshotError.failures, 6);
  write.mock.restore();
  clients[0].onSessionUpdate(update);
  t.mock.timers.tick(800);
  assert.equal(orch.getStatusSnapshot().warnings, undefined);
  assert.equal(orch.snapshotRetryCount, 0);
  t.mock.timers.reset();
});

test('原子替换失败时保留正式 JSON，重试成功时发布新值', async t => {
  const stateDir = tempDir(t);
  const store = new StateStore(stateDir);
  const codex = new CodexClient({ stateDir, executable: process.execPath, logDir: null });
  const sessionId = 'thread';
  codex.catalog = [];
  codex.threads.set(sessionId, { sessionId, cwd: stateDir });
  const thread = path.join(codex.threadDir, 'thread.json');
  const file = path.join(stateDir, 'direct.json');
  const files = [file, store.snapshotPath, thread];
  for (const target of files) fs.writeFileSync(target, '{"old":true}');
  const rename = fs.renameSync;
  let failures = 0;
  let recover = false;
  t.mock.method(fs, 'renameSync', (tmp, target) => {
    if (files.includes(target)) {
      failures++;
      if (!recover || failures === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    rename(tmp, target);
  });
  assert.throws(() => publish(file, {}, false, { delayMs: 0, retries: 2 }), /busy/);
  assert.equal(failures, 3);
  assert.match(store.writeSnapshot({ tasks: [] }).rootSnapshotWarning, /busy/);
  assert.ok(fs.existsSync(path.join(store.instancesDir, store.instanceId + '.json')));
  await assert.rejects(codex.request('session/set_config_option', {
    sessionId, configId: 'reasoning_effort', value: 'high',
  }), /busy/);
  for (const target of files) assert.equal(fs.readFileSync(target, 'utf8'), '{"old":true}');
  recover = true;
  failures = 0;
  publish(file, { ok: true }, false, { delayMs: 0 });
  assert.equal(failures, 2);
  assert.equal(JSON.parse(fs.readFileSync(file)).ok, true);
  assert.deepEqual(fs.readdirSync(stateDir, { recursive: true }).filter(f => f.endsWith('.tmp')), []);
});

test('旧共享客户端的配置、权限及退出事件不影响已恢复的任务', async t => {
  const { orch, clients, cwd } = fixture(t);
  const { sessionId } = await orch.openSession({ cwd });
  clients[0].initialized = false;
  const task = await orch.runTask({ cwd, sessionId, prompt: 'test', waitSeconds: 0 });
  const session = orch.sessions.get(sessionId);
  assert.equal(session.client, clients[1]);
  clients[0].onSessionUpdate(update);
  const reply = await clients[0].onPermissionRequest({ sessionId, options: [{ optionId: 'allow-once' }] });
  assert.equal(reply.outcome.outcome, 'cancelled');
  assert.doesNotMatch(fs.readFileSync(task.logPath, 'utf8'), /permission_decision/);
  clients[0].onExit({ code: 1 });
  assert.equal(orch.client, clients[1]);
  assert.equal(session.activeInProcess, true);
  assert.notEqual(session.model, 'late');
  assert.equal(orch.tasks.get(task.taskId).status, 'running');
  assert.equal(orch.locks.held.size, 1);
});

test('停止进程无需等待管道关闭，强杀无响应时按时返回', { timeout: 3000 }, async t => {
  const keepAlive = setTimeout(() => {}, 2500);
  t.after(() => clearTimeout(keepAlive));
  const client = new DshAcpClient();
  const signals = [];
  const stream = () => ({ end() {}, destroy() { this.destroyed = true; } });
  const child = Object.assign(new EventEmitter(), {
    pid: 123, exitCode: null, signalCode: null, stdin: stream(), stdout: stream(), stderr: stream(),
    kill(signal) { signals.push(signal); },
  });
  client.child = child;
  client.initialized = true;
  const log = t.mock.method(console, 'error', () => {});
  assert.deepEqual(await client.stop(5, { termWaitMs: 5, killWaitMs: 5 }), {
    stopped: false, timedOut: true, pid: 123, exitCode: null, signalCode: null,
  });
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(client.initialized, false);
  assert.equal(log.mock.calls.filter((c) => String(c.arguments[0] || '').includes('ACP 停止超时')).length, 1);
  assert.equal(child.listenerCount('exit'), 0);
  const stopping = client.stop(5000);
  child.emit('exit', 0, null);
  assert.deepEqual(await stopping, { stopped: true, timedOut: false, pid: 123, exitCode: 0, signalCode: null });
  assert.ok(child.stdin.destroyed && child.stdout.destroyed && child.stderr.destroyed);
  assert.equal(child.listenerCount('close'), 0);
});

test('ACP 取消区分投递失败与已发送，超时允许本地及外部重试，Codex 中断可确认', async t => {
  const { orch, cwd, clients } = fixture(t);
  const { taskId, sessionId, logPath } = await orch.runTask({ cwd, prompt: 'test', waitSeconds: 0 });
  const acp = new DshAcpClient();
  assert.equal(acp.notify('session/cancel').delivered, false);
  acp.child = { pid: 123, exitCode: null, signalCode: null, stdin: { write() { throw new Error('pipe'); } } };
  clients[0].notify = acp.notify.bind(acp);
  const failed = await orch.cancelTask(taskId);
  assert.equal(failed.cancellation.state, 'requested');
  assert.equal(failed.cancellation.error, 'pipe');
  acp.child.stdin.write = () => true;
  const sent = await orch.cancelTask(taskId);
  assert.equal(sent.cancellation.state, 'sent');
  assert.ok(sent.cancellation.sentAt && sent.cancellation.waitTimedOut);
  assert.ok(orch.store.requestExternalCancel(taskId));
  assert.ok(orch.store.requestExternalCancel(taskId, 'retry'));
  assert.equal(orch.store.consumeExternalCancel(taskId).reason, 'retry');
  const codex = new CodexClient({ stateDir: orch.stateDir, executable: process.execPath, logDir: null });
  codex.turns.set(sessionId, { started: Promise.resolve({ turn: { id: 'turn' } }) });
  codex.rpc.request = async method => { assert.equal(method, 'turn/interrupt'); };
  clients[0].notify = codex.notify.bind(codex);
  const ack = await orch.cancelTask(taskId);
  assert.equal(ack.cancellation.state, 'acknowledged');
  assert.ok(ack.cancellation.acknowledgedAt && ack.cancellation.waitTimedOut);
  assert.ok(orch.store.requestExternalCancel(taskId));
  orch.store.consumeExternalCancel(taskId);
  assert.equal((await orch.cancelTask(taskId)).cancellation.attempts, 4);
  const log = fs.readFileSync(logPath, 'utf8');
  assert.match(log, /cancel_sent/);
  assert.match(log, /cancel_acknowledged/);
});

test('doctor 在磁盘验证 SQLite 事务并清理探测目录', t => {
  const root = tempDir(t);
  const report = JSON.parse(execFileSync(process.execPath, ['scripts/doctor.mjs', '--json', '--state-dir', root], {
    windowsHide: true, encoding: 'utf8',
  }));
  const check = report.checks.find(c => c.name === 'node_sqlite');
  assert.equal(check.status, 'ok');
  assert.match(check.detail, /BEGIN IMMEDIATE.*COMMIT/);
  assert.deepEqual(fs.readdirSync(root), []);
});
