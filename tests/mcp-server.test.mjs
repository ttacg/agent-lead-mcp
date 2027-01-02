import { receipt } from '../src/task-receipt.mjs';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverScript = path.resolve(__dirname, '..', 'src', 'mcp-server.mjs');

for (const enabled of [false, true]) test('MCP stdio 握手、工具与错误容错 DSH=' + enabled, async () => {
  const tempState = fs.mkdtempSync(path.join(os.tmpdir(), 'gdl-mcp-test-'));
  const snapshot = path.join(tempState, 'orchestrator-state.json');
  fs.writeFileSync(snapshot, '{"history":true}');
  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(AGENT_LEAD_|GEMINI_|DSH_)/.test(k)),
  );
  const child = spawn(process.execPath, [serverScript], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...cleanEnv, GEMINI_LEAD_ENABLE_DSH: enabled ? '1' : '', GEMINI_DSH_STATE_DIR: tempState },
  });

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const waiters = new Map();
  const parseErrors = [];

  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.id === null) {
      parseErrors.push(msg);
      return;
    }
    const w = waiters.get(msg.id);
    if (w) {
      waiters.delete(msg.id);
      w(msg);
    }
  });

  let nextId = 1;
  const callRpc = (method, params = {}) =>
    new Promise((resolve) => {
      const id = nextId++;
      waiters.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    // 1. initialize
    const init = await callRpc('initialize', { protocolVersion: '2025-03-26' });
    assert.equal(init.result.protocolVersion, '2025-03-26');
    assert.equal(init.result.serverInfo.name, 'agent-lead-mcp');

    // 2. ping
    const ping = await callRpc('ping');
    assert.deepEqual(ping.result, {});

    // 3. tools/list
    const list = await callRpc('tools/list');
    const names = list.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'codex_session', 'codex_task_control', 'codex_task_run',
      ...(enabled ? ['dsh_session', 'dsh_task_control', 'dsh_task_run'] : []),
      'orch_lease', 'orch_status', 'orch_tasks_wait', 'orch_worktree',
    ]);
    for (const name of ['codex_task_wait', 'codex_models', 'orch_worktree_cleanup', ...(enabled ? [] : ['dsh_task_run'])]) {
      const reply = await callRpc('tools/call', { name });
      assert.match(reply.result.content[0].text, /未知工具/);
    }
    for (const action of ['list', 'cleanup_expired']) {
      const reply = await callRpc('tools/call', { name: 'orch_worktree', arguments: { action, dry_run: true } });
      assert.deepEqual(JSON.parse(reply.result.content[0].text), []);
    }

    // 同时校验两套声明和错误包装，后续状态查询确认执行者未冷启动。
    for (const name of names.filter(n => n.endsWith('_task_run'))) {
      const props = list.result.tools.find((tool) => tool.name === name).inputSchema.properties;
      assert.deepEqual(props.wait_for_lock_seconds, { type: 'number', minimum: 0, maximum: 120, default: 0 });
      if (name === 'codex_task_run') {
        assert.equal(props.images.maxItems, 6);
        assert.equal(props.handoff_from.maxItems, 4);
        assert.equal(props.writable_roots.maxItems, 8);
        assert.deepEqual(props.approval_policy.enum, ['never']);
        for (const key of ['network_access', 'desktop', 'subagents']) {
          assert.equal(props[key].type, 'boolean');
          const bad = await callRpc('tools/call', { name, arguments: { prompt: 'x', cwd: tempState, [key]: 'true' } });
          assert.equal(bad.result.isError, true);
        }
      }
      assert.equal(props.context_files.type, 'array');
      assert.deepEqual(props.context_files.items, { type: 'string' });
      assert.equal(props.allow_dirty_base.type, 'boolean');
      const denied = await callRpc('tools/call', {
        name, arguments: { cwd: tempState, prompt: '读取需求', context_files: ['../secret.txt'] },
      });
      assert.equal(denied.result.isError, true);
      assert.equal(JSON.parse(denied.result.content[0].text).code, 'CONTEXT_FILE_OUT_OF_BOUNDS');
    }

    // 4. orch_status 可在不冷启动子进程下正常返回，且校验紧凑 JSON 返回与 codex_session 的 sandbox 声明
    const statusRes = await callRpc('tools/call', { name: 'orch_status', arguments: {} });
    assert.equal(statusRes.result.isError, false);
    assert.equal(statusRes.result.content[0].text.includes('\n  '), false);
    const codexOpenProps = list.result.tools.find((t) => t.name === 'codex_session').inputSchema.properties;
    assert.deepEqual(codexOpenProps.sandbox.enum, ['workspace-write', 'read-only']);
    const statusPayload = JSON.parse(statusRes.result.content[0].text);
    if (enabled) {
      assert.equal(statusPayload.dsh.executor, 'dsh');
      assert.equal(statusPayload.dsh.alive, false);
    } else {
      assert.equal(statusPayload.dsh, undefined);
      for (const dir of ['instances','tasks','cancel']) assert.ok(!fs.existsSync(path.join(tempState, dir)));
    }
    assert.equal(statusPayload.codex.executor, 'codex');
    assert.equal(statusPayload.codex.alive, false);
    assert.ok(Array.isArray(statusPayload.worktrees));

    // 5. orch_tasks_wait / orch_worktree_cleanup / codex access 参数校验
    const badWait = await callRpc('tools/call', { name: 'orch_tasks_wait', arguments: { tasks: [] } });
    assert.equal(badWait.result.isError, true);
    assert.match(badWait.result.content[0].text, /tasks 必须是非空数组/);
    const legacyWait = await callRpc('tools/call', { name: 'orch_tasks_wait', arguments: { task_ids: ['task-abc'] } });
    assert.equal(legacyWait.result.isError, true);
    assert.match(JSON.parse(legacyWait.result.content[0].text).error, /tasks:.*task_id,cursor/);

    const invalidIdCleanup = await callRpc('tools/call', { name: 'orch_worktree', arguments: { action: 'cleanup', task_id: 'bad-id' } });
    assert.equal(invalidIdCleanup.result.isError, true);
    assert.match(invalidIdCleanup.result.content[0].text, /无效的任务 ID/);

    const badCleanup = await callRpc('tools/call', { name: 'orch_worktree', arguments: { action: 'cleanup', task_id: 'task-00000000-0000' } });
    assert.equal(badCleanup.result.isError, true);
    assert.match(badCleanup.result.content[0].text, /未找到任务/);

    // 6. tools/call 缺参、非法类型与不支持参数应返回 isError=true 而不崩溃
    const badCall = await callRpc('tools/call', { name: 'codex_task_run', arguments: { prompt: '   ' } });
    assert.equal(badCall.result.isError, true);
    assert.match(badCall.result.content[0].text, /prompt 不能为空/);

    const badSandbox = await callRpc('tools/call', {
      name: enabled ? 'dsh_task_run' : 'codex_task_run',
      arguments: { cwd: tempState, prompt: '只读测试', sandbox: enabled ? 'read-only' : 'invalid' },
    });
    assert.equal(badSandbox.result.isError, true);
    assert.match(badSandbox.result.content[0].text, /sandbox/);

    const badCwdType = await callRpc('tools/call', {
      name: 'codex_session',
      arguments: { cwd: 12345 },
    });
    assert.equal(badCwdType.result.isError, true);
    assert.match(badCwdType.result.content[0].text, /cwd 必须是绝对目录/);

    // 5. 未知方法返回 -32601
    const unknownMethod = await callRpc('nonexistent/method');
    assert.equal(unknownMethod.error.code, -32601);

    // 6. 发送损坏 JSON 后进程应返回 -32700 且后续仍可用
    child.stdin.write('{bad json\n');
    const pingAfter = await callRpc('ping');
    assert.deepEqual(pingAfter.result, {});
    assert.equal(parseErrors.length, 1);
    assert.equal(parseErrors[0].error.code, -32700);
  } finally {
    child.stdin.end();
    await new Promise((resolve) => child.once('exit', resolve));
    if (!enabled) assert.equal(fs.readFileSync(snapshot, 'utf8'), '{"history":true}');
    fs.rmSync(tempState, { recursive: true, force: true });
  }
});

