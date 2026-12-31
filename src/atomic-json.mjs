import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

export function publish(file, value, exclusive = false, options = {}) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  let published = false;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
    if (exclusive) fs.linkSync(tmp, file);
    else {
      // Windows 上短暂的文件占用可能阻止替换，重试期间始终保留原文件。
      const { retries = 7, delayMs = 15 } = options;
      for (let attempt = 0; ; attempt++) {
        try {
          fs.renameSync(tmp, file);
          break;
        } catch (err) {
          if (!['EPERM', 'EBUSY', 'EACCES'].includes(err.code) ||
              !Number.isSafeInteger(retries) || attempt >= retries) throw err;
          if (delayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(45, delayMs * (attempt + 1)));
        }
      }
    }
    published = true;
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch (cleanupErr) {
      if (published) {
        console.error(`原子发布已完成，但清理临时文件失败：${tmp} (${cleanupErr.message})`);
      }
    }
  }
}
