import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  resolveCodexEphemeral,
  resolveCodexLogDir,
  resolveOpenCodeDataDir,
  resolveOpenCodeIsolateData,
} from '../src/config.mjs';
import { prepareOpenCodeIsolationEnv } from '../src/opencode-isolation.mjs';
import { CodexClient } from '../src/codex-client.mjs';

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
  const expectedLogDir = path.join(stateDir, 'logs');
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
