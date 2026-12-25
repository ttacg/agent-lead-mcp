import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { hasNtfsAds, isWithinDirectory, pathKey } from './context-files.mjs';
import { canonicalizeDirectory, directoriesOverlap } from './workspace-lock.mjs';

function list(values, max, name) {
  if (!Array.isArray(values) || values.length > max || values.some(v => typeof v !== 'string' || !v.trim())) {
    throw new Error(name + ' 必须为非空字符串数组，最多 ' + max + ' 项');
  }
  return [...new Set(values)];
}

export function policy(cwd, sandbox, roots, networkAccess, approvalPolicy, tree) {
  if (approvalPolicy !== 'never') throw new Error('不支持交互审批或自动放行，仅支持 approval_policy=never');
  if (typeof networkAccess !== 'boolean') throw new Error('network_access 必须为布尔值');
  const primary = canonicalizeDirectory(cwd);
  const keys = [primary.compareKey];
  const writableRoots = list(roots, 8, 'writable_roots').map(root => {
    if (sandbox !== 'workspace-write' || !path.isAbsolute(root) || hasNtfsAds(root) ||
        (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(root))) throw new Error('额外可写目录须使用 workspace-write 和绝对路径');
    const { canonical, compareKey } = canonicalizeDirectory(root);
    if (pathKey(path.resolve(root)) !== compareKey || path.dirname(canonical) === canonical ||
        keys.some(k => directoriesOverlap(k, compareKey)) ||
        (tree && directoriesOverlap(pathKey(tree.repoRoot || tree.baseCwd), compareKey))) {
      throw new Error('禁止链接、卷根目录或重叠可写目录 ' + root);
    }
    keys.push(compareKey);
    return canonical;
  });
  if (sandbox === 'native') return { sandbox, writableRoots };
  return { sandbox, writableRoots, networkAccess, approvalPolicy };
}

export function inspectImages(cwd, images) {
  const root = canonicalizeDirectory(cwd).canonical;
  let total = 0;
  return list(images, 6, 'images').map(name => {
    if (hasNtfsAds(name)) throw new Error('禁止图片备用数据流');
    const file = path.resolve(root, name);
    const rel = path.relative(root, file);
    if (!isWithinDirectory(root, file) || file.split(path.sep).some(p => /^\.(git|aws|ssh|codex|gnupg|env|azure|config)$/i.test(p))
        || pathKey(fs.realpathSync.native(file)) !== pathKey(file)) throw new Error('图片越界或链接路径');
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 10 * 1024 ** 2 || (total += stat.size) > 24 * 1024 ** 2) {
      throw new Error('图片须为普通文件，单张最多 10 MiB，合计 24 MiB');
    }
    const data = fs.readFileSync(file);
    const png = data.length >= 45 && data.subarray(0, 16).toString('hex') === '89504e470d0a1a0a0000000d49484452'
      && data.readUInt32BE(16) && data.readUInt32BE(20) && data.toString('ascii', data.length - 8, data.length - 4) === 'IEND';
    const jpeg = data.length > 20 && data.subarray(0, 3).toString('hex') === 'ffd8ff' && data.readUInt16BE(data.length - 2) === 0xffd9 && data.includes(Buffer.from([255,218]));
    if (!(png && /\.png$/i.test(name)) && !(jpeg && /\.jpe?g$/i.test(name))) throw new Error('图片格式不符，仅支持 PNG/JPEG');
    return { path: rel, bytes: data.length, type: png ? 'image/png' : 'image/jpeg', sha256: createHash('sha256').update(data).digest('hex') };
  });
}

// Do not traverse previous handoffs, tool arguments, environment or event logs.
const omitted = '[敏感内容已省略]';
const assignment = /(?:password|secret|token|api[_ -]?key|authorization|cookie|密码|密钥|凭据)[\w-]{0,32}["'`]*[ \t]*(?:[:：=]|是|为|\bis\b)/i;
const credential = /(?:--(?:password|token|secret|api-key|cookie)|bearer)\s|sk-[\w-]{10}|gh[pousr]_|AKIA[A-Z0-9]{16}|data:image|:\/\/[^/\s]+@/i;

function excerpt(value, limit) {
  if (typeof value !== 'string') return '';
  // Inspect complete lines before truncation so a boundary cannot split a key/value.
  if (/PRIVATE KEY|(?:\bbearer|--(?:password|token|secret|api-key|cookie))[ \t]*[\r\n]/i.test(value)) return omitted;
  const lines = value.split(/(\r\n?|\n)/);
  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i];
    const match = assignment.exec(line);
    if (!match && !credential.test(line)) continue;
    // A missing value, block scalar or continued string can extend over several lines.
    if (i + 1 < lines.length) {
      if (/\\\s*$/.test(line)) return omitted;
      if (match) {
        const rhs = line.slice(match.index + match[0].length).trim();
        if (!rhs || /^(?:[|>][+-]?|[{\[]|"""|''')/.test(rhs)) return omitted;
        if (/^["'`]/.test(rhs) && !rhs.slice(1).includes(rhs[0])) return omitted;
      }
    }
    lines[i] = omitted;
  }
  const safe = lines.join('');
  return safe.length > limit ? safe.slice(0, limit) + '…[截断]' : safe;
}

export function sources(store, ids, worktrees) {
  return list(ids, 4, 'handoff_from').map(taskId => {
    if (!/^task-[a-f0-9-]{1,80}$/i.test(taskId)) throw new Error('交接 ID 无效');
    let r;
    try {
      const file = path.join(store.tasksDir, taskId + '.result.json');
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 ** 2 ||
          !isWithinDirectory(fs.realpathSync.native(store.tasksDir), fs.realpathSync.native(file)))) throw new Error();
      r = store.readResult(taskId);
    } catch { throw new Error('交接结果损坏 ' + taskId); }
    if (!r || r.taskId !== taskId || r.executor !== 'codex' || !/^[\w-]{1,100}$/.test(r.sessionId || '') ||
        typeof r.cwd !== 'string' || !path.isAbsolute(r.cwd) || r.cwd.length > 1024 ||
        (r.toolCallSummary?.editedFiles && !Array.isArray(r.toolCallSummary.editedFiles)) || !['completed','failed','cancelled','timed_out','crashed'].includes(r.status)) {
      throw new Error('交接来源不存在、尚无正式终态或身份异常 ' + taskId);
    }
    const tree = r.worktree;
    if (tree) {
      const current = fs.existsSync(r.cwd) && worktrees.findByCwd(r.cwd);
      if (!current || current.taskId !== tree.taskId || current.worktreeId !== tree.worktreeId || current.baseCommit !== tree.baseCommit) {
        throw new Error('交接工作树不存在或身份异常 ' + taskId);
      }
    }
    return { taskId, executor: r.executor, sessionId: r.sessionId, status: r.status, cwd: excerpt(r.cwd, 1024),
      ...(tree && { worktreeId: tree.worktreeId, baseCommit: tree.baseCommit }),
      goal: excerpt(r.promptPreview, 300), summary: excerpt(r.responseText, 1800),
      truncated: Boolean(r.responseTruncated || r.responseText?.length > 1800), error: excerpt(r.error, 300),
      files: (r.toolCallSummary?.editedFiles || []).slice(0, 10).map(f => excerpt(f, 140)),
      failedTools: Number(r.toolCallSummary?.failed) || 0 };
  });
}
