# `agent-lead-mcp` 多窗口多并行可靠性与止血改造实施计划

> 创建日期：2027-01-01
> 目标：解决多 AGY 窗口 × 每窗口多并发任务（N 窗口多并行）下的并发稳定性与 4 项确定性小修，拆分为 2 个高内聚批次依次落地、独立验证并本地 `git commit`（禁止 `git push`）。

---

## 批次 1：底层跨进程锁、快照、冷启动隔离与进程树停止（P0 并发基石）

### 涉及文件与精确改动
1. **`src/config.mjs`**
   - 新增可配置并发上限与日志保留解析函数（支持 `AGENT_LEAD_*` 前缀，0 表示不限）：
     - `resolveMaxConcurrentTasks`（`AGENT_LEAD_MAX_CONCURRENT_TASKS`，默认 `6`）
     - `resolveMaxCodexTasks`（`AGENT_LEAD_MAX_CODEX_TASKS`，默认 `3`）
     - `resolveMaxOpenCodeTasks`（`AGENT_LEAD_MAX_OPENCODE_TASKS`，默认 `4`）
     - `resolveCodexLogRetentionDays`（`AGENT_LEAD_CODEX_LOG_RETENTION_DAYS`，默认 `7`）
   - 使用严格的 `parseNonNegativeInt`，兼容 `0` 值语义。
2. **`src/state-store.mjs`**
   - 生成进程级唯一 `instanceId`（可从构造参数注入或模块级 UUID），同时保留 `pid` 与进程 `startedAt`。
   - `writeSnapshot(snapshot)`：
     - 权威写入 `instances/<instanceId>.json`（含 `pid`、`instanceId`、`startedAt`、`updatedAt`）；
     - 公共兼容文件 `orchestrator-state.json` 降级为 best-effort 写入（捕获 `EPERM`/`EBUSY`/`EACCES` 等瞬态冲突仅返回/记录警告，**绝不抛错打断调用方启动流程**）。
   - `readSnapshot({ maxAgeMs = 0 } = {})`：
     - 兼容读取旧格式 `<pid>.json` 与新格式 `<instanceId>.json`，以及兼容根 `orchestrator-state.json`；
     - 支持短 TTL 缓存（如 `maxAgeMs > 0` 时复用近期快照，避免 N 窗口轮询 $O(N \times M)$ 读盘风暴）；
     - 清理已退出历史实例文件时同时兼容两种命名。
3. **`src/workspace-lock.mjs`**
   - `#gate(fn)`：SQLite 门禁打开时设置 `timeout: 10000` 并开启 `PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 10000;`，提升 N 进程并发稳定性。
   - 锁元数据扩展可选字段：`childPid`、`promptPreview`（截断至 120 字）、`label`、`ownerStartedAt`、`stopUnconfirmed`（布尔）。
   - `acquire(...)`：
     - 冲突错误消息可读化：优先展示占有者的 `executor`、`label`/`promptPreview`、`cwd`、`acquiredAt` 与 `pid`（以及 `stopUnconfirmed` 异常标记）。
     - 保持 `acquire()` 同步，新增 `async acquireAsync(params)` 支持 `waitForLockMs > 0` 非阻塞 `delay()` 等待（遇到 `WORKSPACE_BUSY` 时使用带随机抖动 jitter 的退避，例如 120~350ms，避免 N 进程惊群）。
     - 新增 `updateLockMeta(taskId, patch)`（便于子进程启动后回写 `childPid`）、`markStopUnconfirmed(taskId, details)` 与 `forceRelease(taskId)`：当子进程未确认停稳时，在锁文件上标记 `stopUnconfirmed: true`、记录 `childPid` 与原因并保留锁（即使原 MCP 进程稍后退出，若 `childPid` 仍存活也不自动删除僵尸锁，需人工或确认子进程退出后清理）。
     - 僵尸锁清理增强：检查 `meta.pid` 存活；若存在 `meta.childPid` 且仍存活（尤其 `stopUnconfirmed: true`），则视为活跃占位不删除。
   - 新增轻量跨进程 **`ConcurrencyGate`**（放在 `src/concurrency-gate.mjs` 或 `src/workspace-lock.mjs` 导出）：
     - 复用相同 SQLite 门禁 + 槽位文件目录（如 `locks/slots/`），检查全机总并发上限与按 `executor` 分上限（0 表示不限）；
     - 支持同步 `acquireSlot` / 异步带 jitter `acquireSlotAsync({ waitForSlotMs })`、`releaseSlot(taskId)` 与 `listActiveSlots()`；自动回收已死 PID（且无存活 `childPid`）的僵尸槽位；满槽抛出 `code: 'CONCURRENCY_LIMIT_REACHED'` 及当前占位摘要。
