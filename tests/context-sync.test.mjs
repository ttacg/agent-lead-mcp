/** 使用真实 Git 仓库和可记录请求的模拟客户端验证上下文同步。 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DeepSeekOrchestrator } from '../src/orchestrator.mjs';
import { normalizeContextFileList, resolveContextFiles } from '../src/context-files.mjs';
import { WorktreeManager } from '../src/worktree-manager.mjs';

const prompt = '  核对需求  ';
const spec = 'docs/spec.md';
const isolated = { prompt, isolation: 'worktree', contextFiles: [spec] };

/** 每例独享状态目录，按需初始化含子项目的仓库。 */
function fixture(t, init = true) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gdl-sync-')));
  const repo = path.join(root, 'repo');
  const cwd = path.join(repo, 'subapp');
  const file = path.join(cwd, spec);
  const calls = [];
  const prompts = [];
  const instances = [];
  // 先停止客户端和定时器，再删除测试专属目录。
  t.after(async () => {
    for (const instance of instances) await instance.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '需求原文');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  if (init) {
    git('init', '-b', 'main');
    git('add', 'subapp');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', '初始版本');
  }

  /** 共享落盘状态但不共享内存会话，模拟编排器重启。 */
  function start() {
    const orch = new DeepSeekOrchestrator({
      stateDir: path.join(root, 'state'),
      clientFactory() {
        calls.push('启动');
        return {
          initialized: true,
          isAlive: () => true,
          async start() {},
          async stop() {},
          // 捕获协议层实际接收的文本，其他请求仅返回最小会话信息。
          async request(method, params) {
            calls.push(method);
            if (method === 'session/new') return { sessionId: 'session-' + calls.length };
            if (method === 'session/prompt') {
              prompts.push(params.prompt[0].text);
              return { stopReason: 'end_turn' };
            }
            return {};
          },
        };
      },
    });
    instances.push(orch);
    return orch;
  }
  const orch = start();
  return { cwd, repo, file, calls, prompts, git, orch, start, instances, manager: orch.worktrees };
}

/** 核对日志首条任务事件，不依赖内存对象。 */
function firstEvent(task) {
  return JSON.parse(fs.readFileSync(task.logPath, 'utf8').split('\n')[0]);
}

/** 未指定文件时不改变协议、任务详情、摘要或启动日志。 */
test('旧调用保留原文且不增加上下文字段', async (t) => {
  const { orch, cwd, prompts } = fixture(t, false);
  const result = await orch.runTask({ cwd, prompt });
  assert.equal(result.status, 'completed');
  assert.deepEqual(prompts, [prompt]);
  for (const item of [result, firstEvent(result), orch.getStatusSnapshot().recentTasks[0]]) {
    assert.equal('contextFiles' in item, false);
  }
  assert.deepEqual(normalizeContextFileList(null), []);
  assert.deepEqual(normalizeContextFileList(undefined), []);
});

/** 独立计算原件摘要，确认增强指令不污染任务预览和日志。 */
test('相对与绝对路径可混用，去重后审计摘要与执行指引一致', async (t) => {
  const { orch, cwd, prompts } = fixture(t, false);
  const extra = path.join(cwd, '状态.txt');
  fs.writeFileSync(extra, '状态');
  const task = await orch.runTask({ cwd, prompt, contextFiles: [' ' + spec, extra, spec, path.join(cwd, spec)] });
  const expected = [[spec, '需求原文'], ['状态.txt', '状态']].map(([name, text]) => ({
    path: name, bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex'),
  }));
  const brief = orch.getStatusSnapshot().recentTasks[0];
  assert.equal(brief.promptPreview, prompt.trim());
  assert.equal(firstEvent(task).prompt, prompt);
  for (const item of [task, brief, firstEvent(task)]) assert.deepEqual(item.contextFiles, expected);
  for (const value of [cwd, ...expected.flatMap((f) => [f.path, f.sha256.slice(0, 12)]), '主控指令']) {
    assert.ok(prompts[0].includes(value));
  }
  assert.ok(prompts[0].endsWith(prompt));
  assert.ok(!prompts[0].includes('需求原文'));
});

