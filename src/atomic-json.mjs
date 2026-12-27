import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

export function publish(file, value, exclusive = false) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  let published = false;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
    if (exclusive) fs.linkSync(tmp, file);
    else fs.renameSync(tmp, file);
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