4. **`src/opencode-isolation.mjs`**
   - 在 `prepareOpenCodeIsolationEnv` 执行 SQLite 凭据同步与 `auth.json` 同步前，对 `path.join(baseDir, 'init.sqlite')` 加 SQLite `BEGIN IMMEDIATE` 跨进程短锁（`timeout: 10000`），持锁后再检查 `credentialHashes` / `auth.json` 是否已同步，彻底消除 N 窗口同时冷启动 OpenCode 并发跑 `opencode auth import --standalone` 撞库。
   - 严格保持 `7b7d68a` 的凭据脱敏、CLI 不支持降级与失败校验语义，不破坏任何既有 `tests/session-isolation.test.mjs` 测试。
5. **`src/acp-client.mjs` & `src/codex-client.mjs`**
   - `DshAcpClient.stop(graceMs, options)`：
     - Windows 平台下，在 `stdin.end()` + `SIGTERM` 后进程仍未退出时，在 `SIGKILL` 阶段额外执行 `taskkill /PID <pid> /T /F`（通过 `execFile` 异步调用、隐藏窗口、容错忽略“进程已不存在”），精准清理受托子进程及其孙子进程（如 `opencode serve`、测试/构建进程），再等待退出确认并准确返回 `{ stopped, timedOut, exitCode, signalCode, pid }`。
     - 暴露 `getChildPid()` 便于上层把 `childPid` 记入锁元数据。
   - `CodexClient`：
     - 默认 `--log-dir` 按实例分子目录（如 `path.join(stateDir, 'logs', instanceId)`），启动时温和清理超过保留天数（默认 7 天）的旧子目录（仅清理空/旧日志子目录，容错忽略占用）；保留显式 `AGENT_LEAD_CODEX_LOG_DIR` 覆盖能力与单测兼容。
     - `session/close`：若关闭的是无痕会话（`record?.ephemeral === true`），同步删除磁盘上对应的 `threads/<sessionId>.json`（忽略 `ENOENT`），避免历史无效文件堆积拖慢 `session/list`。
     - 失败命令/工具输出截断改造：在 `codex-client.mjs` 构造失败 `outputText` 时，不再只 `.slice(-1500)`，改为使用公共首尾保留截断函数（例如保留前 700 + 省略标记 + 后 700，共约 1500 字符），保留首部真正报错与尾部摘要。

### 批次 1 验收要求
- 补充针对上述新能力的单元测试，跑通 `npm test` 0 失败。
- 主控独立审查 `git diff` 并亲跑 `npm test` 验证后执行本地 `git commit`。

---

## 批次 2：编排层多并行、异步 Git、`orch_lease`、`ctl.mjs`、确定性小修与 N 进程压测