/** Windows 使用目录联接验证物理越界，无需文件符号链接特权。 */
test('非法参数、越界、目录和缺件均在启动前拒绝', async (t) => {
  const { orch, repo, cwd, calls, manager } = fixture(t, false);
  const outside = path.join(repo, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret'), '外部');
  fs.symlinkSync(outside, path.join(cwd, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const escape = ['../secret.txt', '.', 'link/secret', 'a\0b'];
  if (process.platform === 'win32') escape.push(spec + ':stream');
  for (const file of escape) {
    await assert.rejects(orch.runTask({ cwd, prompt, contextFiles: [file] }), { code: 'CONTEXT_FILE_OUT_OF_BOUNDS' });
  }
  for (const contextFiles of ['非法', [' '], [42]]) {
    await assert.rejects(orch.runTask({ cwd, prompt, contextFiles }), { code: 'INVALID_CONTEXT_FILES' });
  }
  await assert.rejects(orch.runTask({ cwd, prompt, contextFiles: ['docs'] }), { code: 'CONTEXT_FILE_UNREADABLE' });
  await assert.rejects(orch.runTask({ cwd, ...isolated, contextFiles: ['缺失'] }), { code: 'CONTEXT_FILE_MISSING' });
  await assert.rejects(orch.runTask({ cwd, prompt, allowDirtyBase: true }), /worktree/);
  await assert.rejects(orch.runTask({ cwd, ...isolated, allowDirtyBase: 1 }), /布尔/);
  assert.deepEqual(calls, []);
  assert.deepEqual(manager.list(), []);
  assert.deepEqual(orch.locks.listActiveLocks(), []);
});

/** 子项目按自身目录映射，巡检期间仍持有唯一的工作区锁。 */
test('工作树子目录映射正确，巡检先于释放锁', async (t) => {
  const { orch, cwd, git, manager, file } = fixture(t);
  const inspect = manager.inspectAsync.bind(manager);
  let held;
  manager.inspectAsync = (meta) => {
    held = orch.locks.listActiveLocks();
    return inspect(meta);
  };
  const task = await orch.runTask({ cwd, ...isolated });
  assert.equal(task.cwd, path.join(task.worktree.worktreeRoot, 'subapp'));
  assert.equal(task.worktree.baseCommit, git('rev-parse', 'HEAD'));
  assert.deepEqual(held.map((lock) => lock.cwd), [task.cwd]);
  assert.equal(manager.findByCwd(task.worktree.worktreeRoot).taskId, task.taskId);
  const [resolved] = resolveContextFiles({ baseCwd: cwd, effectiveCwd: task.cwd, contextFiles: [file] });
  assert.equal(resolved.sourcePath, file);
  assert.equal(resolved.targetPath, path.join(task.cwd, spec));
  assert.equal(task.contextFiles[0].sha256, resolved.sha256);
});

/** 真实重命名记录含两个路径字段，原路径不应误读成另一项。 */
test('默认拒绝全仓未提交改动，正确解析重命名和未跟踪路径', async (t) => {
  const { cwd, repo, git, manager, orch, calls } = fixture(t);
  git('mv', 'subapp/' + spec, 'new name.md');
  fs.writeFileSync(path.join(repo, '未跟踪.txt'), '新');
  assert.deepEqual(manager.inspectRepoStatus(cwd).entries.map((e) => e.path), ['new name.md', '未跟踪.txt']);
  await assert.rejects(orch.runTask({ cwd, prompt, isolation: 'worktree' }), {
    code: 'WORKTREE_UNSYNCED_CHANGES', message: /new name.md/,
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(manager.list(), []);
});

/** 显式授权允许无关改动，不能跳过版本校验。 */
test('脏基线仍校验原件，失败后无分支、目录、元数据或锁残留', async (t) => {
  const { repo, cwd, file, git, orch, manager, prompts } = fixture(t);
  fs.writeFileSync(path.join(repo, 'other.txt'), '无关');
  const args = { cwd, ...isolated, allowDirtyBase: true };
  const task = await orch.runTask(args);
  assert.ok(prompts[0].includes(git('rev-parse', 'HEAD')));
  manager.cleanup({ taskId: task.taskId, deleteBranch: true });
  fs.writeFileSync(file, '新版需求');
  await assert.rejects(orch.runTask(args), { code: 'CONTEXT_FILE_VERSION_MISMATCH' });
  assert.equal(prompts.length, 1);
  assert.deepEqual(fs.readdirSync(manager.worktreesDir), ['cleanup.jsonl']);
  assert.equal(git('branch', '--list', 'agent/*'), '');
  assert.equal(git('worktree', 'list', '--porcelain').split('worktree ').length, 2);
  assert.deepEqual(orch.locks.listActiveLocks(), []);
  assert.deepEqual(orch.desktopLocks.listActiveLocks(), []);
});

/** 内存续接与重启恢复均需保留身份，每次都重新核验原件。 */
test('续接保留巡检，版本变化拒发，已清理工作树明确报错', async (t) => {
  const { cwd, file, orch, manager, start, prompts, calls } = fixture(t);
  const first = await orch.runTask({ cwd, ...isolated });
  const next = { sessionId: first.sessionId, prompt, contextFiles: [spec] };
  fs.writeFileSync(path.join(first.cwd, 'feature.txt'), '成果');
  const second = await orch.runTask(next);
  assert.equal(second.baseCwd, cwd);
  assert.equal(second.worktree.taskId, first.taskId);
  assert.ok(second.worktree.changedFiles.includes('subapp/feature.txt'));
  // 快照按进程号存储；同进程内重建实例前，模拟上一进程退出后留下的独立快照。
  await orch.shutdown();
  const snapshot = JSON.parse(fs.readFileSync(orch.store.snapshotPath, 'utf8'));
  snapshot.pid = 2147483647;
  fs.writeFileSync(path.join(orch.store.instancesDir, snapshot.pid + '.json'), JSON.stringify(snapshot));
  const resumed = start();
  assert.equal(resumed.sessions.size, 0);
  const third = await resumed.runTask(next);
  assert.ok(calls.includes('session/resume'));
  assert.equal(third.worktree.branch, first.worktree.branch);
  fs.writeFileSync(file, '需求变更');
  await assert.rejects(resumed.runTask(next), { code: 'CONTEXT_FILE_VERSION_MISMATCH' });
  assert.equal(prompts.length, 3);
  assert.ok(fs.existsSync(first.cwd));
  assert.equal(manager.get(first.taskId).lastTaskId, third.taskId);
  assert.throws(() => manager.cleanup({ taskId: first.taskId }), /UNTRACKED_FILES/);
  manager.cleanup({ taskId: first.taskId, deleteBranch: true, force: true });
  await assert.rejects(resumed.runTask(next), { code: 'WORKTREE_NOT_FOUND' });
});

/** 损坏临时仓库索引，使 HEAD 可读但状态命令失败。 */
test('状态检查失败与无有效仓库分别拒绝派发', async (t) => {
  const { cwd, repo, git, orch, calls, manager } = fixture(t);
  fs.writeFileSync(path.join(repo, '.git', 'index'), '损坏');
  await assert.rejects(orch.runTask({ cwd, ...isolated }), { code: 'WORKTREE_GIT_STATUS_FAILED' });
  // 使用未提交过的独立仓库，避免临时目录恰好处于外层仓库中。
  const unborn = path.join(repo, 'unborn');
  git('init', '-q', unborn);
  await assert.rejects(orch.runTask({ cwd: unborn, prompt, isolation: 'worktree' }), {
    code: 'WORKTREE_NOT_GIT_REPO',
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(manager.list(), []);
});

/** 非强制清理失败必须完整保留未提交成果和登记记录。 */
test('非强制清理拒绝删除脏工作树，强制清理可以删除', async (t) => {
  const { cwd, manager } = fixture(t);
  const taskId = 'task-123';
  const meta = manager.create({ cwd, taskId, executor: 'dsh' });
  const file = path.join(meta.effectiveCwd, spec);
  fs.writeFileSync(file, '未提交');
  assert.throws(() => manager.cleanup({ taskId, force: false, deleteBranch: true }), {
    code: 'WORKTREE_DIRTY_CLEANUP_REFUSED',
  });
  assert.equal(fs.readFileSync(file, 'utf8'), '未提交');
  assert.deepEqual(manager.get(taskId), meta);
  assert.ok(manager.cleanup({ taskId, force: true, deleteBranch: true }).branchDeleted);
  assert.ok(!fs.existsSync(meta.worktreeRoot));
  assert.equal(manager.get(taskId), null);
});

/** 伪造记录不得把清理范围扩大到根目录或外部路径。 */
test('清理拒绝管理根目录及不存在的越界路径', (t) => {
  const { manager, repo } = fixture(t, false);
  const taskId = 'task-456';
  const record = path.join(manager.worktreesDir, taskId + '.meta.json');
  for (const worktreeRoot of [manager.worktreesDir, path.join(repo, 'missing')]) {
    fs.writeFileSync(record, JSON.stringify({ worktreeRoot, repoRoot: repo }));
    assert.throws(() => manager.cleanup({ taskId }), { code: 'WORKTREE_PATH_OUT_OF_BOUNDS' });
    assert.ok(fs.existsSync(record));
  }
});

/** 模拟回滚失败，确保主错误码及定位信息均可供主控使用。 */
test('回滚异常包含工作树路径、分支和原因', async (t) => {
  const { manager, cwd, file, orch } = fixture(t);
  fs.writeFileSync(file, '修改');
  manager.cleanupAsync = () => { throw new Error('测试回滚失败'); };
  await assert.rejects(orch.runTask({ cwd, ...isolated, allowDirtyBase: true }), (error) => {
    const [meta] = manager.list();
    assert.equal(error.code, 'CONTEXT_FILE_VERSION_MISMATCH');
    for (const part of [meta.worktreeRoot, meta.branch, '测试回滚失败']) assert.ok(error.message.includes(part));
    return true;
  });
});

test('禁止硬链接时在创建分支之前拒绝工作树', t => {
  const { manager, git, cwd } = fixture(t);
  t.mock.method(fs, 'linkSync', () => { throw new Error('EPERM hardlink'); });
  assert.throws(() => manager.create({ cwd, taskId: 'task-5a1', executor: 'codex' }), /EPERM hardlink/);
  assert.deepEqual(fs.readdirSync(manager.worktreesDir), []);
  assert.equal(git('branch', '--list', 'agent/*'), '');
});

/** 模拟工作树已创建但登记写入失败，验证无需读取元数据即可回滚。 */
test('元数据写入失败时清理新建目录和分支', (t) => {
  const { manager, git, cwd } = fixture(t);
  const taskId = 'task-789';
  const save = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    if (String(file).startsWith(path.join(manager.worktreesDir, taskId + '.meta.json.'))) throw new Error('模拟写入失败');
    return save(file, ...args);
  });
  assert.throws(() => manager.create({ cwd, taskId, executor: 'dsh' }), /模拟写入失败/);
  assert.deepEqual(fs.readdirSync(manager.worktreesDir), []);
  assert.equal(git('branch', '--list', 'agent/*'), '');
});

test('启动阶段配置、写日志、写快照和锁失败只关闭新会话', async t => {
  const { orch, cwd, calls, prompts } = fixture(t, false);
  const existing = await orch.openSession({ cwd });
  const client = orch.client;
  const request = client.request.bind(client);
  client.request = (method, params) => {
    if (method === 'session/set_config_option') throw new Error('config');
    return request(method, params);
  };
  for (const opts of [{ model: 'fail' }, { reasoningEffort: 'bad' }, { sessionId: existing.sessionId, model: 'fail' }]) {
    await assert.rejects(orch.runTask({ cwd, prompt, ...opts }), /config/);
  }
  for (const [target, key, desktop] of [[orch.locks,'acquire'], [orch.desktopLocks,'acquire',true],
    [orch.store,'appendTaskEvent'], [orch.store,'writeSnapshot']]) {
    const old = target[key];
    target[key] = function (...args) {
      if (key !== 'writeSnapshot' || args[0].tasks.length) throw new Error('injected');
      return old.apply(this,args);
    };
    await assert.rejects(orch.runTask({ cwd, prompt, desktop }), /injected/);
    target[key] = old;
    assert.deepEqual([...orch.sessions.keys()], [existing.sessionId]);
    assert.equal(orch.tasks.size + orch.locks.held.size + orch.desktopLocks.held.size, 0);
  }
  // 工作区和桌面锁失败时不再创建会话。
  assert.equal(calls.filter(x => x === 'session/new').length, 5);
  assert.equal(calls.filter(x => x === 'session/close').length, 4);
  assert.equal(prompts.length, 0);
});

test('损坏锁保留并阻止派发，损坏取消请求和身份不匹配均不生效', t => {
  const { orch, cwd } = fixture(t,false);
  const file = path.join(orch.locks.lockDir,'bad.lock.json');
  fs.writeFileSync(file,'{');
  assert.throws(() => orch.locks.acquire({ cwd, taskId: 'task-a' }), /bad.lock/);
  assert.equal(fs.readFileSync(file,'utf8'),'{');
  fs.unlinkSync(file);
  const req = path.join(orch.store.cancelDir,'task-a.req.json');
  for (const value of ['{', JSON.stringify({ taskId: 'task-b', reason:'x', requestedAt:new Date().toISOString() })]) {
    fs.writeFileSync(req,value);
    assert.equal(orch.store.consumeExternalCancel('task-a'),null);
  }
});

test('取消超时保持共享客户端和双任务锁，自然完成胜出，权限拒绝有审计', async t => {
  const { orch, cwd, repo } = fixture(t,false);
  const other = path.join(repo,'other');
  fs.mkdirSync(other);
  const factory = orch.clientFactory;
  let hooks;
  orch.clientFactory = h => { hooks = h; return factory(h); };
  const client = await orch.ensureClient();
  const request = client.request.bind(client);
  const pending = new Map();
  client.request = (method, params) => method === 'session/prompt'
    ? new Promise(resolve => pending.set(params.sessionId,resolve)) : request(method, params);
  client.notify = () => {};
  orch.cancelWaitMs = 10;
  const a = await orch.runTask({ cwd, prompt, waitSeconds: 0 });
  const b = await orch.runTask({ cwd: other, prompt, waitSeconds: 0 });
  const old = process.env.DSH_PERMISSION_MODE;
  try {
    for (const mode of ['workspace-write','unrestricted']) {
      process.env.DSH_PERMISSION_MODE = mode;
      const option = mode === 'workspace-write' ? 'allow_once' : 'reject_once';
      const reply = await hooks.onPermissionRequest({ sessionId: a.sessionId, options: [{ kind: option, optionId: 'one' }] });
      assert.equal(reply.outcome.outcome,'cancelled');
    }
  } finally {
    if (old === undefined) delete process.env.DSH_PERMISSION_MODE;
    else process.env.DSH_PERMISSION_MODE = old;
  }
  assert.match(fs.readFileSync(a.logPath,'utf8'),/workspace_write_extra_permission/);
  const timer = setTimeout(() => {}, 5000);
  t.after(() => clearTimeout(timer));
  const stopped = await orch.cancelTask(a.taskId);
  assert.equal(stopped.status,'running');
  assert.equal(stopped.cancellation.state,'sent');
  assert.equal(stopped.cancellation.waitTimedOut, true);
  const retried = await orch.cancelTask(a.taskId);
  assert.equal(retried.cancellation.state, 'sent');
  assert.equal(retried.cancellation.attempts, 2);
  assert.equal(orch.locks.held.size,2);
  assert.equal(orch.client,client);
  for (const task of [a,b]) pending.get(task.sessionId)({ stopReason:'completed' });
  const final = await orch.waitTask({ taskId:a.taskId });
  assert.equal(final.status,'completed');
  assert.equal(final.cancellation.state,'completed');
  assert.equal(orch.store.requestExternalCancel(a.taskId),null);
});

test('NUL 路径、忽略文件、未合并提交、错误 Git 状态、旧元数据', t => {
  const { cwd, manager, orch } = fixture(t);
  const taskId = 'task-ab';
  const meta = manager.create({ cwd, taskId, executor:'codex', ttlDays:0 });
  const root = meta.worktreeRoot;
  const git = (...args) => execFileSync('git',['-C',root,...args],{windowsHide:true});
  const name = ' 中文 & [测试] .md';
  git('mv','subapp/docs/spec.md',name);
  fs.writeFileSync(path.join(root,'新 文件'),'x');
  fs.writeFileSync(path.join(root,'.gitignore'),'*.tmp\n');
  fs.writeFileSync(path.join(root,'x.tmp'),'keep');
  const report = manager.inspect(meta);
  assert.ok(report.changedFiles.includes(name));
  assert.equal(report.uncommittedFilesCount,3);
  assert.throws(() => manager.cleanup({ taskId }),/IGNORED_FILES/);
  git('add','-A');
  git('-c','user.name=Test','-c','user.email=test@example.com','commit','-m','test');
  fs.unlinkSync(path.join(root,'x.tmp'));
  assert.equal(manager.inspect(meta).uncommittedFilesCount,0);
  assert.throws(() => manager.cleanup({taskId}),/UNMERGED_COMMITS/);
  orch.locks.acquire({taskId:'task-f',cwd:root,mode:'read'});
  assert.throws(() => manager.cleanup({taskId}),{code:'WORKSPACE_BUSY'});
  orch.locks.release('task-f');
  const index = execFileSync('git',['-C',root,'rev-parse','--git-path','index'],{encoding:'utf8'}).trim();
  fs.writeFileSync(path.resolve(root,index),'invalid');
  assert.equal(manager.inspect(meta).state,'unknown');
  assert.throws(() => manager.cleanup({taskId}),/INSPECTION_FAILED/);
  delete meta.schemaVersion;
  fs.writeFileSync(path.join(manager.worktreesDir,taskId+'.meta.json'),JSON.stringify(meta));
  assert.ok(manager.list({inspect:true})[0].protectionReasons.includes('LEGACY_UNVERIFIED'));
  assert.equal(manager.list()[0].pinned,false);
});

test('真实 CLI 子进程验证共享工作树、到期清理、Codex 取消与结果兼容', async t => {
  const { spawnSync } = await import('node:child_process');
  const { cwd, orch, manager, instances } = fixture(t);
  const state = orch.stateDir;
  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(AGENT_LEAD_|GEMINI_|DSH_)/.test(k)),
  );
  function cli(code,...args) {
    const r = spawnSync(process.execPath,['src/ctl.mjs',...args],{
      encoding:'utf8', windowsHide:true, env:{ ...cleanEnv, GEMINI_DSH_STATE_DIR:state },
    });
    assert.equal(r.status,code,r.stdout+r.stderr);
    const data = JSON.parse(r.stdout);
    assert.equal(data.schemaVersion,1);
    return data;
  }
  const codex = new DeepSeekOrchestrator({ executor:'codex', stateDir:path.join(state,'codex'),
    worktreeManager:manager, lockDir:orch.locks.lockDir, clientFactory:orch.clientFactory });
  instances.push(codex);
  const client = await codex.ensureClient();
  let finish;
  const request = client.request.bind(client);
  client.request = (method,p) => method === 'session/prompt' ? new Promise(resolve => { finish=resolve; }) : request(method,p);
  client.notify = () => finish({stopReason:'interrupted'});
  const task = await codex.runTask({cwd,...isolated,title:'CLI test',waitSeconds:0});
  assert.equal(cli(0,'--codex','cancel','--json').taskId, task.taskId);
  for (let i=0;i<2;i++) assert.equal(cli(0,'--codex','cancel',task.taskId,'--json').cancellation.state,'requested');
  const timer = setTimeout(() => {}, 8000);
  t.after(() => clearTimeout(timer));
  const done = await codex.waitTask({taskId:task.taskId,waitSeconds:5});
  assert.equal(done.status,'cancelled');
  assert.equal(cli(0,'--codex','cancel',task.taskId,'--json').status,'cancelled');
  assert.deepEqual(fs.readdirSync(codex.store.cancelDir),[]);
  const id = task.taskId;
  assert.equal(cli(0,'worktree','list','--cwd',cwd).worktrees[0].cleanupEligible,false);
  assert.equal(cli(0,'worktree','list','--inspect','--json').worktrees[0].cleanupEligible,true);
  const meta = manager.get(id);
  assert.equal(meta.title,'CLI test');
  assert.equal(meta.ttlDays,7);
  const file = path.join(manager.worktreesDir,id+'.meta.json');
  meta.lastUsedAt = new Date(Date.now()-9*86400000).toISOString();
  meta.expiresAt = new Date(Date.parse(meta.lastUsedAt)+7*86400000).toISOString();
  meta.pinned = true;
  fs.writeFileSync(file,JSON.stringify(meta));
  assert.match(cli(1,'worktree','cleanup',id,'--json').error,/PINNED/);
  meta.pinned = false;
  fs.writeFileSync(file,JSON.stringify(meta));
  assert.equal(cli(0,'worktree','cleanup','--expired','--dry-run','--json').results[0].cleanupEligible,true);
  assert.equal(manager.get(id).lastUsedAt,meta.lastUsedAt);
  assert.equal(cli(0,'worktree','cleanup','--expired').results[0].worktreeRemoved,true);
  assert.equal(codex.store.readResult(id).worktree.kept,true);
  manager.create({taskId:'task-ba',cwd,executor:'dsh'});
  assert.equal(cli(0,'worktree','cleanup','task-ba','--json').result.worktreeRemoved,true);
});

test('实际执行失败保留工作树，固定保留和过期批处理不能被强制绕过', async t => {
  const {cwd,orch,manager} = fixture(t);
  const client = await orch.ensureClient();
  const request = client.request.bind(client);
  client.request = (method,p) => {
    if (method === 'session/prompt') throw new Error('failed after dispatch');
    return request(method,p);
  };
  const result = await orch.runTask({cwd,...isolated,pinned:true,ttlDays:0});
  assert.equal(result.status,'failed');
  assert.equal(manager.get(result.taskId).lastTaskStatus,'failed');
  assert.equal(result.worktree.expiresAt,null);
  assert.throws(() => manager.cleanup({taskId:result.taskId,force:true}),/PINNED/);
  assert.throws(() => manager.cleanupExpired({force:true}),/force/);
  assert.ok(fs.existsSync(result.cwd));
});

test('context_files 允许纯文本 CRLF/LF 换行符差异，但拒绝内容变更及二进制字节差异', (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gdl-eol-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baseCwd = path.join(root, 'base');
  const effectiveCwd = path.join(root, 'wt');
  fs.mkdirSync(path.join(baseCwd, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(effectiveCwd, 'docs'), { recursive: true });

  // 纯文本：主目录含混合 LF/CRLF，工作树为纯 CRLF -> 允许通过并返回工作树目标摘要
  const textRel = 'docs/spec.md';
  const baseText = Buffer.from('line1\nline2\r\nline3\n', 'utf8');
  const wtText = Buffer.from('line1\r\nline2\r\nline3\r\n', 'utf8');
  fs.writeFileSync(path.join(baseCwd, textRel), baseText);
  fs.writeFileSync(path.join(effectiveCwd, textRel), wtText);
  const [resolved] = resolveContextFiles({ baseCwd, effectiveCwd, contextFiles: [textRel] });
  assert.equal(resolved.bytes, wtText.length);
  assert.equal(resolved.sha256, createHash('sha256').update(wtText).digest('hex'));

  // 纯文本内容改动 -> 严格拒绝
  fs.writeFileSync(path.join(effectiveCwd, textRel), 'line1\r\nline2-edited\r\nline3\r\n', 'utf8');
  assert.throws(() => resolveContextFiles({ baseCwd, effectiveCwd, contextFiles: [textRel] }), {
    code: 'CONTEXT_FILE_VERSION_MISMATCH',
  });

  // 含 NUL 字节的二进制文件仅 CRLF/LF 差异 -> 严格拒绝
  const binRel = 'docs/blob.bin';
  fs.writeFileSync(path.join(baseCwd, binRel), Buffer.from([0x00, 0x61, 0x0a, 0x62]));
  fs.writeFileSync(path.join(effectiveCwd, binRel), Buffer.from([0x00, 0x61, 0x0d, 0x0a, 0x62]));
  assert.throws(() => resolveContextFiles({ baseCwd, effectiveCwd, contextFiles: [binRel] }), {
    code: 'CONTEXT_FILE_VERSION_MISMATCH',
  });
});

test('worktree remove 已注销并清空目录但因目录句柄占用抛错时，cleanup 完成分支与元数据回收且不放行非空目录', (t) => {
  const { cwd, repo, manager } = fixture(t);
  const realGit = (args, raw = false) => execFileSync('git', args, {
    encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  })[raw ? 'valueOf' : 'trimEnd']();

  // 场景 A：Git 已注销且仅剩被占用的空目录
  const idA = 'task-a01';
  const metaA = manager.create({ cwd, taskId: idA, executor: 'codex' });
  const wrappedA = new WorktreeManager(manager.worktreesDir, manager.locks, (args, raw = false) => {
    if (args.includes('worktree') && args.includes('remove')) {
      realGit(args, raw);
      fs.mkdirSync(metaA.worktreeRoot);
      throw new Error("error: failed to delete '" + metaA.worktreeRoot + "': Permission denied");
    }
    return realGit(args, raw);
  });
  const rmdirMock = t.mock.method(fs, 'rmdirSync', (target) => {
    if (path.resolve(String(target)).toLowerCase() === path.resolve(metaA.worktreeRoot).toLowerCase()) {
      const err = new Error('EBUSY: resource busy or locked');
      err.code = 'EBUSY';
      throw err;
    }
    throw new Error('Unexpected rmdirSync: ' + target);
  });
  const resA = wrappedA.cleanup({ taskId: idA, deleteBranch: true });
  rmdirMock.mock.restore();
  assert.equal(resA.worktreeDeregistered, true);
  assert.equal(resA.worktreeRemoved, false);
  assert.equal(resA.emptyDirRemaining, true);
  assert.match(resA.removeWarning, /Permission denied/);
  assert.equal(resA.branchDeleted, true);
  assert.equal(manager.get(idA), null);
  assert.equal(realGit(['-C', repo, 'branch', '--list', metaA.branch]), '');
  const logLines = fs.readFileSync(path.join(manager.worktreesDir, 'cleanup.jsonl'), 'utf8').trim().split('\n');
  assert.equal(JSON.parse(logLines.at(-1)).worktreeDeregistered, true);
  fs.rmdirSync(metaA.worktreeRoot);

  // 场景 B：worktree remove 抛错且目录仍未注销或非空 -> 原样抛错并保留元数据与分支
  const idB = 'task-b02';
  const metaB = manager.create({ cwd, taskId: idB, executor: 'codex' });
  const wrappedB = new WorktreeManager(manager.worktreesDir, manager.locks, (args, raw = false) => {
    if (args.includes('worktree') && args.includes('remove')) {
      throw new Error('Permission denied (not removed)');
    }
    return realGit(args, raw);
  });
  assert.throws(() => wrappedB.cleanup({ taskId: idB, deleteBranch: true }), /Permission denied \(not removed\)/);
  assert.ok(manager.get(idB));
  assert.ok(realGit(['-C', repo, 'branch', '--list', metaB.branch]).includes(metaB.branch));
  manager.cleanup({ taskId: idB, deleteBranch: true });
});
