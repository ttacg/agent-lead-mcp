import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DeepSeekOrchestrator } from '../src/orchestrator.mjs';
import { WorktreeManager } from '../src/worktree-manager.mjs';
import { buildEffectivePrompt } from '../src/context-files.mjs';

function temporary(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lead-multi-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

// 只替换进程内的执行器协议，保留真实 MCP、编排、落盘、Git 和跨进程门禁。
test('四窗口共享状态、槽位、会话和租约，同仓并发建树与凭据初始化', { timeout: 90000 }, async t => {
  const children = [];
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lead-windows-')));
  t.after(async () => {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode) return;
      const exited = once(child, 'exit');
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 5000);
      try { await exited; } finally { clearTimeout(timer); }
    }));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const state = path.join(root, 'state');
  const source = path.join(root, 'source');
  fs.mkdirSync(path.join(source, 'opencode'), { recursive: true });
  const db = new DatabaseSync(path.join(source, 'opencode', 'opencode.db'));
  db.exec("CREATE TABLE credential(integration_id TEXT PRIMARY KEY, value TEXT); INSERT INTO credential VALUES ('mock','fixture-only')");
  db.close();
  const auth = path.join(root, 'auth.cjs');
  fs.writeFileSync(auth, `
    const fs = require('node:fs'), path = require('node:path');
    if (path.basename(process.argv[1]) === 'auth') {
      const db = new (require('node:sqlite').DatabaseSync)(path.join(process.env.XDG_DATA_HOME, 'opencode', 'opencode.db'));
      if (process.argv[2] === 'export') fs.writeSync(1, JSON.stringify(db.prepare('SELECT * FROM credential').get()));
      else {
        const row = JSON.parse(fs.readFileSync(0, 'utf8'));
        db.exec('CREATE TABLE credential(integration_id TEXT PRIMARY KEY, value TEXT)');
        db.prepare('INSERT INTO credential VALUES (?, ?)').run(row.integration_id, row.value);
        fs.appendFileSync(process.env.IMPORT_LOG, '1');
      }
      db.close();
      process.exit(0);
    }
  `);
  const preload = `
    import '${new URL('./mock-app-server.mjs', import.meta.url)}';
    import { DshAcpClient } from '${new URL('../src/acp-client.mjs', import.meta.url)}';
    import { CodexClient } from '${new URL('../src/codex-client.mjs', import.meta.url)}';
    import { randomUUID } from 'node:crypto';
    import { setTimeout as delay } from 'node:timers/promises';
    CodexClient.prototype.start = function() { return this.rpc.start(); };
    const original = DshAcpClient.prototype.request;
    DshAcpClient.prototype.request = async function(method, params) {
      if (method === 'session/new') return { sessionId: randomUUID() };
      if (method === 'session/close') return {};
      if (method === 'session/prompt') { await delay(150); return { stopReason: 'end_turn' }; }
      return original.call(this, method, params);
    };
  `;
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(AGENT_LEAD_|GEMINI_|DSH_)/.test(k))),
    AGENT_LEAD_STATE_DIR: state, AGENT_LEAD_ACP: 'opencode', AGENT_LEAD_MAX_CONCURRENT_TASKS: '2',
    AGENT_LEAD_OPENCODE_BIN: process.execPath, AGENT_LEAD_CODEX_EPHEMERAL: '0',
    XDG_DATA_HOME: source, IMPORT_LOG: path.join(root, 'imports'),
    NODE_OPTIONS: '--require="' + auth.replaceAll('\\', '/') + '"',
  };
  const projects = Array.from({ length: 4 }, (_, i) => {
    const cwd = path.join(root, 'project-' + i);
    fs.mkdirSync(cwd);
    return cwd;
  });
  const windows = projects.map(() => {
    const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), 'src/mcp-server.mjs'],
      { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    children.push(child);
    let seq = 0, stderr = '';
    const pending = new Map();
    child.stderr.on('data', buf => { stderr += buf; });
    readline.createInterface({ input: child.stdout }).on('line', line => {
      const { id, result } = JSON.parse(line);
      pending.get(id).resolve(result);
      pending.delete(id);
    });
    child.on('exit', () => {
      for (const request of pending.values()) request.reject(new Error('MCP 提前退出'));
    });
    return async (name, args = {}, expectedError) => {
      const id = ++seq;
      const promise = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
      const result = await promise;
      assert.ok(!stderr.includes('fixture-only') && !result.content[0].text.includes('fixture-only'));
      const data = JSON.parse(result.content[0].text);
      assert.equal(result.isError, Boolean(expectedError), data.error);
      if (expectedError) assert.equal(data.code, expectedError);
      return data;
    };
  });
  const [a, b, c, d] = windows;
  const cwd = projects[0];
  const session = await a('codex_session', { action: 'open', cwd });
  const thread = path.join(state, 'codex', 'threads', session.sessionId + '.json');
  const open = sandbox => a('codex_session', { action: 'open', cwd, session_id: session.sessionId, sandbox });
  await open('read-only');
  assert.equal(JSON.parse(fs.readFileSync(thread)).sandbox, 'read-only');
  await open('workspace-write');
  assert.equal(JSON.parse(fs.readFileSync(thread)).sandbox, 'read-only');
  await a('codex_session', { action: 'close', session_id: session.sessionId });
  const cli = (...args) => spawnSync(process.execPath, ['src/ctl.mjs', ...args, '--json'], { env, encoding: 'utf8', windowsHide: true });
  const run = (dir, prompt) => ({ cwd: dir, prompt, wait_seconds: 0 });
  const held = await Promise.all([a, b].map((w, i) => w('codex_task_run', run(projects[i], 'hold-' + i))));
  const report = JSON.parse(cli('status', '--all').stdout);
  assert.equal(report.activeInstances.length, 8);
  assert.equal(report.activeInstances.filter(i => i.executor === 'codex').length, 4);
  assert.equal(report.runningTasks.length, 2);
  assert.equal(report.concurrencySlots.length, 2);
  const cancel = cli('cancel');
  assert.equal(cancel.status, 1);
  assert.deepEqual(JSON.parse(cancel.stdout).tasks.map(t => t.taskId).sort(), held.map(t => t.taskId).sort());
  await c('codex_session', { action: 'open', cwd, session_id: held[0].sessionId }, 'SESSION_BUSY');
  await d('opencode_task_run', run(projects[3], 'full'), 'CONCURRENCY_LIMIT_REACHED');
  const waiting = [c, d].map((w, i) => w('opencode_task_run', {
    cwd: projects[i + 2], prompt: 'queued', wait_for_lock_seconds: 20,
  }));
  await delay(150);
  assert.equal((await a('orch_status')).concurrencySlots.length, 2);
  await Promise.all(held.map((task, i) => windows[i]('codex_task_control', {
    action: 'steer', session_id: task.sessionId, prompt: 'finish',
  })));
  const tasks = [...held, ...await Promise.all(waiting)];
  const finished = await d('orch_tasks_wait', { tasks: tasks.map(t => ({ task_id: t.taskId })), mode: 'all', wait_seconds: 10 });
  assert.deepEqual(finished.tasks.map(t => t.status), Array(4).fill('completed'));
  for (const w of windows) {
    const status = await w('orch_status');
    assert.equal(status.concurrencySlots.length, 0);
    assert.deepEqual([...status.codex.recentTasks, ...status.opencode.recentTasks].map(t => t.status), Array(4).fill('completed'));
  }
  assert.equal(fs.readFileSync(env.IMPORT_LOG, 'utf8'), '1');
  const lease = await a('orch_lease', { action: 'acquire', cwd, label: '合并' });
  for (const executor of ['codex', 'opencode']) await b(executor + '_task_run', run(cwd, 'busy'), 'WORKSPACE_BUSY');
  assert.equal((await c('orch_lease', { action: 'list', cwd }))[0].label, '合并');
  await a('orch_lease', { action: 'release', cwd, lease_id: lease.lease_id });
  const desktop = await c('orch_lease', { action: 'acquire', scope: 'desktop' });
  await b('codex_task_run', { ...run(cwd, 'busy'), desktop: true }, 'DESKTOP_BUSY');
  await c('orch_lease', { action: 'release', scope: 'desktop', lease_id: desktop.lease_id });

  const git = (...args) => execFileSync('git', ['-C', cwd, ...args], { windowsHide: true });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'base');
  const trees = await Promise.all(windows.map(w => w('opencode_task_run', {
    cwd, prompt: 'parallel', isolation: 'worktree', wait_for_lock_seconds: 40,
  })));
  assert.equal(new Set(trees.map(t => t.worktree.branch)).size, 4);
  for (const task of trees) {
    assert.equal(task.status, 'completed');
    assert.equal(task.worktree.state, 'clean');
  }
  const seen = (await b('orch_status')).opencode.recentTasks;
  assert.ok(trees.every(task => seen.some(t => t.taskId === task.taskId && t.status === 'completed')));
});

