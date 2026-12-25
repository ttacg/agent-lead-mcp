#!/usr/bin/env node
/**
 * 真实本机 DSH 0.2.2-rc.5 ACP 通道冒烟验收脚本。
 * 真实启动 `gemini-lead` profile，调用实际 OpenCode Go DeepSeek 模型完成：
 * 1. 新建会话 + 第一轮任务
 * 2. 同会话上下文续接（验证第二轮记得第一轮内容）
 * 3. 会话列出与优雅关闭
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DeepSeekOrchestrator } from '../src/orchestrator.mjs';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gdl-acp-live-'));
const stateDir = path.join(tempRoot, 'state');
const workspace = path.join(tempRoot, 'workspace');
fs.mkdirSync(workspace, { recursive: true });

const orch = new DeepSeekOrchestrator({ stateDir });

try {
  console.log('[1/4] 打开真实 DSH ACP 会话...');
  const opened = await orch.openSession({ cwd: workspace });
  console.log('会话已打开:', JSON.stringify(opened, null, 2));
  assert.ok(opened.sessionId);

  console.log('[2/4] 发送首轮真实任务（验证模型回复与工具可用）...');
  const turn1 = await orch.runTask({
    sessionId: opened.sessionId,
    prompt: '请记住口令 TOKEN_ALPHA_7391，并在当前目录创建一个文件 ping.txt，内容仅为 OK_7391，然后简短回复确认。',
    waitSeconds: 120,
    timeoutSeconds: 180,
  });
  console.log('首轮结果:', JSON.stringify({
    status: turn1.status,
    durationSeconds: turn1.durationSeconds,
    model: turn1.model,
    reasoningEffort: turn1.reasoningEffort,
    usage: turn1.usage,
    toolCallSummary: turn1.toolCallSummary,
    responseText: turn1.responseText,
  }, null, 2));
  assert.equal(turn1.status, 'completed');
  const pingContent = fs.readFileSync(path.join(workspace, 'ping.txt'), 'utf8').trim();
  assert.equal(pingContent, 'OK_7391');

  console.log('[3/4] 同会话续接（验证会话上下文保留）...');
  const turn2 = await orch.runTask({
    sessionId: opened.sessionId,
    prompt: '请只回复你上一轮记住的口令（不要调用工具）。',
    waitSeconds: 90,
    timeoutSeconds: 120,
  });
  console.log('二轮结果:', JSON.stringify({
    status: turn2.status,
    durationSeconds: turn2.durationSeconds,
    responseText: turn2.responseText,
  }, null, 2));
  assert.equal(turn2.status, 'completed');
  assert.match(turn2.responseText, /TOKEN_ALPHA_7391/);

  console.log('[4/4] 关闭会话并检查持久化列表...');
  await orch.closeSession(opened.sessionId);
  const listed = await orch.listSessions({ cwd: workspace });
  assert.ok(
    listed.persistedSessions.some((s) => s.sessionId === opened.sessionId),
    '关闭后会话应出现在持久化可恢复列表中',
  );
  console.log('✅ 真实 DSH ACP 通道冒烟验收全部通过！');
} finally {
  await orch.shutdown();
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