### 涉及文件与精确改动
1. **`src/worktree-manager.mjs`**
   - 新增共享辅助函数对主仓 `repoRoot` 加短跨进程 Git 管理锁（放在 `locks/git-repo/`），包裹 `create` 与 `cleanup` 中的基线原子读取（`baseBranch` + `baseCommit` + `dirty`）及 `git worktree add/remove`、`git branch` 操作。
   - 保留现有同步方法签名的向后兼容性，同时新增真正异步版本：`inspectRepoStatusAsync`、`createAsync`、`inspectAsync`、`listAsync`、`cleanupAsync`、`cleanupExpiredAsync`（底层使用 `execFile` Promise 替代 `execFileSync`，不阻塞 Node 事件循环）。
   - 修复 `list()` 与 `listAsync()` 的性能缺陷：**先读取轻量 `.meta.json` 按 `cwd` 过滤，再只对命中的 worktree 执行 `#review` / `inspect`**，不再全盘误扫其他项目。
2. **`src/context-files.mjs`**
   - 修复 `buildEffectivePrompt` Bug：当 `dirtyBaseAllowed === true` 且 `resolvedFiles` 为空时，仍然注入脏基线警告（告知基于已提交基线 `baseCommit`，不含主目录未提交改动）。
   - 保持有 `resolvedFiles` 时的现有格式兼容。
3. **`src/orchestrator.mjs`**
   - **跨进程会话所有权**：引入基于 `locks/sessions/` 的会话锁；`openSession` 与 `runTask` 在恢复/修改配置/启动前申请会话所有权；`reuse_latest=true` 优先匹配本实例空闲会话，若目标会话被其他进程持有则返回 `SESSION_BUSY`（附持有者信息）。
   - **调整 `runTask()` 顺序（先锁后改）**：
     - 在拿到工作区锁、桌面锁和全局并发槽位后，再做会话配置修改/持久化；
     - 修复 `openSession` 本地复用时修改 `sandbox` 未立刻落盘的问题（收紧为 `read-only` 时调用持久化保存）。
   - **支持 `waitForLockSeconds`**（可选参数，默认 `0`，上限 `120`）：工作区锁、桌面锁、并发槽位均支持异步带 jitter 短等；锁记录传入 `promptPreview`、`executor` 与启动后更新的 `childPid`。
   - **接入 `WorktreeManager` 异步方法**：在 `runTask()` 与 `#finishTask()` 巡检中改用异步 `createAsync` / `inspectRepoStatusAsync` / `inspectAsync` / `recordUsage`。
   - **发 prompt 前复核 `context_files` 哈希**：类似现有 `images` 复核，若加锁/启动期间文件发生变化则明确报错拒绝执行。
   - **停稳确认保锁**：
     - 专属执行器停止（`dedicated.stop(...)`）及 `shutdown()` 必须检查返回值的 `stopped` 字段；
     - 若 `stopped === false`，调用 `locks.markStopUnconfirmed(...)` / `desktopLocks.markStopUnconfirmed(...)` 保留锁并记入 `finalizeErrors` 与快照 warnings，绝不放锁给其他窗口！
   - **未知 `stopReason` 不静默判成功**：
     - 仅将已知正常终态（如 `'end_turn'`、`'completed'`、`'stop'` 等现有合法值）归类为 `'completed'`；未知 `stopReason` 归类为 `'unknown_stop'`（附带明确 warning/error，核对既有单测的 `stopReason` 样例确保零破坏）。
   - **失败工具输出首尾保留**：`#handleSessionUpdate` 处理 `tool_call_update` 且 `status === 'failed'` 时，使用首尾保留截断而非只 `.slice(-1500)`。
   - **关闭无痕会话清理**：`#evictIdleSessions()` 与 `closeSession()` 配合 `CodexClient` 清理已关闭无痕线程的磁盘 `.json`。
   - **实例级临时目录**：如未显式指定任务临时目录，可为子进程提供 `stateDir/tmp/<instanceId>` 子目录并在退出时回收（与 Codex `workspace-write` 的 `excludeTmpdirEnvVar` 行为兼容，仅对普通/native 环境注入）。