test('脏基线无文件仍警告，按目录列举跳过不相关仓库的 Git 巡检', async t => {
  assert.match(buildEffectivePrompt('做任务', [], { dirtyBaseAllowed: true, baseCommit: 'abc123' }), /abc123.*不包含主目录未提交/);
  const root = temporary(t);
  const manager = new WorktreeManager(path.join(root, 'trees'));
  const id = 'task-aa';
  const meta = { taskId: id, worktreeRoot: path.join(manager.worktreesDir, id), repoRoot: root,
    baseCwd: root, effectiveCwd: path.join(manager.worktreesDir, id), executor: 'codex', kept: true };
  fs.mkdirSync(meta.worktreeRoot);
  fs.writeFileSync(meta.worktreeRoot + '.meta.json', JSON.stringify(meta));
  let calls = 0;
  manager._runGit = manager._runGitAsync = () => { calls++; throw new Error('模拟巡检'); };
  const query = { cwd: path.dirname(root), inspect: true };
  assert.deepEqual(manager.list(query), []);
  assert.deepEqual(await manager.listAsync(query), []);
  assert.equal(calls, 0);
  manager.list({ cwd: root, inspect: true });
  await manager.listAsync({ cwd: root, inspect: true });
  assert.equal(calls, 2);
});

test('未知终态、启动期间原件变化与专属进程未停稳', async t => {
  const root = temporary(t);
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd);
  const file = path.join(cwd, 'spec');
  let prompts = 0;
  const orch = new DeepSeekOrchestrator({ stateDir: path.join(root, 'state'), executor: 'codex',
    clientFactory: ({ desktop }) => ({
      initialized: true, isAlive: () => true, getChildPid: () => process.pid,
      async start() {}, async checkIsolation() {}, async stop() { return { stopped: !desktop }; },
      async request(method) {
        if (method === 'session/new') {
          if (fs.existsSync(file)) fs.writeFileSync(file, '变更后');
          return { sessionId: 'session-' + Math.random() };
        }
        if (method === 'session/prompt') { prompts++; return { stopReason: desktop ? 'stop' : 'unexpected' }; }
        return {};
      },
    }),
  });
  t.after(() => clearInterval(orch.cancelPollTimer));
  const unknown = await orch.runTask({ cwd, prompt: '未知' });
  assert.equal(unknown.status, 'unknown_stop');
  assert.match(unknown.error, /unexpected/);
  fs.writeFileSync(file, '原始');
  const changed = await orch.runTask({ cwd, prompt: '检查', contextFiles: ['spec'] });
  assert.equal(changed.status, 'failed');
  assert.match(changed.error, /context_files/);
  assert.equal(prompts, 1);
  const result = await orch.runTask({ cwd, prompt: '专属', desktop: true });
  assert.match(result.finalizeErrors.join(), /stop_unconfirmed/);
  await orch.shutdown();
  assert.ok(orch.store.readSnapshot().warnings.some(w => w.code === 'stop_unconfirmed'));
  assert.ok(orch.getStatusSnapshot().warnings.some(w => w.code === 'stop_unconfirmed'));
  for (const entry of [orch.locks.listActiveLocks()[0], orch.desktopLocks.listActiveLocks()[0], orch.gate.listActiveSlots()[0]]) {
    assert.equal(entry.childPid, process.pid);
    assert.equal(entry.stopUnconfirmed, true);
    assert.equal(entry.promptPreview, '专属');
  }
});

test('共享进程退出未确认时保留运行任务的锁、槽位和持久化告警', async t => {
  const root = temporary(t);
  const orch = new DeepSeekOrchestrator({
    stateDir: path.join(root, 'state'), cancelWaitMs: 10,
    clientFactory: () => ({
      initialized: true, isAlive: () => true, getChildPid: () => process.pid,
      async start() {}, async stop() { return { stopped: false }; }, notify() {},
      async request(method) {
        if (method === 'session/new') return { sessionId: 'shared' };
        if (method === 'session/prompt') return new Promise(() => {});
      },
    }),
  });
  const task = await orch.runTask({ cwd: root, prompt: '检查退出', waitSeconds: 0 });
  const timer = setTimeout(() => {}, 5000);
  try { await orch.shutdown(); } finally { clearTimeout(timer); }
  assert.equal(orch.locks.listActiveLocks()[0].stopUnconfirmed, true);
  assert.equal(orch.gate.listActiveSlots()[0].stopUnconfirmed, true);
  assert.match(orch.store.readResult(task.taskId).finalizeErrors.join(), /stop_unconfirmed/);
  assert.equal(orch.store.readSnapshot().warnings[0].taskId, task.taskId);
});