test('两个 stdio 进程共享增量等待、steer、取消和恢复，模拟 App Server', { timeout: 60000 }, async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lead-wait-')));
  const children = [];
  t.after(async () => {
    await Promise.all(children.map(child => new Promise(resolve => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', resolve);
      child.stdin.end();
    })));
    fs.rmSync(root, { recursive: true, force: true });
  });
  function connect() {
    const cleanEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !/^(AGENT_LEAD_|GEMINI_|DSH_)/.test(k)),
    );
    const child = spawn(process.execPath, ['--import', new URL('./mock-app-server.mjs', import.meta.url).href, serverScript], {
      env: {
        ...cleanEnv,
        GEMINI_DSH_STATE_DIR: root,
        GEMINI_LEAD_ENABLE_DSH: '',
        GEMINI_CODEX_BIN: 'codex',
        AGENT_LEAD_CODEX_EPHEMERAL: '0',
      },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    children.push(child);
    const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    return async (name, args) => {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) + '\n');
      const { result } = JSON.parse((await lines.next()).value);
      assert.equal(result.isError, false, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
  }
  const a = connect(), b = connect();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args]);
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'base');
  const isolated = await a('codex_task_run', { cwd: repo, prompt: 'test', isolation: 'worktree', wait_seconds: 0 });
  await a('codex_task_control', { action: 'steer', session_id: isolated.sessionId, prompt: 'finish' });
  const [finished] = (await a('orch_tasks_wait', { tasks: [{ task_id: isolated.taskId }] })).tasks;
  assert.equal(finished.worktree.worktreeRoot, isolated.worktree.worktreeRoot);
  const review = await b('codex_task_run', { cwd: finished.cwd, sandbox: 'read-only', prompt: 'review', handoff_from: [isolated.taskId], wait_seconds: 0 });
  assert.notEqual(review.sessionId, isolated.sessionId);
  await b('codex_task_control', { action: 'steer', session_id: review.sessionId, prompt: 'finish' });
  const [reviewed] = (await b('orch_tasks_wait', { tasks: [{ task_id: review.taskId }] })).tasks;
  assert.deepEqual(reviewed.handoffFrom, [isolated.taskId]);
  assert.equal(reviewed.worktree.taskId, isolated.taskId);
  const [listed] = await b('orch_worktree', { action: 'list', inspect: true });
  assert.equal(listed.worktreeId, isolated.taskId);
  assert.equal(listed.lastTaskId, review.taskId);
  const cleanup = { action: 'cleanup', task_id: isolated.taskId };
  assert.ok((await b('orch_worktree', { ...cleanup, dry_run: true })).cleanupEligible);
  assert.ok((await b('orch_worktree', cleanup)).worktreeRemoved);
  const run = { cwd: root, sandbox: 'read-only', prompt: 'test', wait_seconds: 0 };
  const one = await a('codex_task_run', run);
  const two = await b('codex_task_run', run);
  assert.equal(one.executor, 'codex');
  assert.ok(one.sessionId && one.taskId);
  const ref = task => ({ task_id: task.taskId, cursor: task.cursor });
  const control = (task, prompt) => ({ action: 'steer', session_id: task.sessionId, prompt });
  const wait = (tasks, extra) => a('orch_tasks_wait', { tasks: tasks.map(ref), wait_seconds: 0, ...extra });
  await b('codex_task_control', control(two, '新增'));
  const audit = fs.readFileSync(two.logPath, 'utf8').trim().split('\n').map(JSON.parse)
    .find(row => row.type === 'steer_acknowledged');
  assert.equal(audit.taskId, two.taskId);
  assert.equal(audit.sessionId, two.sessionId);
  assert.ok(audit.turnId);
  assert.ok(!JSON.stringify(audit).includes('新增'));
  const [delta] = (await wait([two])).tasks;
  assert.equal(delta.progressText, '新增');
  assert.equal((await wait([delta])).tasks[0].unchanged, true);
  const started = Date.now();
  const pending = wait([one, delta], { wait_seconds: 3 });
  await new Promise(resolve => setTimeout(resolve, 100));
  await b('codex_task_control', control(two, 'finish'));
  const done = await pending;
  assert.equal(done.tasks[1].responseText, 'final answer');
  assert.ok(Date.now() - started < 2500);
  assert.ok(done.tasks[0].unchanged);
  assert.equal((await wait(done.tasks)).timedOut, true);
  const cancelled = await a('codex_task_control', { action: 'cancel', task_id: one.taskId });
  assert.equal(cancelled.cancellation.state, 'completed');
  const all = await wait(done.tasks, { mode: 'all' });
  assert.equal(all.tasks[0].status, 'cancelled');
  assert.equal(all.tasks[1].unchanged, true);
  assert.equal(all.tasks[1].responseText, undefined);
  const full = (await wait(all.tasks, { full: true })).tasks[1];
  assert.equal(full.responseText, 'final answer');
  assert.ok(full.toolCallSummary.recentCalls);
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'codex/tasks', two.taskId + '.result.json')));
  assert.equal(saved.cursor, undefined);
  assert.deepEqual(saved.toolCallSummary, full.toolCallSummary);
  await b('codex_session', { action: 'close', session_id: two.sessionId });
  const resumed = await a('codex_task_run', { session_id: two.sessionId, prompt: 'again', wait_seconds: 0 });
  assert.equal(resumed.sandbox, 'read-only');
  assert.equal(resumed.sessionId, two.sessionId);
  await a('codex_task_control', control(resumed, 'finish'));
  const lost = path.join(root, 'codex/tasks', one.taskId + '.result.json');
  fs.renameSync(lost, lost + '.saved');
  const [recovered] = (await connect()('orch_tasks_wait', { tasks: [{ task_id: one.taskId }] })).tasks;
  assert.equal(recovered.status, 'cancelled');
  assert.equal(recovered.resultMissing, true);
  assert.equal(recovered.cancellation.state, 'completed');
  assert.equal(fs.existsSync(lost), false);
});

