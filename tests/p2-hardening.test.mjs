import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DeepSeekOrchestrator } from '../src/orchestrator.mjs';
import { WorktreeManager } from '../src/worktree-manager.mjs';
import { WorkspaceLockManager } from '../src/workspace-lock.mjs';

function temp(t, beforeRemove) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lead-p2-')));
  t.after(async () => {
    await beforeRemove?.();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** 用独立的临时仓库验证真实 Git 注册、注销与分支状态。 */
function fixture(t) {
  const dir = temp(t);
  const cwd = path.join(dir, 'repo');
  fs.mkdirSync(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  git('init', '-b', 'main');
  execFileSync('git', ['fast-import', '--quiet'], { cwd, windowsHide: true,
    input: 'commit refs/heads/main\ncommitter Test <test@example.org> 1700000000 +0000\ndata 4\nbase\n\ndone\n' });
  const manager = new WorktreeManager(path.join(dir, 'worktrees'));
  const meta = manager.create({ taskId: 'task-a01', cwd, executor: 'codex' });
  return { manager, meta, cwd, git };
}

test('P2-01 状态查询超时后拒绝派发、巡检和强制清理', t => {
  const { manager, meta, cwd } = fixture(t);
  const runner = (args, raw) => {
    if (args.includes('status')) throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
    return manager._runGit(args, raw);
  };
  const limited = new WorktreeManager(manager.worktreesDir, manager.locks, runner);
  assert.throws(() => limited.inspectRepoStatus(cwd), /超时/);
  assert.match(limited.inspect(meta).error, /超时/);
  assert.throws(() => limited.cleanup({ taskId: meta.taskId, force: true }), /超时/);
  assert.ok(fs.existsSync(meta.worktreeRoot) && manager.get(meta.taskId));

  // 验证普通命令默认 60s、重型 worktree add/remove 默认 180s，且支持环境变量覆盖
  const seen = [];
  const spy = (args, _raw, opts) => {
    seen.push({ args, timeout: opts.timeout });
    return '';
  };
  const inspected = new WorktreeManager(manager.worktreesDir, manager.locks, spy);
  const prevEnv = process.env.AGENT_LEAD_GIT_TIMEOUT_MS;
  delete process.env.AGENT_LEAD_GIT_TIMEOUT_MS;
  try {
    inspected._runGit(['status']);
    inspected._runGit(['worktree', 'add', 'x', 'HEAD']);
    inspected._runGit(['worktree', 'remove', 'x']);
    assert.deepEqual(seen.map((s) => s.timeout), [60_000, 180_000, 180_000]);

    process.env.AGENT_LEAD_GIT_TIMEOUT_MS = '90000';
    inspected._runGit(['status']);
    inspected._runGit(['worktree', 'remove', 'x']);
    assert.deepEqual(seen.slice(-2).map((s) => s.timeout), [90_000, 180_000]);
  } finally {
    if (prevEnv === undefined) delete process.env.AGENT_LEAD_GIT_TIMEOUT_MS;
    else process.env.AGENT_LEAD_GIT_TIMEOUT_MS = prevEnv;
  }
});

test('P2-02 实例标识在进程内稳定，旧锁仍参与互斥', t => {
  const dir = temp(t);
  const locks = new WorkspaceLockManager(path.join(dir, 'locks'));
  const first = locks.acquire({ taskId: 'a', cwd: dir, mode: 'read' });
  const second = locks.acquire({ taskId: 'b', cwd: dir, mode: 'read' });
  const record = JSON.parse(fs.readFileSync(first.lockFile));
  assert.match(record.instanceId, /^[a-f0-9-]{36}$/);
  assert.equal(record.instanceId, second.instanceId);
  delete record.instanceId;
  fs.writeFileSync(first.lockFile, JSON.stringify(record));
  locks.release('b');
  assert.throws(() => new WorkspaceLockManager(locks.lockDir).acquire({ taskId: 'c', cwd: dir }), /WORKSPACE_BUSY/);
  locks.releaseAll();
});

test('P2-03 巡检期间发布的新终态不会被迟到的旧记录覆盖', t => {
  const { manager, meta } = fixture(t);
  const other = new WorktreeManager(manager.worktreesDir);
  const task = (taskId, offset) => ({ taskId, worktree: { ...meta }, status: 'completed',
    finishedAt: new Date(Date.now() + offset).toISOString() });
  const old = task('task-b', 1000);
  const recent = task('task-c', 5000);
  other.inspect = () => ({ changedFiles: ['new'], changedFilesCount: 1 });
  manager.inspect = () => {
    other.recordUsage(recent, '新结果');
    return { changedFiles: [], changedFilesCount: 0 };
  };
  manager.recordUsage(old, '旧结果');
  manager.recordUsage({ ...old, status: 'running', startedAt: old.finishedAt });
  const m = manager.get(meta.taskId);
  assert.equal(m.lastTaskId, recent.taskId);
  assert.equal(m.lastUsedAt, recent.finishedAt);
  assert.equal(m.summary, '新结果');
  assert.deepEqual(m.changedFiles, ['new']);
  other.recordUsage({ ...old, status: 'running', startedAt: task('task-b', 9000).finishedAt });
  other.recordUsage(old, '终态');
  assert.equal(manager.get(meta.taskId).lastTaskStatus, 'completed');
});

test('P2-04 已注销且目录缺失时安全收尾，保留过期、锁与审计检查', t => {
  const { manager, meta, git } = fixture(t);
  const { taskId, worktreeRoot, branch } = meta;
  manager.locks.acquire({ taskId: 'holder', cwd: worktreeRoot });
  git('worktree', 'remove', worktreeRoot);
  assert.throws(() => manager.cleanup({ taskId }), /WORKSPACE_BUSY/);
  manager.locks.release('holder');
  assert.throws(() => manager.cleanup({ taskId, expiredOnly: true }), /NOT_EXPIRED/);
  const file = path.join(manager.worktreesDir, taskId + '.meta.json');
  fs.writeFileSync(file, JSON.stringify({ ...meta, pinned: true }));
  assert.throws(() => manager.cleanup({ taskId, force: true }), /PINNED/);
  fs.writeFileSync(file, JSON.stringify(meta));
  assert.equal(manager.cleanup({ taskId, dryRun: true }).recoveredFromPartialCleanup, true);
  assert.ok(manager.get(taskId));
  const result = manager.cleanup({ taskId, deleteBranch: true });
  assert.equal(result.recoveredFromPartialCleanup, true);
  assert.equal(result.branchDeleted, true);
  assert.equal(git('branch', '--list', branch), '');
  assert.equal(manager.get(taskId), null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(manager.worktreesDir, 'cleanup.jsonl'))).recoveredFromPartialCleanup, true);
});

test('P2-04 仍注册或非空时拒绝恢复，注销且为空时允许恢复', t => {
  const { manager, meta, git } = fixture(t);
  const { taskId, worktreeRoot } = meta;
  fs.rmSync(worktreeRoot, { recursive: true });
  assert.throws(() => manager.cleanup({ taskId }), /PATH_MISMATCH/);
  git('worktree', 'prune', '--expire', 'now');
  fs.mkdirSync(worktreeRoot);
  const file = path.join(worktreeRoot, 'keep');
  fs.writeFileSync(file, 'keep');
  assert.throws(() => manager.cleanup({ taskId, force: true }));
  assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
  fs.unlinkSync(file);
  assert.equal(manager.cleanup({ taskId }).recoveredFromPartialCleanup, true);
  assert.ok(!fs.existsSync(worktreeRoot));
});

function orchestrator(t, clientFactory) {
  const stateDir = temp(t, () => orch.shutdown());
  const orch = new DeepSeekOrchestrator({ stateDir, clientFactory });
  return orch;
}

test('P2-05 远端超时、拒绝和进程退出分别报告，本地均安全释放', async t => {
  const orch = orchestrator(t);
  for (const [code, state] of [['ACP_REQUEST_TIMEOUT', 'unknown'], ['DENIED', 'error'], [null, null]]) {
    const sessionId = 'session-test';
    const client = { isAlive: () => Boolean(code), async request() { throw Object.assign(new Error('关闭失败'), { code }); } };
    const session = { sessionId, activeInProcess: true, client };
    orch.sessions.set(sessionId, session);
    assert.deepEqual(await orch.closeSession(sessionId), { sessionId, closed: true, remoteClosed: !code,
      ...(code ? { remoteState: state, remoteError: '关闭失败' } : {}) });
    assert.equal(session.activeInProcess, false);
    assert.equal(orch.sessions.size, 0);
    assert.equal(orch.pendingSessions.size, 0);
  }
});

function cli(dir, ...args) {
  return execFileSync(process.execPath, ['src/ctl.mjs', '--dsh', ...args], { timeout: 5000, encoding: 'utf8',
    windowsHide: true, env: { ...process.env, AGENT_LEAD_STATE_DIR: dir } });
}

test('P2-06 正式结果优先于运行中快照，跨进程等待、监控与取消一致', async t => {
  const orch = orchestrator(t);
  const taskId = 'task-abc';
  const result = { taskId, executor: 'dsh', status: 'completed' };
  orch.store.writeSnapshot({ tasks: [{ ...result, status: 'running' }] });
  orch.store.writeResult(taskId, result);
  assert.equal(orch.store.readTaskRecord(taskId).status, 'completed');
  assert.equal((await orch.waitTask({ taskId, waitSeconds: 0 })).status, 'completed');
  assert.match(cli(orch.stateDir, 'watch', taskId), /状态=completed/);
  assert.equal(JSON.parse(cli(orch.stateDir, 'cancel', taskId, '--json')).file, null);
});

test('P2-06 读取终态日志后再次确认刚发布的正式结果', t => {
  const { store } = orchestrator(t);
  const taskId = 'task-abc';
  const event = { taskId, sessionId: 's', type: 'task_end', status: 'completed', executor: 'dsh' };
  store.appendTaskEvent(taskId, event);
  assert.equal(store.readTaskRecord(taskId).resultMissing, true);
  assert.equal(store.readTaskRecord(taskId, t => t.executor === 'opencode'), null);
  const read = store.readTerminalEvent.bind(store);
  t.mock.method(store, 'readTerminalEvent', id => {
    store.writeResult(id, { ...event, responseText: '完整答复' });
    return read(id);
  });
  assert.equal(store.readTaskRecord(taskId).responseText, '完整答复');
});

test('P2-07 长任务输出保留首尾，工具窗口有界，日志仍可逐行读取', async t => {
  const orch = orchestrator(t, hooks => ({
    isAlive: () => true, initialized: true, async start() {}, async stop() {},
    async request(method, { sessionId }) {
      if (method === 'session/new') return { sessionId: 'test', configOptions: [] };
      if (method !== 'session/prompt') return {};
      const send = update => hooks.onSessionUpdate({ sessionId, update });
      for (let i = 0; i < 510; i++) send({ sessionUpdate: 'tool_call', title: 'tool-' + i });
      for (const sessionUpdate of ['agent_message_chunk', 'agent_final_message']) {
        send({ sessionUpdate, content: { type: 'text', text: '开头' + 'x'.repeat(310000) + '中段' + 'y'.repeat(310000) + '末尾' } });
      }
      return { stopReason: 'end_turn' };
    },
  }));
  const result = await orch.runTask({ cwd: orch.stateDir, prompt: '验证', waitSeconds: 5 });
  const task = orch.tasks.get(result.taskId);
  assert.equal(task.responseBufferTruncated, true);
  assert.ok(task.assistantChunks.join('').length + task.finalAssistantChunks.join('\n\n').length <= 512000);
  assert.match(result.responseText, /^开头.*末尾$/s);
  assert.equal(result.toolCallSummary.total, 510);
  assert.equal(task.toolCalls.size, 500);
  assert.equal(task.toolOrder.length, 500);
  assert.equal(task.toolOrder.at(-1), 'call-510');
  assert.match(fs.readFileSync(task.logPath, 'utf8'), /中段/);
  const log = cli(orch.stateDir, 'log', result.taskId);
  assert.match(log, /tool-509/);
  assert.match(log, /dsh:final.*开头/);
  assert.match(log, /task_end/);
});

test('P2-07 持久化持续失败时只保留最近五十个终态任务', async t => {
  const orch = orchestrator(t, () => ({
    isAlive: () => true, initialized: true, async start() {}, async stop() {},
    async request(method) {
      if (method === 'session/new') return { sessionId: 'test', configOptions: [] };
      return { stopReason: 'end_turn' };
    },
  }));
  t.mock.method(orch.store, 'writeResult', () => { throw new Error('磁盘已满'); });
  t.mock.method(console, 'error', () => {});
  let first;
  for (let i = 0; i < 51; i++) {
    const result = await orch.runTask({ ...(i ? { sessionId: 'test' } : { cwd: orch.stateDir }), prompt: '测试', waitSeconds: 2 });
    first ??= result.taskId;
    assert.equal(orch.tasks.get(result.taskId).resultPersisted, false);
  }
  assert.equal(orch.tasks.size, 50);
  assert.equal(orch.tasks.has(first), false);
});

test('P2-08 首装、失败回滚和更新均不留临时目录，拒绝非托管目录与联接', t => {
  const dir = temp(t);
  const plugins = path.join(dir, 'plugins');
  const target = path.join(plugins, 'agent-lead-mcp');
  const install = (...args) => spawnSync(process.execPath, [...(args[0] === '--import' ? args.splice(0, 2) : []),
    'scripts/install-plugin.mjs', '--gemini-config', dir, ...args], { encoding: 'utf8', windowsHide: true });
  const config = () => JSON.parse(fs.readFileSync(path.join(target, 'mcp_config.json'))).mcpServers;
  assert.equal(install().status, 0);
  assert.ok(config()['agent-lead']);
  const inject = "import fs from 'node:fs';const rename=fs.renameSync;fs.renameSync=(a,b)=>{if(a.includes('.staging-'))throw Error('switch failed');rename(a,b)}";
  const failed = install('--import', 'data:text/javascript,' + encodeURIComponent(inject), '--force', '--server-name', 'updated');
  assert.match(failed.stderr, /switch failed/);
  assert.ok(config()['agent-lead']);
  assert.deepEqual(fs.readdirSync(plugins), ['agent-lead-mcp']);
  assert.equal(install('--force', '--server-name', 'updated').status, 0);
  assert.equal(config().updated.env.AGENT_LEAD_ACP, 'none');
  assert.deepEqual(fs.readdirSync(plugins), ['agent-lead-mcp']);
  fs.mkdirSync(path.join(plugins, 'unknown'));
  assert.match(install('--force', '--plugin-name', 'unknown').stderr, /非托管/);
  fs.symlinkSync(target, path.join(plugins, 'linked'), 'junction');
  assert.match(install('--force', '--plugin-name', 'linked').stderr, /符号链接|目录联接/);
});
