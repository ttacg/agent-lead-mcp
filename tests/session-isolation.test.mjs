import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  resolveCodexEphemeral,
  resolveCodexLogDir,
  resolveOpenCodeDataDir,
  resolveOpenCodeIsolateData,
} from '../src/config.mjs';
import { prepareOpenCodeIsolationEnv } from '../src/opencode-isolation.mjs';
import { CodexClient, supportsCodexLogDir } from '../src/codex-client.mjs';
import { DeepSeekOrchestrator } from '../src/orchestrator.mjs';

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function attachMockCodexRpc(client, { onRequest } = {}) {
  const rpcCalls = [];
  client.start = async () => {};
  client.isAlive = () => true;
  client.stop = async () => {};
  client.rpc.initialized = true;
  client.rpc.request = async (method, params, options) => {
    rpcCalls.push({ method, params, options });
    if (onRequest) {
      const handled = await onRequest(method, params, options);
      if (handled !== undefined) return handled;
    }
    if (method === 'model/list') {
      return { data: [{ model: 'test-model', inputModalities: ['text'], supportedReasoningEfforts: [] }], nextCursor: null };
    }
    if (method === 'thread/start') {
      return { thread: { id: 'thr-eph-1', ephemeral: Boolean(params.ephemeral) }, model: 'test-model', reasoningEffort: null };
    }
    if (method === 'thread/resume') {
      return { thread: { id: params.threadId }, model: 'test-model', reasoningEffort: null };
    }
    if (method === 'thread/unsubscribe') {
      return {};
    }
    return {};
  };
  return rpcCalls;
}

test('config: 会话隔离与日志导流环境变量解析及优先级', () => {
  assert.equal(resolveCodexEphemeral({}), true);
  assert.equal(resolveCodexEphemeral({ AGENT_LEAD_CODEX_EPHEMERAL: '0', GEMINI_CODEX_EPHEMERAL: '1' }), false);
  assert.equal(resolveCodexEphemeral({ GEMINI_CODEX_EPHEMERAL: 'false' }), false);
  assert.equal(resolveCodexEphemeral({ AGENT_LEAD_CODEX_EPHEMERAL: 'TRUE' }), true);
  assert.equal(resolveCodexEphemeral({ AGENT_LEAD_CODEX_EPHEMERAL: ' off ' }), false);
  assert.equal(resolveCodexEphemeral({ AGENT_LEAD_CODEX_EPHEMERAL: 'yes' }), true);
  assert.throws(() => resolveCodexEphemeral({ AGENT_LEAD_CODEX_EPHEMERAL: 'maybe' }), /布尔值/);

  const fallback = path.join(os.tmpdir(), 'alm-log-fallback');
  assert.equal(resolveCodexLogDir({}, fallback), fallback);
  assert.equal(resolveCodexLogDir({ AGENT_LEAD_CODEX_LOG_DIR: 'off' }, fallback), null);
  assert.equal(resolveCodexLogDir({ AGENT_LEAD_CODEX_LOG_DIR: '0' }, fallback), null);
  assert.equal(resolveCodexLogDir({ GEMINI_CODEX_LOG_DIR: 'none' }, fallback), null);
  assert.equal(resolveCodexLogDir({ AGENT_LEAD_CODEX_LOG_DIR: 'false' }, fallback), null);
  const customLog = path.join(os.tmpdir(), 'alm-custom-logs');
  assert.equal(
    resolveCodexLogDir({ AGENT_LEAD_CODEX_LOG_DIR: customLog, GEMINI_CODEX_LOG_DIR: 'off' }, fallback),
    path.resolve(customLog),
  );
  assert.equal(
    resolveCodexLogDir({ GEMINI_CODEX_LOG_DIR: customLog }, fallback),
    path.resolve(customLog),
  );

  assert.equal(resolveOpenCodeIsolateData({}), true);
  assert.equal(resolveOpenCodeIsolateData({ AGENT_LEAD_OPENCODE_ISOLATE_DATA: '0', GEMINI_OPENCODE_ISOLATE_DATA: '1' }), false);
  assert.equal(resolveOpenCodeIsolateData({ GEMINI_OPENCODE_ISOLATE_DATA: 'no' }), false);
  assert.throws(() => resolveOpenCodeIsolateData({ AGENT_LEAD_OPENCODE_ISOLATE_DATA: '2' }), /布尔值/);

  const dataFallback = path.join(os.tmpdir(), 'alm-oc-fallback');
  const customData = path.join(os.tmpdir(), 'alm-oc-custom');
  assert.equal(resolveOpenCodeDataDir({}, dataFallback), dataFallback);
  assert.equal(
    resolveOpenCodeDataDir({ AGENT_LEAD_OPENCODE_DATA_DIR: customData, GEMINI_OPENCODE_DATA_DIR: dataFallback }, dataFallback),
    path.resolve(customData),
  );
  assert.equal(resolveOpenCodeDataDir({ GEMINI_OPENCODE_DATA_DIR: customData }, dataFallback), path.resolve(customData));
});

