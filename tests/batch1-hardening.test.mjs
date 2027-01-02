import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import * as config from '../src/config.mjs';
import { StateStore } from '../src/state-store.mjs';
import { WorkspaceLockManager, isProcessAlive } from '../src/workspace-lock.mjs';
import { ConcurrencyGate } from '../src/concurrency-gate.mjs';
import { DshAcpClient } from '../src/acp-client.mjs';
import { CodexClient } from '../src/codex-client.mjs';

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

const dead = 2147483647;

test('并发上限及日志保留严格解析非负整数', () => {
  for (const [resolve, suffix, fallback] of [
    [config.resolveMaxConcurrentTasks, 'MAX_CONCURRENT_TASKS', 6],
    [config.resolveMaxCodexTasks, 'MAX_CODEX_TASKS', 3],
    [config.resolveMaxOpenCodeTasks, 'MAX_OPENCODE_TASKS', 4],
    [config.resolveCodexLogRetentionDays, 'CODEX_LOG_RETENTION_DAYS', 7],
  ]) {
    const key = 'AGENT_LEAD_' + suffix;
    assert.equal(resolve({}), fallback);
    assert.equal(resolve({ [key]: '0' }), 0);
    assert.throws(() => resolve({ [key]: '2.5' }), /非负整数/);
  }
});

test('实例快照兼容 PID 文件，缓存到期恢复崩溃任务，本地写入立即失效', async t => {
  const store = new StateStore(temp(t), { instanceId: 'window-a' });
  store.writeSnapshot({ tasks: [] });
  const initial = store.readSnapshot();
  assert.equal(initial.instanceId, 'window-a');
  assert.equal(initial.pid, process.pid);
  assert.ok(Date.parse(initial.startedAt));
  for (const id of [dead, 'old-window']) {
    fs.writeFileSync(path.join(store.instancesDir, id + '.json'), JSON.stringify({
      pid: dead, updatedAt: new Date().toISOString(), tasks: [{ taskId: String(id), status: 'running' }],
    }));
  }
  assert.equal(store.readSnapshot({ maxAgeMs: 5000 }).tasks.length, 0);
  await delay(10);
  assert.deepEqual(store.readSnapshot({ maxAgeMs: 1 }).tasks.map(t => t.status), ['crashed', 'crashed']);
  store.writeSnapshot({ tasks: [{ taskId: 'active', status: 'running' }] });
  assert.equal(store.readSnapshot({ maxAgeMs: 5000 }).tasks.length, 3);
});

test('工作区冲突显示持有者，子进程存活保锁，异步等待强制释放', async t => {
  const cwd = temp(t);
  const owner = new WorkspaceLockManager(cwd);
  const other = new WorkspaceLockManager(cwd);
  const lock = owner.acquire({ cwd, taskId: 'a', executor: 'codex', label: '构建', promptPreview: '文'.repeat(150) });
  owner.updateLockMeta('a', { childPid: process.pid, taskId: 'invalid' });
  owner.markStopUnconfirmed('a', { reason: '超时' });
  assert.equal(owner.release('a'), false);
  const meta = JSON.parse(fs.readFileSync(lock.lockFile));
  assert.equal(meta.stopUnconfirmedReason, '超时');
  assert.equal(meta.promptPreview.length, 120);
  assert.equal(meta.taskId, 'a');
  fs.writeFileSync(lock.lockFile, JSON.stringify({ ...meta, pid: dead }));
  const params = { cwd, taskId: 'b' };
  assert.throws(() => other.acquire(params), e => e.code === 'WORKSPACE_BUSY'
    && /codex.*构建.*PID.*childPid.*stopUnconfirmed/.test(e.message) && e.message.includes(meta.acquiredAt));
  setTimeout(() => owner.forceRelease('a'), 25);
  const next = await other.acquireAsync({ ...params, waitForLockMs: 2000 });
  assert.equal(next.taskId, 'b');
  other.releaseAll();
});