4. **`src/mcp-server.mjs`**
   - `codex_task_run` 与 `opencode_task_run` 新增可选参数 `wait_for_lock_seconds`（0~120，默认 0）。
   - 新增极简工具 **`orch_lease`**：
     - `action`: `'acquire' | 'release' | 'list'`
     - `scope`: `'workspace' | 'desktop'`（默认 `'workspace'`）
     - `cwd`: `scope='workspace'` 时必填绝对路径
     - `mode`: `'read' | 'write'`（默认 `'write'`）
     - `lease_id`: `release` 时必填
     - `label`: 可选说明（如 `"AGY 主控合并分支"`）
     - `wait_seconds`: 可选短等（0~120，默认 0）
     - 底层直接复用 `codex.locks` 与 `codex.desktopLocks`，与 Codex/OpenCode 完全互通，且在 `gracefulExit()` 时自动释放本进程持有的租约。
   - `orch_worktree` 改用 `worktrees.listAsync / cleanupAsync / cleanupExpiredAsync`，不阻塞事件循环。
   - `waitMultipleTasks`：每轮刷新按执行器仅读取一次带短 TTL 的聚合快照，避免 N 窗口轮询重复扫盘。
   - `orch_status` 增加返回当前全局并发槽位占用情况（`concurrencySlots`）。
5. **`src/ctl.mjs`**
   - `cancel`：不传 `taskId` 时，如果匹配到 **多于 1 个** running 任务，拒绝盲目取消并列出全部运行中的 `taskId`、项目和摘要（防止多窗口误杀）；仅剩 1 个时仍允许省略 ID。
   - `status`：新增 `--all` 参数（一屏同时汇总 `codex` 与活跃 ACP 执行器 `opencode`/`dsh` 的活跃实例、全部运行中任务、工作区锁、桌面锁、异常 `stop_unconfirmed` 锁与并发槽位）。
6. **`plugin/rules/AGENTS.md` 与 `plugin/skills/agent-lead/SKILL.md`**
   - 精简补充多窗口协作说明：`orch_lease`、`wait_for_lock_seconds` 与全局并发槽位环境变量说明。
   - 核对 `tests/open-source-readiness.test.mjs` 与 `tests/mcp-server.test.mjs`。
7. **新增 N 进程多并行集成压测：`tests/multi-window-concurrency.test.mjs`**
   - 启动 **4~5 个独立 `src/mcp-server.mjs` 子进程**共享同一临时 `stateDir`，实测：
     1. 多窗口跨项目并发派发任务，全部成功且快照无竞态回滚；
     2. 多个独立进程对**同一个 Git 仓库**并发 `isolation="worktree"` 建树与执行，零 `.git/*.lock` 冲突；
     3. 全局并发槽位上限生效 + 带 jitter 短等排队最终全部成功完成；
     4. 多进程并发调用 `prepareOpenCodeIsolationEnv` 同步 SQLite 凭据无撞库；
     5. 跨进程会话所有权冲突返回 `SESSION_BUSY`；
     6. `orch_lease` 与 Codex/OpenCode 工作区锁及桌面锁真实跨进程互斥；
     7. 模拟 `stop()` 返回 `stopped: false` 时锁标记 `stop_unconfirmed` 且绝不释放；
     8. `ctl cancel` 多运行任务拒绝无 ID 误杀 & `ctl status --all` 一屏聚合展示。

### 批次 2 验收要求
- 跑通全量 `npm test` 与 `node scripts/doctor.mjs`。
- 主控独立复核 `git diff` 并亲跑 `npm test` 与 `node scripts/doctor.mjs` 确认 0 失败。
- 执行本地 `git commit`（禁止 `git push`）。

---

## 约束与避坑
1. **向后兼容旧单测**：`WorktreeManager` 保留同步方法签名，新增 `*Async` 方法。
2. **保护 `7b7d68a` 的 OpenCode SQLite 凭据同步**：加跨进程锁时绝不泄露凭据 stdout/stderr。
3. **Windows `taskkill /T /F` 安全边界**：只对已知由本进程 spawn 且尚未退出的 `child.pid` 执行，捕获进程不存在退出码视为已退出，绝不按进程名误杀。
4. **只本地提交、绝不 `git push`**：不把 `.state/` 脏文件提交进仓库。