test('CodexClient: 默认启用 ephemeral 与 --log-dir，关闭或重启后隐藏失效无痕会话并友好报错', async (t) => {
  const root = makeTempDir(t, 'alm-codex-iso-');
  const stateDir = path.join(root, 'codex');
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd, { recursive: true });

  const c1 = new CodexClient({ stateDir, executable: 'codex' });
  const expectedLogDir = path.join(stateDir, 'logs', c1.instanceId);
  assert.equal(c1.ephemeral, true);
  assert.equal(c1.logDir, expectedLogDir);
  assert.equal(fs.existsSync(expectedLogDir), true);

  const appServerIdx = c1.rpc.args.indexOf('app-server');
  assert.ok(appServerIdx >= 0);
  assert.equal(c1.rpc.args[appServerIdx + 1], '--log-dir');
  assert.equal(c1.rpc.args[appServerIdx + 2], expectedLogDir);

  const calls1 = attachMockCodexRpc(c1);
  const opened = await c1.request('session/new', { cwd });
  assert.equal(opened.sessionId, 'thr-eph-1');
  const startCall = calls1.find((c) => c.method === 'thread/start');
  assert.equal(startCall.params.ephemeral, true);
  assert.equal(c1.getSavedSessionMeta('thr-eph-1').ephemeral, true);

  // 同进程内仍可在内存中列出
  const listedAlive = await c1.request('session/list', { cwd });
  assert.equal(listedAlive.sessions.length, 1);

  // 关闭后内存中已移除，session/list 应自动隐藏且显式 resume 给出友好引导
  await c1.request('session/close', { sessionId: 'thr-eph-1' });
  assert.equal(fs.existsSync(path.join(stateDir, 'threads', 'thr-eph-1.json')), false);
  const listedAfterClose = await c1.request('session/list', { cwd });
  assert.equal(listedAfterClose.sessions.length, 0);
  await assert.rejects(
    () => c1.request('session/resume', { sessionId: 'thr-eph-1', cwd }),
    /无痕会话（ephemeral）.*AGENT_LEAD_CODEX_EPHEMERAL=0/,
  );
  assert.equal(calls1.some((c) => c.method === 'thread/resume'), false);

  // 模拟进程重启后新建客户端，同样不可见且不可恢复
  const c2 = new CodexClient({ stateDir, executable: 'codex' });
  const calls2 = attachMockCodexRpc(c2);
  const listedRestart = await c2.request('session/list', { cwd });
  assert.equal(listedRestart.sessions.length, 0);
  await assert.rejects(
    () => c2.request('session/resume', { sessionId: 'thr-eph-1', cwd }),
    /无痕会话（ephemeral）.*handoff_from/,
  );
  assert.equal(calls2.some((c) => c.method === 'thread/resume'), false);
});

test('CodexClient: ephemeral=false 且 logDir=null 时不传 ephemeral 与 --log-dir，支持跨重启 resume', async (t) => {
  const root = makeTempDir(t, 'alm-codex-persist-');
  const stateDir = path.join(root, 'codex');
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd, { recursive: true });

  const c1 = new CodexClient({ stateDir, executable: 'codex', ephemeral: false, logDir: null });
  assert.equal(c1.ephemeral, false);
  assert.equal(c1.logDir, null);
  assert.equal(c1.rpc.args.includes('--log-dir'), false);

  const calls1 = attachMockCodexRpc(c1, {
    onRequest: (method) => (method === 'thread/start' ? { thread: { id: 'thr-persist-1' }, model: 'test-model' } : undefined),
  });
  await c1.request('session/new', { cwd });
  assert.equal('ephemeral' in calls1.find((c) => c.method === 'thread/start').params, false);
  assert.equal(c1.getSavedSessionMeta('thr-persist-1').ephemeral, false);

  const c2 = new CodexClient({ stateDir, executable: 'codex', ephemeral: false, logDir: null });
  const calls2 = attachMockCodexRpc(c2);
  const listed = await c2.request('session/list', { cwd });
  assert.equal(listed.sessions.length, 1);
  const resumed = await c2.request('session/resume', { sessionId: 'thr-persist-1', cwd });
  assert.equal(resumed.sessionId, 'thr-persist-1');
  assert.equal(calls2.some((c) => c.method === 'thread/resume'), true);
});