test('增量预览按 UTF-8 完整行推进，限制成功输出，保留错误和正式结果', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-delta-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'events.jsonl');
  const store = { taskLogPath: () => file };
  const detail = { taskId: 'task-a', executor: 'codex', sessionId: 'session-1', status: 'running', logPath: file };
  const event = text => JSON.stringify({ type: 'assistant_text', text }) + '\n';
  fs.writeFileSync(file, event('已收到') + event('新消息').trimEnd());
  const first = receipt(detail, store);
  assert.equal(first.progressText, '已收到');
  fs.appendFileSync(file, '\n' + JSON.stringify({ type: 'tool_result', status: 'completed', outputPreview: 'private-output' }) + '\n');
  const second = receipt(detail, store, first.cursor);
  assert.equal(second.progressText, '新消息');
  assert.ok(!JSON.stringify(second).includes('private-output'));
  fs.appendFileSync(file, event('x'.repeat(70000)) + event('末尾') +
    JSON.stringify({ type: 'tool_result', status: 'failed', outputPreview: 'failure' }) + '\n');
  const tail = receipt(detail, store, second.cursor);
  assert.ok(tail.progressTruncated);
  assert.equal(tail.progressText, '末尾');
  assert.equal(tail.tools[0].error, 'failure');
  const failed = { ...detail, status: 'failed', error: 'blocked', responseText: 'details', responseTruncated: false };
  const result = receipt(failed, store, tail.cursor);
  assert.equal(result.responseText, 'details');
  assert.equal(receipt(failed, store, result.cursor).error, 'blocked');
  assert.equal(receipt(failed, store, result.cursor, true).responseText, 'details');
});
