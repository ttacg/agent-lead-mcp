import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { DshAcpClient } from '../src/acp-client.mjs';
import { StateStore } from '../src/state-store.mjs';
import { withSqliteGate } from '../src/workspace-lock.mjs';
import { WorktreeManager } from '../src/worktree-manager.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverScript = path.resolve(__dirname, '..', 'src', 'mcp-server.mjs');
const ctlScript = path.resolve(__dirname, '..', 'src', 'ctl.mjs');

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'audit-batch2-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n');
  git('add', '.');
  git('commit', '-m', 'init');
}

function startMcp(t, stateDir, extraEnv = {}) {
  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(AGENT_LEAD_|GEMINI_|DSH_)/.test(k)),
  );
  const child = spawn(process.execPath, [serverScript], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...cleanEnv, AGENT_LEAD_STATE_DIR: stateDir, AGENT_LEAD_ACP: 'none', ...extraEnv },
  });
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const waiters = new Map();
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    const w = waiters.get(msg.id);
    if (w) { waiters.delete(msg.id); w(msg); }
  });
  let id = 1;
  const call = (name, args = {}) => new Promise((resolve) => {
    const reqId = id++;
    waiters.set(reqId, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: reqId, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  });
  t.after(async () => {
    child.stdin.end();
    await new Promise((resolve) => child.once('exit', resolve));
  });
  return call;
}

test('外部#1 + D13: orch_lease 释放兼容 Windows 大小写/目录消失；MCP Schema 校验拦截非法参数', async (t) => {
  const root = tempDir(t);
  const stateDir = path.join(root, 'state');
  const targetDir = path.join(root, 'MyRepo');
  fs.mkdirSync(targetDir);
  const call = startMcp(t, stateDir);

  // acquire -> release 大小写差异
  const acq1 = await call('orch_lease', { action: 'acquire', cwd: targetDir, mode: 'write' });
  assert.equal(acq1.result.isError, false);
  const lease1 = JSON.parse(acq1.result.content[0].text).lease_id;
  const altCase = process.platform === 'win32' ? targetDir.toLowerCase() : targetDir;
  const rel1 = await call('orch_lease', { action: 'release', cwd: altCase, lease_id: lease1 });
  assert.equal(rel1.result.isError, false);
  assert.equal(JSON.parse(rel1.result.content[0].text).released, true);

  // acquire -> 目录被删除后仅凭 lease_id 释放
  const acq2 = await call('orch_lease', { action: 'acquire', cwd: targetDir, mode: 'write' });
  const lease2 = JSON.parse(acq2.result.content[0].text).lease_id;
  fs.rmSync(targetDir, { recursive: true, force: true });
  const rel2 = await call('orch_lease', { action: 'release', lease_id: lease2 });
  assert.equal(rel2.result.isError, false);
  assert.equal(JSON.parse(rel2.result.content[0].text).released, true);

  // D13: 非法类型应在副作用前被拒绝
  const badEffort = await call('codex_task_run', { cwd: root, prompt: 'hi', reasoning_effort: 123 });
  assert.equal(badEffort.result.isError, true);
  assert.match(badEffort.result.content[0].text, /reasoning_effort 必须为字符串/);

  const badTitle = await call('codex_task_run', { cwd: root, prompt: 'hi', title: { bad: true } });
  assert.equal(badTitle.result.isError, true);
  assert.match(badTitle.result.content[0].text, /title 必须为字符串/);

  const badReason = await call('codex_task_control', { action: 'cancel', task_id: 'task-1', reason: 999 });
  assert.equal(badReason.result.isError, true);
  assert.match(badReason.result.content[0].text, /reason 必须为字符串/);

  const badTaskItem = await call('orch_tasks_wait', { tasks: [{ task_id: 42 }] });
  assert.equal(badTaskItem.result.isError, true);
  assert.match(badTaskItem.result.content[0].text, /task_id 必须为字符串/);
});

test('外部#2: 多实例快照聚合保留最新 session 并按 executor 隔离', (t) => {
  const root = tempDir(t);
  const store = new StateStore(root);
  fs.writeFileSync(path.join(store.instancesDir, 'new.json'), JSON.stringify({
    pid: process.pid,
    instanceId: 'inst-new',
    executor: 'opencode',
    updatedAt: '2027-01-02T12:05:00.000Z',
    sessions: [{ sessionId: 'shared-sid', activeTaskId: 'task-new' }],
    tasks: [],
  }));
  fs.writeFileSync(path.join(store.instancesDir, 'old.json'), JSON.stringify({
    pid: process.pid,
    instanceId: 'inst-old',
    executor: 'opencode',
    updatedAt: '2027-01-02T12:01:00.000Z',
    sessions: [{ sessionId: 'shared-sid', activeTaskId: null }],
    tasks: [],
  }));
  fs.writeFileSync(path.join(store.instancesDir, 'dsh.json'), JSON.stringify({
    pid: process.pid,
    instanceId: 'inst-dsh',
    executor: 'dsh',
    updatedAt: '2027-01-02T12:00:00.000Z',
    sessions: [{ sessionId: 'shared-sid', activeTaskId: 'task-dsh' }],
    tasks: [],
  }));

  const agg = store.readSnapshot();
  const oc = agg.sessions.find((s) => s.executor === 'opencode' && s.sessionId === 'shared-sid');
  const dsh = agg.sessions.find((s) => s.executor === 'dsh' && s.sessionId === 'shared-sid');
  assert.equal(oc?.activeTaskId, 'task-new');
  assert.equal(dsh?.activeTaskId, 'task-dsh');
});

