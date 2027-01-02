import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { ConcurrencyGate } from '../src/concurrency-gate.mjs';
import { resolveStateDir } from '../src/config.mjs';
import { prepareOpenCodeIsolationEnv } from '../src/opencode-isolation.mjs';
import { DeepSeekOrchestrator } from '../src/orchestrator.mjs';
import { StateStore } from '../src/state-store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function tempDir() {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'audit-batch3-')));
}

test('外部#4 + #5: listActiveSlots 纯只读不删过期槽位；worktree wait=0 满槽早退预检', async (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lockDir = path.join(root, 'locks');
  const gate = new ConcurrencyGate(lockDir, { maxConcurrentTasks: 1, maxCodexTasks: 1, maxOpenCodeTasks: 1 });
  // 写入一个已退出 PID 的过期槽位文件
  const staleFile = path.join(gate.lockDir, 'stale.lock.json');
  fs.writeFileSync(staleFile, JSON.stringify({
    pid: 999999,
    taskId: 'task-stale',
    executor: 'codex',
    cwd: root,
    acquiredAt: '2027-01-01T00:00:00.000Z',
  }));
  const active = gate.listActiveSlots();
  assert.equal(active.length, 0);
  assert.equal(fs.existsSync(staleFile), true, 'listActiveSlots 不应删除过期锁文件');

  // 占用唯一槽位，验证 worktree wait_for_lock_seconds=0 早退且不创建 worktree
  gate.acquireSlot({ taskId: 'task-busy', executor: 'codex', cwd: root, sessionId: 's1' });
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['-C', repo, 'init', '-b', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
  execFileSync('git', ['-C', repo, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'init'], { stdio: 'ignore' });

  const orch = new DeepSeekOrchestrator({
    stateDir: path.join(root, 'state'),
    lockDir,
    executor: 'codex',
    clientFactory: () => ({
      initialized: true, isAlive: () => true, getChildPid: () => process.pid,
      async start() {}, async stop() { return { stopped: true }; }, async request() { return {}; },
    }),
  });
  orch.gate = gate;
  t.after(() => clearInterval(orch.cancelPollTimer));
  await assert.rejects(
    () => orch.runTask({ cwd: repo, prompt: 'test', isolation: 'worktree', waitForLockSeconds: 0 }),
    (err) => err.code === 'CONCURRENCY_LIMIT_REACHED',
  );
  const wtDir = path.join(root, 'state', 'worktrees');
  assert.equal(fs.existsSync(wtDir) ? fs.readdirSync(wtDir).length : 0, 0, '满槽早退不应产生任何 worktree 目录');
  gate.releaseSlot('task-busy');
});

test('D06: install-plugin.mjs 非 --force 升级拒绝覆盖用户新增或修改的文件', (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'plugins', 'agent-lead-mcp');
  const install = (...args) => spawnSync(process.execPath, [
    path.join(repoRoot, 'scripts', 'install-plugin.mjs'), '--gemini-config', dir, ...args,
  ], { encoding: 'utf8', windowsHide: true });

  assert.equal(install().status, 0);
  const customFile = path.join(target, 'rules', 'custom-user-rule.md');
  fs.writeFileSync(customFile, '# my rule\n');

  const blocked = install();
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /custom-user-rule\.md/);
  assert.equal(fs.existsSync(customFile), true, '自定义文件必须保留');

  assert.equal(install('--force').status, 0);
});

