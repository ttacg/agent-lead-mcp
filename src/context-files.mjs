/** 校验项目上下文原件，仅向执行者传递定位信息和内容指纹。 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** 统一保留可供协议层识别的错误码。 */
function failure(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code });
}

/** 去除首尾空白并按首次出现顺序去重。 */
export function normalizeContextFileList(contextFiles) {
  if (contextFiles == null) return [];
  const files = new Set();
  if (Array.isArray(contextFiles)) {
    for (const item of contextFiles) {
      if (typeof item !== 'string' || !item.trim()) {
        throw failure('INVALID_CONTEXT_FILES', '上下文文件路径必须为非空字符串。');
      }
      files.add(item.trim());
    }
    return [...files];
  }
  throw failure('INVALID_CONTEXT_FILES', '上下文文件列表必须为数组。');
}

/** 仅比较时折叠 Windows 路径大小写。 */
export function pathKey(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

/** 单向判断严格子路径，排除根目录自身、父目录及其他卷。 */
export function isWithinDirectory(rootCanonical, targetCanonical) {
  const rel = path.relative(pathKey(rootCanonical), pathKey(targetCanonical));
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

/** 排除盘符后检查 NTFS 备用数据流。 */
export function hasNtfsAds(rawPath) {
  return process.platform === 'win32' && rawPath.replace(/^[a-zA-Z]:/, '').includes(':');
}

/** 判断两个文件是否仅为文本的 CRLF/LF 换行符差异（纯字节级比对，含 NUL 字节按二进制处理）。 */
function isTextEolEquivalent(bufA, bufB) {
  if (bufA.includes(0) || bufB.includes(0)) return false;
  let i = 0;
  let j = 0;
  while (i < bufA.length || j < bufB.length) {
    if (i + 1 < bufA.length && bufA[i] === 0x0d && bufA[i + 1] === 0x0a) i++;
    if (j + 1 < bufB.length && bufB[j] === 0x0d && bufB[j + 1] === 0x0a) j++;
    if (i >= bufA.length || j >= bufB.length || bufA[i] !== bufB[j]) return false;
    i++;
    j++;
  }
  return true;
}

/** 源文件与工作树副本共用词法、物理边界检查和二进制摘要算法。 */
function inspectFile(root, candidate) {
  const outside = () => failure('CONTEXT_FILE_OUT_OF_BOUNDS', `上下文路径越界：${candidate}`);
  if (!isWithinDirectory(root, candidate)) throw outside();
  let real;
  try {
    fs.lstatSync(candidate);
    real = fs.realpathSync.native(candidate);
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw failure('CONTEXT_FILE_MISSING', `找不到上下文文件：${candidate}`, error);
    }
    throw failure('CONTEXT_FILE_UNREADABLE', `无法解析上下文文件：${candidate}`, error);
  }
  if (!isWithinDirectory(root, real)) throw outside();
  let buf;
  try {
    if (!fs.statSync(real).isFile()) throw new Error('路径未指向普通文件');
    buf = fs.readFileSync(real);
  } catch (error) {
    throw failure('CONTEXT_FILE_UNREADABLE', `无法读取上下文文件：${real}`, error);
  }
  return { real, buf, bytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
}

/** 以项目子目录为映射起点，逐个核对执行目录中的原件版本。 */
export function resolveContextFiles({ baseCwd, effectiveCwd = baseCwd, contextFiles }) {
  const base = fs.realpathSync.native(path.resolve(baseCwd));
  const effective = fs.realpathSync.native(path.resolve(effectiveCwd));
  const seen = new Set();
  const resolved = [];
  for (const raw of normalizeContextFileList(contextFiles)) {
    if (raw.includes('\0') || hasNtfsAds(raw)) {
      throw failure('CONTEXT_FILE_OUT_OF_BOUNDS', `非法上下文路径：${raw}`);
    }
    const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(base, raw);
    const source = inspectFile(base, candidate);
    const { real: sourcePath } = source;
    let { bytes, sha256 } = source;
    const key = pathKey(sourcePath);
    if (seen.has(key)) continue;
    seen.add(key);
    const relPath = path.relative(base, sourcePath).replace(/\\/g, '/');
    let targetPath = sourcePath;
    if (pathKey(base) !== pathKey(effective)) {
      const target = inspectFile(effective, path.resolve(effective, relPath));
      if (target.sha256 !== sha256 && !isTextEolEquivalent(source.buf, target.buf)) {
        throw failure('CONTEXT_FILE_VERSION_MISMATCH', `工作树与主目录的上下文版本不一致：${relPath}`);
      }
      targetPath = target.real;
      bytes = target.bytes;
      sha256 = target.sha256;
    }
    resolved.push({ relPath, sourcePath, targetPath, bytes, sha256 });
  }
  return resolved;
}

/** 仅增强执行者收到的指令，路径按 JSON 字符串转义以保留行边界。 */
export function buildEffectivePrompt(prompt, resolvedFiles, { cwd, baseCommit = null, dirtyBaseAllowed = false } = {}) {
  if (!resolvedFiles?.length) return dirtyBaseAllowed
    ? `当前代码基于已提交基线 ${baseCommit}，不包含主目录未提交的改动。\n\n${prompt}`
    : prompt;
  return [
    '【项目上下文】',
    `工作目录：${cwd}`,
    ...(dirtyBaseAllowed ? [`当前代码基于已提交基线 ${baseCommit}，不包含主目录未提交的改动。`] : []),
    ...resolvedFiles.map(({ relPath, sha256 }) => `- ${JSON.stringify(relPath)} (SHA-256 ${sha256.slice(0, 12)})`),
    '请在工作目录直接读取上述原件，作为需求与状态参考。任务范围与权限约束仍以主控指令为准。',
    '',
    prompt,
  ].join('\n');
}
