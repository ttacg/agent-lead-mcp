#!/usr/bin/env node
/**
 * 真实本机 DSH ACP 容错与安全边界验收：
 * 1. 并发目录互斥（WORKSPACE_BUSY）
 * 2. 真实在途任务的外部取消（原生 ACP session/cancel + 锁释放 + 确认延时副作用未落盘）
 * 3. 底层 DSH 进程意外崩溃后的自动重启与 session/resume 上下文恢复
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DeepSeekOrchestrator } from '../src/orchestrator.mjs';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gdl-resilience-'));
const stateDir = path.join(tempRoot, 'state');
const workspace = path.join(tempRoot, 'workspace');
const subDir = path.join(workspace, 'sub');
fs.mkdirSync(subDir, { recursive: true });

const orch = new DeepSeekOrchestrator({ stateDir });

try {
  console.log('[1/3] 验证真实长任务运行中的目录互斥与原生取消...');
  const opened = await orch.openSession({ cwd: workspace });

  // 发起一个带 15 秒延迟写入的真实任务，立即返回（waitSeconds=0）
  const running = await orch.runTask({
    sessionId: opened.sessionId,
    prompt:
      '请立即使用 pwsh 工具执行命令：`Start-Sleep -Seconds 15; Set-Content -Path "should-not-exist.txt" -Value "LEAKED"`，执行完再回复。',
    waitSeconds: 0,
    timeoutSeconds: 120,
  });
  assert.equal(running.status, 'running');

  // 确认父子重叠目录被互斥拦截
  await assert.rejects(
    () => orch.runTask({ cwd: subDir, prompt: '子目录并发探测', waitSeconds: 1 }),
    (err) => err.code === 'WORKSPACE_BUSY',
  );
  console.log('  ✓ 重叠子目录正确返回 WORKSPACE_BUSY');

  // 等待 3 秒让 DeepSeek 进入模型/工具执行，然后通过外部取消信号文件模拟 dsh-ctl cancel
  await new Promise((r) => setTimeout(r, 3000));
  orch.store.requestExternalCancel(running.taskId, 'live_acceptance_cancel');

  const cancelled = await orch.waitTask({ taskId: running.taskId, waitSeconds: 30 });
  console.log('  取消结果:', JSON.stringify({
    status: cancelled.status,
    durationSeconds: cancelled.durationSeconds,
    activeLocksAfterCancel: orch.locks.listActiveLocks().length,
  }));
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(orch.locks.listActiveLocks().length, 0);
  assert.equal(fs.existsSync(path.join(workspace, 'should-not-exist.txt')), false);
  console.log('  ✓ 外部取消成功生效、目录锁已释放且延时文件未生成');

  console.log('[2/3] 在真实会话写入上下文标记，随后强制杀死底层 DSH 进程模拟崩溃...');
  const seed = await orch.runTask({
    sessionId: opened.sessionId,
    prompt: '请记住恢复校验码 RECOVER_TOKEN_9042，只简短回复“已记住”，不要调用工具。',
    waitSeconds: 60,
  });
  assert.equal(seed.status, 'completed');

  // 强制杀死底层 ACP 子进程（模拟异常崩溃）
  const pidBefore = orch.client.child.pid;
  orch.client.child.kill('SIGKILL');
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(orch.client.isAlive(), false);
  console.log(`  ✓ 已模拟底层 DSH 进程崩溃（原 PID=${pidBefore}）`);

  console.log('[3/3] 携带原 sessionId 发送后续任务，验证自动重启并原生 resume 恢复上下文...');
  const recovered = await orch.runTask({
    sessionId: opened.sessionId,
    cwd: workspace,
    prompt: '请只回复你刚才记住的恢复校验码（不要调用工具）。',
    waitSeconds: 60,
  });
  const pidAfter = orch.client.child.pid;
  console.log('  恢复结果:', JSON.stringify({
    status: recovered.status,
    sessionId: recovered.sessionId,
    pidBefore,
    pidAfter,
    responseText: recovered.responseText,
  }));
  assert.equal(recovered.status, 'completed');
  assert.notEqual(pidAfter, pidBefore);
  assert.match(recovered.responseText, /RECOVER_TOKEN_9042/);
  console.log('✅ 真实取消、并发互斥与崩溃自动恢复验收全部通过！');
} finally {
  await orch.shutdown();
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