test('D09: stop_unconfirmed 绑定的原始 ChildProcess 迟到退出后自动解除保锁', async (t) => {
  const root = tempDir();
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd);
  const fakeChild = Object.assign(new EventEmitter(), { pid: process.pid, exitCode: null, signalCode: null });
  const orch = new DeepSeekOrchestrator({
    stateDir: path.join(root, 'state'),
    executor: 'codex',
    clientFactory: () => ({
      initialized: true,
      isAlive: () => true,
      child: fakeChild,
      getChildPid: () => process.pid,
      async start() {},
      async checkIsolation() {},
      async stop() { return { stopped: false, reason: 'still exiting' }; },
      async request(method) {
        if (method === 'session/new') return { sessionId: 'sess-late' };
        if (method === 'session/prompt') return { stopReason: 'stop' };
        return {};
      },
    }),
  });
  t.after(async () => {
    await orch.shutdown().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  const task = await orch.runTask({ cwd, prompt: 'late exit', desktop: true, waitSeconds: 5 });
  assert.equal(orch.warnings.get(task.taskId)?.code, 'stop_unconfirmed');
  assert.equal(orch.locks.listActiveLocks().length, 1);
  assert.equal(orch.gate.listActiveSlots().length, 1);

  // 模拟原始子进程真正触发 exit 事件
  fakeChild.exitCode = 0;
  fakeChild.emit('exit', 0, null);
  assert.equal(orch.warnings.has(task.taskId), false);
  assert.equal(orch.locks.listActiveLocks().length, 0);
  assert.equal(orch.desktopLocks.listActiveLocks().length, 0);
  assert.equal(orch.gate.listActiveSlots().length, 0);
});

test('D12: OpenCode 源 auth.json 删除后同步清理本工具生成的隔离副本', (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const srcHome = path.join(root, 'src-xdg');
  const stateDir = path.join(root, 'state');
  const srcAuth = path.join(srcHome, 'opencode', 'auth.json');
  fs.mkdirSync(path.dirname(srcAuth), { recursive: true });
  fs.writeFileSync(srcAuth, JSON.stringify({ token: 'secret-placeholder' }));

  const env = { AGENT_LEAD_OPENCODE_ISOLATE_DATA: '1', XDG_DATA_HOME: srcHome };
  const first = prepareOpenCodeIsolationEnv({ stateDir, env });
  const dstAuth = path.join(first.dataHome, 'opencode', 'auth.json');
  assert.equal(first.authSynced, true);
  assert.equal(fs.existsSync(dstAuth), true);

  fs.unlinkSync(srcAuth);
  const second = prepareOpenCodeIsolationEnv({ stateDir, env });
  assert.equal(second.authSynced, true);
  assert.equal(fs.existsSync(dstAuth), false, '源凭据删除后隔离副本应被撤销');
});

test('D15: resolveStateDir 将相对路径锚定到包根目录而非 process.cwd()', () => {
  const expected = path.resolve(repoRoot, 'my-shared-state');
  const actual = resolveStateDir({ AGENT_LEAD_STATE_DIR: 'my-shared-state' });
  assert.equal(actual, expected);
});

test('D17: StateStore.readTerminalEvent 可恢复 unknown_stop 终态日志', (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new StateStore(root);
  store.appendTaskEvent('task-beef01', {
    type: 'task_end',
    taskId: 'task-beef01',
    sessionId: 'sess-u',
    status: 'unknown_stop',
    error: 'unexpected',
  });
  const recovered = store.readTerminalEvent('task-beef01');
  assert.equal(recovered?.status, 'unknown_stop');
  assert.equal(recovered?.resultMissing, true);
});

test('D18: 新建会话任务完成后锁与槽位元数据已回填真实 sessionId', async (t) => {
  const root = tempDir();
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd);
  let releasePrompt;
  const orch = new DeepSeekOrchestrator({
    stateDir: path.join(root, 'state'),
    executor: 'codex',
    clientFactory: () => ({
      initialized: true,
      isAlive: () => true,
      getChildPid: () => process.pid,
      async start() {},
      async stop() { return { stopped: true }; },
      async request(method) {
        if (method === 'session/new') return { sessionId: 'sess-bound-1' };
        if (method === 'session/prompt') {
          await new Promise((r) => { releasePrompt = r; });
          return { stopReason: 'stop' };
        }
        return {};
      },
    }),
  });
  t.after(async () => {
    await orch.shutdown().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  const task = await orch.runTask({ cwd, prompt: 'bind session', waitSeconds: 0 });
  for (let i = 0; i < 50 && !releasePrompt; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(orch.locks.listActiveLocks()[0]?.sessionId, 'sess-bound-1');
  assert.equal(orch.gate.listActiveSlots()[0]?.sessionId, 'sess-bound-1');
  releasePrompt();
  await orch.waitTask({ taskId: task.taskId, waitSeconds: 5 });
});