test('prepareOpenCodeIsolationEnv: 目录隔离、auth.json 同步/跳过、开关关闭与自定义目录', (t) => {
  const root = makeTempDir(t, 'alm-oc-iso-');
  const stateDir = path.join(root, 'state');
  const fakeHome = path.join(root, 'home');
  const srcAuthDir = path.join(fakeHome, '.local', 'share', 'opencode');
  const srcAuthFile = path.join(srcAuthDir, 'auth.json');

  // 1. 默认开启且尚无 auth.json
  const res1 = prepareOpenCodeIsolationEnv({ stateDir, env: {}, homeDir: fakeHome });
  assert.equal(res1.enabled, true);
  assert.equal(res1.authSynced, false);
  assert.equal(res1.dataHome, path.join(stateDir, 'opencode', 'data'));
  assert.equal(res1.stateHome, path.join(stateDir, 'opencode', 'state'));
  assert.deepEqual(Object.keys(res1.env).sort(), ['XDG_DATA_HOME', 'XDG_STATE_HOME']);
  assert.equal(fs.existsSync(path.join(res1.dataHome, 'opencode')), true);
  assert.equal(fs.existsSync(res1.stateHome), true);

  // 2. 出现 auth.json 后首次同步 -> authSynced=true；再次调用内容未变 -> authSynced=false
  fs.mkdirSync(srcAuthDir, { recursive: true });
  fs.writeFileSync(srcAuthFile, '{"token":"v1"}', 'utf8');
  const res2 = prepareOpenCodeIsolationEnv({ stateDir, env: {}, homeDir: fakeHome });
  const dstAuthFile = path.join(res2.dataHome, 'opencode', 'auth.json');
  assert.equal(res2.authSynced, true);
  assert.equal(fs.readFileSync(dstAuthFile, 'utf8'), '{"token":"v1"}');

  const res3 = prepareOpenCodeIsolationEnv({ stateDir, env: {}, homeDir: fakeHome });
  assert.equal(res3.authSynced, false);

  // 3. auth.json 内容变化后自动更新
  fs.writeFileSync(srcAuthFile, '{"token":"v2"}', 'utf8');
  const res4 = prepareOpenCodeIsolationEnv({ stateDir, env: {}, homeDir: fakeHome });
  assert.equal(res4.authSynced, true);
  assert.equal(fs.readFileSync(dstAuthFile, 'utf8'), '{"token":"v2"}');

  // 4. 同路径时跳过自拷贝
  const customBase = path.join(root, 'same-base');
  const sameDataHome = path.join(customBase, 'data');
  const sameAuthFile = path.join(sameDataHome, 'opencode', 'auth.json');
  fs.mkdirSync(path.dirname(sameAuthFile), { recursive: true });
  fs.writeFileSync(sameAuthFile, '{"token":"same"}', 'utf8');
  const resSame = prepareOpenCodeIsolationEnv({
    stateDir,
    env: { AGENT_LEAD_OPENCODE_DATA_DIR: customBase, XDG_DATA_HOME: sameDataHome },
    homeDir: fakeHome,
  });
  assert.equal(resSame.enabled, true);
  assert.equal(resSame.authSynced, false);
  assert.equal(fs.readFileSync(sameAuthFile, 'utf8'), '{"token":"same"}');

  // 5. 关闭开关返回空 env
  const resOff = prepareOpenCodeIsolationEnv({
    stateDir,
    env: { AGENT_LEAD_OPENCODE_ISOLATE_DATA: '0' },
    homeDir: fakeHome,
  });
  assert.deepEqual(resOff, { enabled: false, env: {}, dataHome: null, stateHome: null, authSynced: false });

  // 6. 自定义隔离目录生效
  const customDir = path.join(root, 'custom-oc');
  const resCustom = prepareOpenCodeIsolationEnv({
    stateDir,
    env: { AGENT_LEAD_OPENCODE_DATA_DIR: customDir },
    homeDir: fakeHome,
  });
  assert.equal(resCustom.dataHome, path.join(customDir, 'data'));
  assert.equal(resCustom.stateHome, path.join(customDir, 'state'));
});

