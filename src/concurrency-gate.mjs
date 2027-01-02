import path from 'node:path';
import { LeaseStore, describeOwner, waitForLease } from './workspace-lock.mjs';
import { resolveMaxConcurrentTasks, resolveMaxCodexTasks, resolveMaxOpenCodeTasks } from './config.mjs';

// 所有执行器传入同一个 locks 根目录；槽位独立于目录读写锁。
export class ConcurrencyGate extends LeaseStore {
  constructor(lockDir, {
    maxConcurrentTasks = resolveMaxConcurrentTasks(),
    maxCodexTasks = resolveMaxCodexTasks(),
    maxOpenCodeTasks = resolveMaxOpenCodeTasks(),
  } = {}) {
    super(path.join(lockDir, 'slots'));
    this.total = maxConcurrentTasks;
    this.limits = new Map([['codex', maxCodexTasks], ['opencode', maxOpenCodeTasks]]);
  }

  acquireSlot({ taskId, executor, cwd, sessionId, ...params }) {
    if (!taskId || !executor) throw new Error('并发槽位需要任务 ID 和执行器。');
    return this.gate(() => {
      const activeSlots = this.scan({ slots: true });
      const limit = this.limits.get(executor);
      const used = activeSlots.filter(slot => slot.executor === executor).length;
      if (activeSlots.some(slot => slot.taskId === taskId)) throw new Error('重复申请并发槽位：' + taskId);
      if ((this.total && activeSlots.length >= this.total) || (limit && used >= limit)) {
        const summary = activeSlots.map(describeOwner).join('；');
        throw Object.assign(new Error(
          `并发已满（全机 ${activeSlots.length}/${this.total || '不限'}，${executor} ${used}/${limit || '不限'}）：${summary}`),
          { code: 'CONCURRENCY_LIMIT_REACHED', activeSlots });
      }
      return this.saveLease({ taskId, executor, cwd, sessionId }, params, taskId);
    });
  }

  async acquireSlotAsync(params) {
    return waitForLease(() => this.acquireSlot(params), 'CONCURRENCY_LIMIT_REACHED', params.waitForSlotMs);
  }

  releaseSlot(taskId) {
    return this.release(taskId);
  }

  updateSlotMeta(taskId, patch) {
    return this.updateLockMeta(taskId, patch);
  }

  listActiveSlots() {
    return this.gate(() => this.scan({ slots: true }));
  }
}