test('外部#3: withSqliteGate 支持自定义 timeoutMs', (t) => {
  const root = tempDir(t);
  const dbFile = path.join(root, 'gate.sqlite');
  let ran = false;
  const res = withSqliteGate(dbFile, () => { ran = true; return 42; }, { timeoutMs: 2500 });
  assert.equal(ran, true);
  assert.equal(res, 42);
});

test('外部#6B + R01: #active 对损坏快照保守拒绝，仓库锁使用 git common dir', (t) => {
  const root = tempDir(t);
  const repo = path.join(root, 'repo');
  const linked = path.join(root, 'linked');
  initRepo(repo);
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'feat', linked], { stdio: 'ignore' });

  const stateDir = path.join(root, 'state');
  const wtDir = path.join(stateDir, 'worktrees');
  const manager = new WorktreeManager(wtDir);
  const meta = manager.create({ taskId: 'task-ab01', cwd: linked, executor: 'codex' });
  assert.ok(fs.existsSync(meta.worktreeRoot));

  // 确认损坏的实例快照不会放行 cleanup
  const instDir = path.join(stateDir, 'instances');
  fs.mkdirSync(instDir, { recursive: true });
  const badInst = path.join(instDir, 'broken.json');
  fs.writeFileSync(badInst, '{not valid json');
  const review = manager.list({ inspect: true }).find((w) => w.worktreeId === 'task-ab01');
  assert.equal(review.cleanupEligible, false);
  assert.ok(review.protectionReasons.includes('INSPECTION_FAILED'));

  fs.unlinkSync(badInst);
  const cleanReview = manager.list({ inspect: true }).find((w) => w.worktreeId === 'task-ab01');
  assert.equal(cleanReview.cleanupEligible, true);

  // 验证 R01：主仓与 linked worktree 解析到同一 git common dir
  const mainCommon = fs.realpathSync.native(execFileSync('git', ['-C', repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim());
  const linkedCommon = fs.realpathSync.native(execFileSync('git', ['-C', linked, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim());
  assert.equal(mainCommon, linkedCommon);
  assert.ok(manager.cleanup({ taskId: 'task-ab01', deleteBranch: true }).worktreeRemoved);
});

test('D10 + D11 (真实子进程): stdout 输出 null 与大量错误行时 ACP 不崩溃且缓冲上限为 200', { timeout: 10000 }, async (t) => {
  const acpScript = `
    const readline = require('node:readline');
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
        process.stdout.write('null\\n');
        process.stdout.write('[]\\n');
        for (let i = 0; i < 250; i++) {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { i } }) + '\\n');
        }
        process.stderr.write('e'.repeat(3000) + '\\n');
      }
    });
    setInterval(() => {}, 10000);
  `;
  const client = new DshAcpClient({
    executable: process.execPath,
    args: ['-e', acpScript],
    onSessionUpdate: () => { throw new Error('boom'); },
  });
  t.after(() => client.stop(200).catch(() => {}));
  await client.start();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(client.isAlive(), true);
  assert.ok(client.stderrRing.length <= 200, `stderrRing 长度应 <= 200，实际 ${client.stderrRing.length}`);
  assert.ok(client.stderrRing.every((s) => s.length <= 2020), '单行应被截断');
});

test('D14: ctl.mjs 在 ACP=none 时默认选择 codex 且拒绝跨执行器读取日志', (t) => {
  const root = tempDir(t);
  const stateDir = path.join(root, 'state');
  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(AGENT_LEAD_|GEMINI_|DSH_)/.test(k)),
  );
  const env = { ...cleanEnv, AGENT_LEAD_STATE_DIR: stateDir, AGENT_LEAD_ACP: 'none' };

  const codexStore = new StateStore(path.join(stateDir, 'codex'));
  codexStore.writeSnapshot({
    executor: 'codex',
    acpAlive: false,
    sessions: [{ sessionId: 'c-1', executor: 'codex' }],
    tasks: [{ taskId: 'task-c1', executor: 'codex', status: 'completed', durationSeconds: 1, toolCallCount: 0, cwd: root, promptPreview: 'codex job', startedAt: '2027-01-02T00:00:00.000Z' }],
  });
  const statusOut = execFileSync(process.execPath, [ctlScript, 'status'], { env, encoding: 'utf8', windowsHide: true });
  assert.match(statusOut, /=== codex 执行状态/);
  assert.match(statusOut, /task-c1/);

  // 根状态目录写入 OpenCode 任务日志，显式 --dsh 读取应被拒绝
  const rootStore = new StateStore(stateDir);
  rootStore.appendTaskEvent('task-cd02', { type: 'task_start', executor: 'opencode', sessionId: 'oc-s1', prompt: 'hi' });
  rootStore.writeResult('task-cd02', { taskId: 'task-cd02', executor: 'opencode', sessionId: 'oc-s1', status: 'completed' });
  assert.throws(
    () => execFileSync(process.execPath, [ctlScript, '--dsh', 'log', 'task-cd02'], { env, encoding: 'utf8', windowsHide: true, stdio: 'pipe' }),
    (err) => /归属执行器 opencode/.test(err.stderr || ''),
  );
});