// 以 Node 预加载脚本模拟独立 CLI，实际走子进程、stdin/stdout 与 SQLite WAL。
function makeAuthFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-auth-'));
  const sourceHome = path.join(root, 'source');
  const stateDir = path.join(root, 'lead');
  const script = path.join(root, 'auth.cjs');
  const calls = path.join(root, 'calls');
  fs.mkdirSync(path.join(sourceHome, 'opencode'), { recursive: true });
  const db = new DatabaseSync(path.join(sourceHome, 'opencode', 'opencode.db'));
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE credential(integration_id TEXT PRIMARY KEY, value TEXT, active INTEGER);
    INSERT INTO credential VALUES ('opencode-go', 'private-test-value', 1);`);
  fs.writeFileSync(script, `
    const fs = require('node:fs');
    const path = require('node:path');
    const { DatabaseSync } = require('node:sqlite');
    const { XDG_DATA_HOME, XDG_STATE_HOME, CALLS, FAIL } = process.env;
    const [, command, action, flag] = process.argv;
    if (path.basename(command) !== 'auth' || flag !== '--standalone') process.exit(2);
    fs.appendFileSync(CALLS, action + ' ');
    if (FAIL === 'legacy') {
      console.error('Unknown argument: standalone');
      process.exit(1);
    }
    const db = new DatabaseSync(path.join(XDG_DATA_HOME, 'opencode', 'opencode.db'));
    if (action === 'export') {
      const row = db.prepare('SELECT * FROM credential').get();
      fs.writeSync(1, JSON.stringify(row));
    } else {
      if (XDG_STATE_HOME !== path.join(path.dirname(XDG_DATA_HOME), 'state')) process.exit(3);
      const row = JSON.parse(fs.readFileSync(0, 'utf8'));
      if (FAIL === 'import') {
        console.error(row.value);
        process.exit(4);
      }
      db.exec('CREATE TABLE IF NOT EXISTS credential(integration_id TEXT PRIMARY KEY, value TEXT, active INTEGER)');
      if (!FAIL) db.prepare('INSERT OR REPLACE INTO credential VALUES (?, ?, 1)').run(row.integration_id, row.value);
    }
    db.close();
    process.exit(0);
  `);
  const env = {
    XDG_DATA_HOME: sourceHome, CALLS: calls,
    NODE_OPTIONS: `--require="${script.replaceAll('\\', '/')}"`,
  };
  const prepare = (executable = process.execPath) => prepareOpenCodeIsolationEnv({ stateDir, env, executable });
  return { db, env, prepare, calls, stateDir };
}

test('OpenCode SQLite: WAL 同步、跳过未变内容、源更新及目标凭据丢失后恢复', t => {
  const { db, prepare, calls } = makeAuthFixture(t);
  const result = prepare();
  assert.equal(result.authSynced, true);
  assert.doesNotMatch(JSON.stringify(result), /private-test-value/);
  assert.equal(prepare().authSynced, false);
  assert.equal(fs.readFileSync(calls, 'utf8'), 'export import ');
  db.exec("UPDATE credential SET value = 'rotated'");
  assert.equal(prepare().authSynced, true);
  const target = new DatabaseSync(path.join(result.dataHome, 'opencode', 'opencode.db'));
  try {
    assert.equal(target.prepare('SELECT value FROM credential').get().value, 'rotated');
    target.exec('DELETE FROM credential');
  } finally {
    target.close();
  }
  assert.equal(prepare().authSynced, true);
  assert.equal(prepare().authSynced, false);
});

test('OpenCode SQLite: CLI 缺失或不支持时降级，导入错误脱敏并校验实际写入', t => {
  const { env, prepare } = makeAuthFixture(t);
  assert.equal(prepare(path.join(env.XDG_DATA_HOME, 'missing')).authSynced, false);
  env.FAIL = 'legacy';
  assert.equal(prepare().authSynced, false);
  env.FAIL = 'import';
  assert.throws(() => prepare(), error => {
    assert.doesNotMatch(error.stack + JSON.stringify(error), /private-test-value/);
    return /auth import --standalone failed \(4\)/.test(error.message);
  });
  env.FAIL = 'noop';
  assert.throws(() => prepare(), /credential verification failed/);
});

test('supportsCodexLogDir: 探测新旧版本与异常降级，并缓存结果', () => {
  const cache = new Map();
  let calls = 0;
  const mockExec = (bin) => {
    calls += 1;
    if (bin === 'codex-new') return 'Options:\n  --log-dir <DIR>  Directory for logs\n  --listen <URL>\n';
    if (bin === 'codex-old') return 'Options:\n  --listen <URL>\n';
    const err = new Error('spawn ENOENT');
    err.stderr = 'not found';
    throw err;
  };

  assert.equal(supportsCodexLogDir({ executable: 'codex-new', execFileSync: mockExec, cache }), true);
  assert.equal(supportsCodexLogDir({ executable: 'codex-new', execFileSync: mockExec, cache }), true);
  assert.equal(calls, 1);

  assert.equal(supportsCodexLogDir({ executable: 'codex-old', execFileSync: mockExec, cache }), false);
  assert.equal(supportsCodexLogDir({ executable: 'codex-old', execFileSync: mockExec, cache }), false);
  assert.equal(calls, 2);

  assert.equal(supportsCodexLogDir({ executable: 'codex-missing', execFileSync: mockExec, cache }), false);
  assert.equal(calls, 3);

  // 冷启动偶发超时不写入负面缓存，恢复后应重新探测并命中支持
  let flaked = false;
  const flakyExec = () => {
    calls += 1;
    if (!flaked) {
      flaked = true;
      const err = new Error('timed out');
      err.code = 'ETIMEDOUT';
      throw err;
    }
    return 'Options:\n  --log-dir <DIR>\n';
  };
  assert.equal(supportsCodexLogDir({ executable: 'codex-flaky', execFileSync: flakyExec, cache }), false);
  assert.equal(cache.has('codex-flaky'), false);
  assert.equal(supportsCodexLogDir({ executable: 'codex-flaky', execFileSync: flakyExec, cache }), true);
  assert.equal(cache.get('codex-flaky'), true);
  assert.equal(calls, 5);
});

test('CodexClient.start: 自动探测老版本降级省略 --log-dir，新版本保留 --log-dir', async (t) => {
  const root = makeTempDir(t, 'alm-codex-logdir-probe-');
  const oldState = path.join(root, 'old');
  const newState = path.join(root, 'new');

  const oldClient = new CodexClient({
    stateDir: oldState,
    executable: 'codex-old-probe-test',
    execFileSync: () => 'Usage: codex app-server --listen <URL>',
  });
  let oldArgs = null;
  oldClient.rpc.start = async () => { oldArgs = [...oldClient.rpc.args]; return {}; };
  oldClient.rpc.notify = () => {};
  await oldClient.start();
  assert.equal(oldClient.logDirActive, false);
  assert.equal(oldArgs.includes('--log-dir'), false);
  assert.equal(oldArgs.includes('app-server'), true);

  const newClient = new CodexClient({
    stateDir: newState,
    executable: 'codex-new-probe-test',
    execFileSync: () => 'Usage: codex app-server --log-dir <DIR> --listen <URL>',
  });
  let newArgs = null;
  newClient.rpc.start = async () => { newArgs = [...newClient.rpc.args]; return {}; };
  newClient.rpc.notify = () => {};
  await newClient.start();
  assert.equal(newClient.logDirActive, true);
  const idx = newArgs.indexOf('--log-dir');
  assert.ok(idx > newArgs.indexOf('app-server'));
  assert.equal(newArgs[idx + 1], path.join(newState, 'logs', newClient.instanceId));
});

test('DeepSeekOrchestrator: ephemeral 会话豁免短 TTL 回收并遵循宽上限与显式 0', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alm-eph-evict-'));
  const orchs = [];
  try {
    const dirs = ['d1', 'd2', 'd3', 'd4'].map((name) => {
      const dir = path.join(root, name);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    });

    const makeOrch = ({ maxIdleSessions, maxEphemeralIdleSessions, sessionIdleTtlMs }) => {
      let seq = 0;
      const closed = [];
      const orch = new DeepSeekOrchestrator({
        stateDir: path.join(root, `state-${Math.random().toString(36).slice(2)}`),
        executor: 'codex',
        maxIdleSessions,
        maxEphemeralIdleSessions,
        sessionIdleTtlMs,
        idleSweepIntervalMs: 0,
        clientFactory: () => ({
          start: async () => {},
          stop: async () => {},
          isAlive: () => true,
          initialized: true,
          notify: () => {},
          request: async (method, params) => {
            if (method === 'session/new') {
              seq += 1;
              return {
                sessionId: `ses-${seq}`,
                ephemeral: params.ephemeralMode ?? true,
                configOptions: [{ id: 'model', currentValue: 'test-model' }],
              };
            }
            if (method === 'session/close') {
              closed.push(params.sessionId);
              return {};
            }
            return {};
          },
        }),
      });
      orchs.push(orch);
      return { orch, closed };
    };

    // A. 短 TTL 下：ephemeral 豁免 TTL，durable 正常被回收
    const a = makeOrch({ maxIdleSessions: 1, maxEphemeralIdleSessions: 2, sessionIdleTtlMs: 1000 });
    const eph1 = await a.orch.openSession({ cwd: dirs[0] });
    const dur1 = await a.orch.openSession({ cwd: dirs[1] });
    a.orch.sessions.get(dur1.sessionId).ephemeral = false;
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
    a.orch.sessions.get(eph1.sessionId).lastUsedAt = twoHoursAgo;
    a.orch.sessions.get(dur1.sessionId).lastUsedAt = twoHoursAgo;
    // 触发一次新会话间接驱动回收，并等待 evictPromise 落定
    const eph2 = await a.orch.openSession({ cwd: dirs[2] });
    await a.orch.evictPromise;
    assert.equal(a.closed.includes(dur1.sessionId), true);
    assert.equal(a.closed.includes(eph1.sessionId), false);
    assert.equal(a.orch.sessions.has(eph1.sessionId), true);
    assert.equal(a.orch.sessions.has(eph2.sessionId), true);

    // 第 3 个 ephemeral 超出宽上限 2 -> 仅淘汰最老的 eph1
    const eph3 = await a.orch.openSession({ cwd: dirs[3] });
    await a.orch.evictPromise;
    assert.equal(a.closed.includes(eph1.sessionId), true);
    assert.equal(a.orch.sessions.has(eph2.sessionId), true);
    assert.equal(a.orch.sessions.has(eph3.sessionId), true);

    // B. 显式 maxIdleSessions=0 仍立刻回收 ephemeral 闲置会话
    const b = makeOrch({ maxIdleSessions: 0, maxEphemeralIdleSessions: 2, sessionIdleTtlMs: 60_000 });
    const zeroEph = await b.orch.openSession({ cwd: dirs[0] });
    await b.orch.evictPromise;
    assert.equal(b.closed.includes(zeroEph.sessionId), true);
    assert.equal(b.orch.sessions.size, 0);
  } finally {
    await Promise.all(orchs.map((o) => o.shutdown()));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('OpenCode 并行冷启动只导入一次凭据并同步旧版文件', async t => {
  const { env, calls, stateDir } = makeAuthFixture(t);
  fs.writeFileSync(path.join(env.XDG_DATA_HOME, 'opencode', 'auth.json'), '{}');
  const script = `
    import { prepareOpenCodeIsolationEnv } from '${new URL('../src/opencode-isolation.mjs', import.meta.url)}';
    const options = JSON.parse(process.argv[1]);
    console.log(prepareOpenCodeIsolationEnv({ ...options, executable: process.execPath }).authSynced);
  `;
  const results = await Promise.all(Array.from({ length: 4 }, () =>
    promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, JSON.stringify({ env, stateDir })],
      { windowsHide: true, timeout: 20000 })));
  assert.deepEqual(results.map(r => r.stdout.trim()).sort(), ['false', 'false', 'false', 'true']);
  assert.equal(fs.readFileSync(calls, 'utf8'), 'export import ');
  assert.equal(fs.readFileSync(path.join(stateDir, 'opencode', 'data', 'opencode', 'auth.json'), 'utf8'), '{}');
});