test('全机及执行器并发上限、异步等待、未停稳槽位和僵尸回收', async t => {
  const root = temp(t);
  const options = { maxConcurrentTasks: 2, maxCodexTasks: 1, maxOpenCodeTasks: 0 };
  const a = new ConcurrencyGate(root, options);
  const b = new ConcurrencyGate(root, options);
  const first = a.acquireSlot({ taskId: '1', executor: 'codex' });
  const full = e => e.code === 'CONCURRENCY_LIMIT_REACHED' && e.activeSlots[0].taskId === '1';
  assert.throws(() => b.acquireSlot({ taskId: '2', executor: 'codex' }), full);
  b.acquireSlot({ taskId: '2', executor: 'opencode' });
  const third = { taskId: '3', executor: 'opencode' };
  assert.throws(() => a.acquireSlot(third), e => e.code === 'CONCURRENCY_LIMIT_REACHED' && e.activeSlots.length === 2);
  setTimeout(() => b.releaseSlot('2'), 25);
  await a.acquireSlotAsync({ ...third, waitForSlotMs: 2000 });
  a.updateSlotMeta('1', { childPid: process.pid });
  a.markStopUnconfirmed('1', { reason: '超时' });
  assert.equal(a.releaseSlot('1'), false);
  const meta = JSON.parse(fs.readFileSync(first.lockFile));
  fs.writeFileSync(first.lockFile, JSON.stringify({ ...meta, pid: dead }));
  assert.equal(b.listActiveSlots().length, 2);
  fs.writeFileSync(first.lockFile, JSON.stringify({ ...meta, pid: dead, childPid: dead }));
  assert.equal(b.listActiveSlots().length, 1);
  // 纯只读观察不删除过期槽位文件，交由后续 acquireSlot() 在写事务内安全回收
  assert.equal(fs.existsSync(first.lockFile), true);
  b.acquireSlot({ taskId: '4', executor: 'codex' });
  assert.equal(fs.existsSync(first.lockFile), false);
  b.releaseSlot('4');
  a.forceRelease('1');
  a.releaseSlot('3');
});

test('ACP 返回真实子进程 PID，强制停止后确认退出', async t => {
  const script = `
    process.stdin.once('data', data => {
      const id = JSON.parse(data).id;
      const pid = process.platform === 'win32'
        ? require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 10000)'],
          { windowsHide: true, stdio: 'ignore' }).pid : null;
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { pid } }));
    });
    setTimeout(() => process.exit(0), 12000);
  `;
  const client = new DshAcpClient({ executable: process.execPath, args: ['-e', script] });
  assert.equal(client.getChildPid(), null);
  const info = await client.start();
  const child = client.child;
  t.after(() => { if (client.child) child.kill('SIGKILL'); });
  const pid = client.getChildPid();
  assert.ok(pid > 0);
  const kill = child.kill.bind(child);
  child.kill = signal => signal === 'SIGTERM' ? false : kill(signal);
  const result = await client.stop(10, { termWaitMs: 10, killWaitMs: 3000 });
  assert.equal(result.pid, pid);
  assert.equal(result.stopped, true);
  assert.equal(result.timedOut, false);
  assert.equal(client.getChildPid(), null);
  if (info.pid) assert.equal(isProcessAlive(info.pid), false);
});

test('Codex 实例日志保留近期文件和非日志目录，失败命令及工具输出保留首尾', t => {
  const stateDir = temp(t);
  const logs = path.join(stateDir, 'logs');
  const old = new Date(Date.now() - 9 * 86400000);
  for (const [name, file] of [['old', 'run.log'], ['recent', 'run.log'], ['keep', 'data.json']]) {
    const dir = path.join(logs, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, file), '');
    if (name !== 'recent') fs.utimesSync(path.join(dir, file), old, old);
    fs.utimesSync(dir, old, old);
  }
  const updates = [];
  const client = new CodexClient({ stateDir, executable: process.execPath, instanceId: 'current',
    onSessionUpdate: event => updates.push(event.update) });
  assert.equal(client.logDir, path.join(logs, 'current'));
  assert.deepEqual(fs.readdirSync(logs).sort(), ['current', 'keep', 'recent']);
  client.turns.set('thread', {});
  const output = '首部' + '中'.repeat(3000) + '尾部';
  for (const item of [
    { type: 'commandExecution', exitCode: 1, aggregatedOutput: output },
    { type: 'mcpToolCall', status: 'failed', result: { content: [{ type: 'text', text: output }] } },
  ]) {
    client.rpc.onNotification('item/completed', { threadId: 'thread', item });
    const value = updates.pop().content[0].text;
    assert.match(value, /^首部.*省略.*尾部$/s);
    assert.ok(value.length <= 1500);
  }
});
