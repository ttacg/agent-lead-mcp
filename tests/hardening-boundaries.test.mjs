/** 针对六项核心边界收口的回归测试。 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { publish } from '../src/atomic-json.mjs';
import { resolveContextFiles } from '../src/context-files.mjs';
import { DeepSeekOrchestrator } from '../src/orchestrator.mjs';
import { WorktreeManager } from '../src/worktree-manager.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverScript = path.resolve(__dirname, '..', 'src', 'mcp-server.mjs');

function makeTempDir(t, prefix) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initRepo(repo) {
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  fs.mkdirSync(repo, { recursive: true });
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
  git('add', '.');
  git('commit', '-m', 'init');
  return git;
}

test('1. context-files 纯字节级 CRLF/LF 比对防 U+FFFD 碰撞与特殊字节误判', (t) => {
  const root = makeTempDir(t, 'gdl-bytes-eol-');
  const baseCwd = path.join(root, 'base');
  const effectiveCwd = path.join(root, 'wt');
  fs.mkdirSync(baseCwd, { recursive: true });
  fs.mkdirSync(effectiveCwd, { recursive: true });

  const expectMismatch = (name, bufA, bufB) => {
    fs.writeFileSync(path.join(baseCwd, name), bufA);
    fs.writeFileSync(path.join(effectiveCwd, name), bufB);
    assert.throws(
      () => resolveContextFiles({ baseCwd, effectiveCwd, contextFiles: [name] }),
      { code: 'CONTEXT_FILE_VERSION_MISMATCH' },
      `期望拒绝：${name}`,
    );
  };

  // 不同非法 UTF-8 字节（解码后均为 A\uFFFD\n）必须拒绝
  expectMismatch('invalid-utf8.txt', Buffer.from([0x41, 0xff, 0x0a]), Buffer.from([0x41, 0xfe, 0x0a]));
  // BOM 增删必须拒绝
  expectMismatch('bom.txt', Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0a]), Buffer.from([0x61, 0x0d, 0x0a]));
  // 孤立 CR 不能与 LF 互换
  expectMismatch('lone-cr.txt', Buffer.from([0x61, 0x0d, 0x62, 0x0a]), Buffer.from([0x61, 0x0a, 0x62, 0x0a]));
  // \r\r\n 只能折叠一次为 \r\n，不能与 \n 等价
  expectMismatch('double-cr.txt', Buffer.from([0x61, 0x0d, 0x0d, 0x0a]), Buffer.from([0x61, 0x0a]));
  // \r\r\n 与 \r\n 也不等价
  expectMismatch('double-vs-crlf.txt', Buffer.from([0x61, 0x0d, 0x0d, 0x0a]), Buffer.from([0x61, 0x0d, 0x0a]));

  // GBK 字节仅 CRLF/LF 差异 -> 允许通过并返回工作树摘要
  const gbkLf = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a, 0x4f, 0x4b, 0x0a]);
  const gbkCrlf = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0d, 0x0a, 0x4f, 0x4b, 0x0d, 0x0a]);
  fs.writeFileSync(path.join(baseCwd, 'gbk.txt'), gbkLf);
  fs.writeFileSync(path.join(effectiveCwd, 'gbk.txt'), gbkCrlf);
  const [resolved] = resolveContextFiles({ baseCwd, effectiveCwd, contextFiles: ['gbk.txt'] });
  assert.equal(resolved.bytes, gbkCrlf.length);
  assert.equal(resolved.sha256, createHash('sha256').update(gbkCrlf).digest('hex'));
});

test('2. publish 独占硬链接成功后清理临时文件失败不翻转结果', (t) => {
  const root = makeTempDir(t, 'gdl-publish-');
  const target = path.join(root, 'meta.json');
  const origRmSync = fs.rmSync.bind(fs);
  const mock = t.mock.method(fs, 'rmSync', (p, opts) => {
    if (String(p).includes('meta.json.') && String(p).endsWith('.tmp')) {
      const err = new Error('EBUSY: resource busy or locked');
      err.code = 'EBUSY';
      throw err;
    }
    return origRmSync(p, opts);
  });
  const errors = [];
  const errMock = t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
  try {
    assert.doesNotThrow(() => publish(target, { ok: true }, true));
  } finally {
    mock.mock.restore();
    errMock.mock.restore();
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { ok: true });
  assert.ok(errors.some((line) => line.includes('清理临时文件失败')));

  // 二次独占发布失败时仍抛出原始 EEXIST，不被清理异常覆盖
  const mock2 = t.mock.method(fs, 'rmSync', (p, opts) => {
    if (String(p).endsWith('.tmp')) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    return origRmSync(p, opts);
  });
  try {
    assert.throws(() => publish(target, { ok: false }, true), { code: 'EEXIST' });
  } finally {
    mock2.mock.restore();
  }
});

test('3. worktree 子目录边界校验：未提交子目录创建安全回滚，续接越界链接被拦截', async (t) => {
  const root = makeTempDir(t, 'gdl-wt-bound-');
  const repo = path.join(root, 'repo');
  const outside = path.join(root, 'outside');
  const stateDir = path.join(root, 'state');
  const git = initRepo(repo);
  fs.mkdirSync(outside, { recursive: true });

  const manager = new WorktreeManager(path.join(stateDir, 'worktrees'));

  // 场景 A：主仓存在未提交子目录 -> create 拒绝并安全回滚 worktree 与分支
  const untrackedSub = path.join(repo, 'untracked-sub');
  fs.mkdirSync(untrackedSub, { recursive: true });
  const badId = 'task-b001';
  assert.throws(
    () => manager.create({ taskId: badId, executor: 'codex', cwd: untrackedSub }),
    { code: 'WORKTREE_PATH_OUT_OF_BOUNDS' },
  );
  assert.equal(manager.get(badId), null);
  assert.equal(fs.existsSync(path.join(manager.worktreesDir, badId)), false);
  assert.equal(git('branch', '--list', `agent/codex-${badId}`), '');

  // 场景 B：续接已有 worktree 时子目录被替换为指向树外的 junction/symlink
  const committedSub = path.join(repo, 'pkg');
  fs.mkdirSync(committedSub, { recursive: true });
  fs.writeFileSync(path.join(committedSub, 'index.js'), 'export const a = 1;\n');
  git('add', 'pkg');
  git('commit', '-m', 'add pkg');
  fs.rmSync(untrackedSub, { recursive: true, force: true });

  const goodId = 'task-b002';
  const meta = manager.create({ taskId: goodId, executor: 'codex', cwd: committedSub });
  fs.rmSync(meta.effectiveCwd, { recursive: true, force: true });
  fs.symlinkSync(outside, meta.effectiveCwd, process.platform === 'win32' ? 'junction' : 'dir');

  assert.throws(
    () => manager.assertEffectiveCwd(meta.worktreeRoot, meta.effectiveCwd),
    { code: 'WORKTREE_PATH_OUT_OF_BOUNDS' },
  );
  // 通过 orchestrator.runTask 续接路径（经 session.worktreeMeta 与 worktreeRoot）同样拦截
  const orch = new DeepSeekOrchestrator({
    stateDir,
    worktreeManager: manager,
    executor: 'codex',
    clientFactory: () => ({ initialized: true, isAlive: () => true, async start() {}, async stop() {}, async request() { return {}; } }),
  });
  try {
    orch.sessions.set('sess-wt', {
      sessionId: 'sess-wt',
      cwd: meta.effectiveCwd,
      activeInProcess: true,
      configOptions: [],
      model: 'm1',
      reasoningEffort: null,
      sandbox: 'workspace-write',
      activeTaskId: null,
      worktreeMeta: meta,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    });
    await assert.rejects(
      () => orch.runTask({ sessionId: 'sess-wt', prompt: 'test' }),
      { code: 'WORKTREE_PATH_OUT_OF_BOUNDS' },
    );
    // 未传 sessionId 但传 worktreeRoot 命中 findByCwd 同样拦截
    await assert.rejects(
      () => orch.runTask({ cwd: meta.worktreeRoot, prompt: 'test' }),
      { code: 'WORKTREE_PATH_OUT_OF_BOUNDS' },
    );
  } finally {
    await orch.shutdown();
  }
});

test('4. reuse_latest 不会在拿锁前提前放宽已有 read-only 会话默认沙箱', async (t) => {
  const root = makeTempDir(t, 'gdl-reuse-sandbox-');
  const workDir = path.join(root, 'repo');
  fs.mkdirSync(workDir, { recursive: true });
  const stateDir = path.join(root, 'state');

  const persisted = new Map();
  const instances = [];
  let seq = 1;
  const startOrch = () => {
    const orch = new DeepSeekOrchestrator({
      stateDir,
      executor: 'codex',
      clientFactory: () => ({
        initialized: true,
        isAlive: () => true,
        async start() {},
        async stop() {},
        getSavedSessionMeta: (id) => persisted.get(id) || null,
        async request(method, params) {
          if (method === 'session/new') {
            const id = `sess-${seq++}`;
            persisted.set(id, { sessionId: id, cwd: params.cwd, sandbox: params.sandbox });
            return { sessionId: id, configOptions: [{ id: 'model', currentValue: 'm1', options: ['m1'] }] };
          }
          if (method === 'session/list') {
            return { sessions: [...persisted.values()].filter((s) => s.cwd === params.cwd).reverse() };
          }
          if (method === 'session/resume') {
            const rec = persisted.get(params.sessionId);
            if (params.sandbox) rec.sandbox = params.sandbox;
            return { sessionId: params.sessionId, configOptions: [{ id: 'model', currentValue: 'm1', options: ['m1'] }] };
          }
          if (method === 'session/prompt') return { stopReason: 'completed' };
          return {};
        },
      }),
    });
    instances.push(orch);
    return orch;
  };

  try {
    // A. 内存中活跃的 read-only 会话 + 外部写锁冲突 -> sandbox 必须保持 read-only
    const orch1 = startOrch();
    const opened = await orch1.openSession({ cwd: workDir, sandbox: 'read-only' });
    orch1.locks.acquire({ taskId: 'task-blocker', sessionId: 'other', cwd: workDir, mode: 'write' });
    await assert.rejects(
      () => orch1.runTask({ cwd: workDir, reuseLatest: true, sandbox: 'workspace-write', prompt: 'try write' }),
      { code: 'WORKSPACE_BUSY' },
    );
    assert.equal(orch1.sessions.get(opened.sessionId).sandbox, 'read-only');
    assert.equal(persisted.get(opened.sessionId).sandbox, 'read-only');

    // B. 跨重启冷恢复磁盘 read-only 会话 + 写锁冲突 -> sandbox 仍保持 read-only
    const orch2 = startOrch();
    await assert.rejects(orch2.openSession({ cwd: workDir, sessionId: opened.sessionId }), { code: 'SESSION_BUSY' });
    await orch1.closeSession(opened.sessionId);
    await assert.rejects(
      () => orch2.runTask({ cwd: workDir, reuseLatest: true, sandbox: 'workspace-write', prompt: 'try write cold' }),
      { code: 'WORKSPACE_BUSY' },
    );
    assert.equal(persisted.get(opened.sessionId).sandbox, 'read-only');
    assert.equal(orch2.sessions.has(opened.sessionId), false);
    orch1.locks.release('task-blocker');
    const restored = await orch2.openSession({ cwd: workDir, reuseLatest: true });
    assert.equal(restored.sandbox, 'read-only');

    // C. 显式放宽先登记下一轮请求，只有成功执行后才改变默认沙箱。
    // 内存复用和磁盘恢复都遵循同一规则。
    const modifiedMem = await orch2.openSession({ cwd: workDir, reuseLatest: true, sandbox: 'workspace-write' });
    assert.equal(modifiedMem.sessionId, opened.sessionId);
    assert.equal(modifiedMem.pendingSandbox, 'workspace-write');
    assert.equal(modifiedMem.sandbox, 'read-only');
    assert.equal(orch2.sessions.get(opened.sessionId).sandbox, 'read-only');
    await orch2.closeSession(opened.sessionId);
    const orch3 = startOrch();
    const modifiedDisk = await orch3.openSession({ cwd: workDir, reuseLatest: true, sandbox: 'workspace-write' });
    assert.equal(modifiedDisk.sessionId, opened.sessionId);
    assert.equal(modifiedDisk.pendingSandbox, 'workspace-write');
    assert.equal(modifiedDisk.sandbox, 'read-only');
    assert.equal(persisted.get(opened.sessionId).sandbox, 'read-only');
    const widened = await orch3.runTask({ sessionId: opened.sessionId, prompt: 'write' });
    assert.equal(widened.lockMode, 'write');
    assert.equal(widened.status, 'completed');
    assert.equal(orch3.sessions.get(opened.sessionId).sandbox, 'workspace-write');

    // D. 无历史会话时 reuseLatest: true 仍按请求的 workspace-write 创建新会话
    const freshDir = path.join(root, 'fresh');
    fs.mkdirSync(freshDir, { recursive: true });
    const freshTask = await orch3.runTask({ cwd: freshDir, reuseLatest: true, sandbox: 'workspace-write', prompt: 'fresh', waitSeconds: 5 });
    assert.equal(freshTask.status, 'completed');
    assert.equal(persisted.get(freshTask.sessionId).sandbox, 'workspace-write');
  } finally {
    for (const orch of instances) await orch.shutdown();
  }
});

test('5. #finishTask 锁释放或终态日志失败时不阻断 resolveDone 且独立释放锁', async (t) => {
  const root = makeTempDir(t, 'gdl-finish-err-');
  const workDir = path.join(root, 'repo');
  fs.mkdirSync(workDir, { recursive: true });

  const instances = [];
  const makeOrch = () => {
    let resolvePrompt;
    const orch = new DeepSeekOrchestrator({
      stateDir: path.join(root, `state-${Math.random().toString(16).slice(2)}`),
      executor: 'codex',
      clientFactory: () => ({
        initialized: true,
        isAlive: () => true,
        async start() {},
        async stop() {},
        async request(method) {
          if (method === 'session/new') return { sessionId: 'sess-1', configOptions: [] };
          if (method === 'session/prompt') {
            return new Promise((resolve) => { resolvePrompt = resolve; });
          }
          return {};
        },
      }),
    });
    instances.push(orch);
    return { orch, finish: () => resolvePrompt({ stopReason: 'completed' }) };
  };

  // 场景 A：locks.release 抛错时 desktopLocks.release 仍执行、waitTask 正常 resolve、返回含 finalizeErrors
  const errSpy = t.mock.method(console, 'error', () => {});
  try {
    const a = makeOrch();
    const taskA = await a.orch.runTask({ cwd: workDir, prompt: 'a', waitSeconds: 0 });
    const origRelease = a.orch.locks.release.bind(a.orch.locks);
    let desktopReleased = false;
    a.orch.locks.release = () => { throw new Error('disk busy on lock'); };
    const origDesktopRelease = a.orch.desktopLocks.release.bind(a.orch.desktopLocks);
    a.orch.desktopLocks.release = (id) => {
      desktopReleased = true;
      return origDesktopRelease(id);
    };
    const waiterA = a.orch.waitTask({ taskId: taskA.taskId, waitSeconds: 5 });
    a.finish();
    const doneA = await waiterA;
    assert.equal(doneA.status, 'completed');
    assert.equal(desktopReleased, true);
    assert.ok(doneA.finalizeErrors?.some((m) => m.includes('release_workspace_lock')));
    // 清理测试遗留锁，避免影响 shutdown
    origRelease(taskA.taskId);

    // 场景 B：appendTaskEvent 抛错时 waitTask 正常 resolve 且 writeResult 仍执行
    const b = makeOrch();
    const taskB = await b.orch.runTask({ cwd: workDir, prompt: 'b', waitSeconds: 0 });
    const origAppend = b.orch.store.appendTaskEvent.bind(b.orch.store);
    b.orch.store.appendTaskEvent = (id, ev) => {
      if (ev.type === 'task_end') throw new Error('log append EBUSY');
      return origAppend(id, ev);
    };
    const waiterB = b.orch.waitTask({ taskId: taskB.taskId, waitSeconds: 5 });
    b.finish();
    const doneB = await waiterB;
    assert.equal(doneB.status, 'completed');
    assert.ok(doneB.finalizeErrors?.some((m) => m.includes('append_task_end')));
    const persistedB = b.orch.store.readResult(taskB.taskId);
    assert.equal(persistedB?.status, 'completed');
    assert.ok(persistedB?.finalizeErrors?.some((m) => m.includes('append_task_end')));
  } finally {
    for (const orch of instances) await orch.shutdown();
    errSpy.mock.restore();
  }
});

test('6. MCP orch_worktree cleanup 拒绝时透传结构化 protectionReasons', async (t) => {
  const root = makeTempDir(t, 'gdl-mcp-protect-');
  const repo = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  initRepo(repo);

  const manager = new WorktreeManager(path.join(stateDir, 'worktrees'));
  const taskId = 'task-c001';
  const meta = manager.create({ taskId, executor: 'codex', cwd: repo });
  fs.writeFileSync(path.join(meta.worktreeRoot, 'feature.txt'), 'unmerged\n');
  execFileSync('git', ['-C', meta.worktreeRoot, 'add', '.'], { windowsHide: true });
  execFileSync('git', ['-C', meta.worktreeRoot, '-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-m', 'unmerged'], { windowsHide: true });

  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(AGENT_LEAD_|GEMINI_|DSH_)/.test(k)),
  );
  const child = spawn(process.execPath, [serverScript], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...cleanEnv, AGENT_LEAD_STATE_DIR: stateDir },
  });
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const waiters = new Map();
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    const w = waiters.get(msg.id);
    if (w) {
      waiters.delete(msg.id);
      w(msg);
    }
  });
  let nextId = 1;
  const callRpc = (method, params = {}) => new Promise((resolve) => {
    const id = nextId++;
    waiters.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  try {
    await callRpc('initialize', { protocolVersion: '2025-03-26' });
    const reply = await callRpc('tools/call', {
      name: 'orch_worktree',
      arguments: { action: 'cleanup', task_id: taskId },
    });
    assert.equal(reply.result.isError, true);
    const payload = JSON.parse(reply.result.content[0].text);
    assert.equal(payload.code, 'WORKTREE_PROTECTED');
    assert.ok(Array.isArray(payload.protectionReasons));
    assert.ok(payload.protectionReasons.includes('UNMERGED_COMMITS'));
  } finally {
    child.stdin.end();
    await new Promise((resolve) => child.once('exit', resolve));
  }
});
