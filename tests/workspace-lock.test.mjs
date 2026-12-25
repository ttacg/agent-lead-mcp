/**
 * 工作区目录互斥锁单元测试：
 * 覆盖同目录互斥、父子目录重叠互斥、独立目录并发允许、僵尸进程锁自动回收。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WorkspaceLockManager } from '../src/workspace-lock.mjs';

test('同目录及父子重叠目录互斥，独立目录允许并发', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdl-lock-'));
  try {
    const lockDir = path.join(root, 'locks');
    const dirA = path.join(root, 'proj-a');
    const dirAChild = path.join(dirA, 'sub');
    const dirB = path.join(root, 'proj-b');
    fs.mkdirSync(dirAChild, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    const mgr = new WorkspaceLockManager(lockDir);
    mgr.acquire({ taskId: 't1', sessionId: 's1', cwd: dirA });

    // 同目录冲突
    assert.throws(
      () => mgr.acquire({ taskId: 't2', sessionId: 's2', cwd: dirA }),
      (err) => err.code === 'WORKSPACE_BUSY',
    );

    // 子目录重叠冲突
    assert.throws(
      () => mgr.acquire({ taskId: 't3', sessionId: 's3', cwd: dirAChild }),
      (err) => err.code === 'WORKSPACE_BUSY',
    );

    // 父目录重叠冲突
    assert.throws(
      () => mgr.acquire({ taskId: 't4', sessionId: 's4', cwd: root }),
      (err) => err.code === 'WORKSPACE_BUSY',
    );

    // 不重叠目录允许获取
    mgr.acquire({ taskId: 't5', sessionId: 's5', cwd: dirB });

    // 释放 t1 后可重新获取
    assert.equal(mgr.release('t1'), true);
    mgr.acquire({ taskId: 't6', sessionId: 's6', cwd: dirAChild });
    mgr.releaseAll();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('跨进程僵尸锁会被自动回收', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdl-stale-'));
  try {
    const lockDir = path.join(root, 'locks');
    const proj = path.join(root, 'proj');
    fs.mkdirSync(lockDir, { recursive: true });
    fs.mkdirSync(proj, { recursive: true });

    const canonical = fs.realpathSync.native(proj);
    const staleFile = path.join(lockDir, 'stale.lock.json');
    fs.writeFileSync(
      staleFile,
      JSON.stringify({
        pid: 999999,
        taskId: 'dead-task',
        sessionId: 'dead-sess',
        cwd: canonical,
        compareKey: process.platform === 'win32' ? canonical.toLowerCase() : canonical,
        acquiredAt: new Date(Date.now() - 60000).toISOString(),
      }),
      'utf8',
    );

    const mgr = new WorkspaceLockManager(lockDir);
    mgr.acquire({ taskId: 'fresh-task', sessionId: 's1', cwd: proj });
    assert.equal(fs.existsSync(staleFile), false);
    mgr.releaseAll();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('工作区读写锁：read+read 并发放行，read/write 与 write/write 互斥，旧锁默认 write', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdl-rwlock-'));
  try {
    const lockDir = path.join(root, 'locks');
    const dirA = path.join(root, 'repo');
    const dirAChild = path.join(dirA, 'src');
    fs.mkdirSync(dirAChild, { recursive: true });

    const mgr = new WorkspaceLockManager(lockDir);
    // 1. 多个共享读锁允许在同目录与父子目录并发
    const r1 = mgr.acquire({ taskId: 'r1', sessionId: 's1', cwd: dirA, mode: 'read', executor: 'dsh' });
    const r2 = mgr.acquire({ taskId: 'r2', sessionId: 's2', cwd: dirAChild, mode: 'read', executor: 'codex' });
    assert.equal(r1.mode, 'read');
    assert.equal(r2.mode, 'read');
    assert.equal(mgr.listActiveLocks().length, 2);

    // 2. 存在读锁时，重叠目录写锁应互斥
    assert.throws(
      () => mgr.acquire({ taskId: 'w1', sessionId: 's3', cwd: dirA, mode: 'write' }),
      (err) => err.code === 'WORKSPACE_BUSY' && /read 锁/.test(err.message),
    );

    mgr.release('r1');
    mgr.release('r2');

    // 3. 写入无 mode 字段的历史存活锁，默认按 write 处理（阻断新的 read）
    const canonical = fs.realpathSync.native(dirA);
    fs.writeFileSync(
      path.join(lockDir, 'legacy-live.lock.json'),
      JSON.stringify({
        pid: process.pid,
        taskId: 'legacy-w',
        sessionId: 'legacy-s',
        cwd: canonical,
        compareKey: process.platform === 'win32' ? canonical.toLowerCase() : canonical,
        acquiredAt: new Date().toISOString(),
      }),
      'utf8',
    );
    assert.throws(
      () => mgr.acquire({ taskId: 'r3', sessionId: 's4', cwd: dirAChild, mode: 'read' }),
      (err) => err.code === 'WORKSPACE_BUSY' && /write 锁/.test(err.message),
    );
    mgr.releaseAll();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
