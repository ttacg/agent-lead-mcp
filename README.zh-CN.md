# agent-lead-mcp

[English](README.md) | **简体中文**

[![CI](https://github.com/ttacg/agent-lead-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/ttacg/agent-lead-mcp/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.13.0-339933.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> **零依赖本地 MCP 多智能体编排器：并行驱动官方 Codex App Server 与 OpenCode (ACP)，内置跨进程 SQLite 读写互斥锁、Git Worktree 隔离与游标式增量等待。**

直接复用你本机已登录的 **Google Antigravity**、**Claude Code**、**Cursor**、**VS Code** 或 **Windsurf** 客户端与 CLI 登录态——无需额外 API Key 或中间代理层。

---

## 为什么做 `agent-lead-mcp`？

大多数多智能体封装只是用 `spawn` 调个 CLI、把大段 stdout 塞回上下文：两个任务同时改一个仓库就会互踩，长任务容易触发 MCP 超时，巨大的 diff 瞬间撑爆 Token。

`agent-lead-mcp` 仅使用纯 Node.js 原生 API 解决这些真实工程痛点：

| 能力 | 普通 CLI / MCP 包装器 | `agent-lead-mcp` |
|---|---|---|
| 依赖与鉴权 | 第三方 SDK + 额外 API Key | **零 npm 依赖**，复用本机现有 CLI 登录态 |
| 并发安全性 | 多任务互相覆盖工作区 | **`node:sqlite` WAL 跨进程读写锁 + 并发槽位 + `orch_lease` 宿主租约**（父子目录重叠检测、跨进程会话独占、`childPid` 保锁与 `stop_unconfirmed` 保护） |
| 同仓并发写 | 手动建分支、易污染工作树 | **自动异步 Git Worktree 隔离**（主仓 `.git` 短锁、干净基线门禁、`context_files` 发送前二次 SHA-256 校验与到期安全回收） |
| 长任务与超时 | 阻塞等待直到客户端超时 | **后台异步执行 + 游标式增量等待 `orch_tasks_wait`**（无变化时返回 `unchanged: true`） |
| 上下文瘦身 | 原样倾倒大段 diff 与日志 | 分离 `commentary` / `final_answer`，剥离大 diff 仅保留 `editedFiles`，限制预览体积 |
| 桌面自动化 | 多个任务同时抢鼠标键盘 | 专属隔离进程 + 全局 `locks/desktop/` 互斥锁 |
| 桌面会话清净 | 后台任务刷屏桌面端未读、撑爆 C 盘历史 | Codex 默认 `ephemeral: true` + `--log-dir` 导流；OpenCode 默认隔离 `XDG_DATA_HOME` / `XDG_STATE_HOME` |
| 环境自检 | 靠报错猜环境 | 离线自检 **`npm run doctor`**（含临时可写/硬链接探测并自动清理），自动脱敏代理凭据 |

---

## 架构总览

```mermaid
flowchart LR
  Host["MCP 宿主\n(Antigravity / Claude Code / Cursor / VS Code)"] --> Server["agent-lead-mcp\n(stdio JSON-RPC 2.0)"]
  Server --> Orch["编排器\n(会话 / 任务 / 取消)"]
  Orch --> Locks["SQLite 互斥锁\n(目录读写锁 + 桌面锁)"]
  Orch --> WT["Git Worktree 管理器\n(隔离 + 安全回收)"]
  Orch --> State["状态存储与回执\n(JSONL + 字节游标)"]
  Orch --> Codex["Codex App Server\n(codex_*)"]
  Orch --> ACP["OpenCode ACP v1\n(opencode_* / 可选 dsh_*)"]
```

更多实现细节见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 与 [docs/STATE_CONTRACT.md](docs/STATE_CONTRACT.md)。

---

## 3 分钟快速上手

### 环境要求
- **Node.js >= 22.13.0**（使用内置 `node:sqlite` 与 `node:test`）
- **Git**（用于 `isolation: "worktree"`）
- 已登录的官方 **Codex CLI / 桌面版 App Server**（用于 `codex_*`）
- 可选：支持 ACP 的 **OpenCode CLI**（用于 `opencode_*`）

> 说明：离线测试全部基于本地 Mock stdio 服务，不覆盖上游 CLI 所有版本矩阵；真实 `codex` / `opencode` 协议兼容性取决于本机安装的官方版本。仓库内 `tests/acp-live-smoke.mjs` 与 `tests/acp-resilience-live.mjs` 为历史 DSH 手工脚本，不随 `npm test` 执行。

### 1. 克隆并运行离线自检

```bash
git clone https://github.com/ttacg/agent-lead-mcp.git
cd agent-lead-mcp
npm run doctor
npm test
```

`npm test` 全部基于本地 Mock stdio 服务与临时目录离线运行，无需 API Key 或真实模型额度。

### 2A. 安装为 Google Antigravity 插件

```bash
# 默认模式（Codex 7 个工具，含 orch_lease）
node scripts/install-plugin.mjs

# 同时启用 OpenCode ACP（10 个工具）
node scripts/install-plugin.mjs --acp opencode

# 预检而不写入文件
node scripts/install-plugin.mjs --acp opencode --dry-run
```

> 若可执行文件不在 `PATH` 中，可传 `--codex-bin <路径或命令名>` 或 `--opencode-bin <路径或命令名>`（裸命令名不会被错误转换成绝对路径）。卸载受管插件使用 `node scripts/install-plugin.mjs --remove`。

### 2B. 接入 Claude Code / Cursor / Claude Desktop / Windsurf

输出纯 JSON 的标准 `mcpServers` 配置（不创建任何目录，也不打印环境代理凭据）：

```bash
node scripts/install-plugin.mjs --acp opencode --print-mcp-config
```

将输出粘贴至对应客户端的 MCP 配置中。**VS Code**（`mcp.json`）只需把顶层 `"mcpServers"` 改为 `"servers"`，并在服务项内补加 `"type": "stdio"`。

---

## 典型协作示例：只读审查 + 并发 Worktree 开发

```jsonc
// 1. 后台派发 Codex 严格只读审查
codex_task_run({
  "cwd": "/path/to/repo",
  "sandbox": "read-only",
  "prompt": "审查 src/auth.ts 是否存在会话固定或 Token 泄露风险。",
  "wait_seconds": 0
})

// 2. 同仓并发在独立 Git Worktree 中执行重构
codex_task_run({
  "cwd": "/path/to/repo",
  "isolation": "worktree",
  "title": "重构错误处理",
  "prompt": "统一 HTTP 错误映射并跑通单元测试。",
  "wait_seconds": 0
})

// 3. 可选：同时用 OpenCode 做协作式只读扫描
opencode_task_run({
  "cwd": "/path/to/repo",
  "access": "read",
  "prompt": "列出全仓所有 legacyParse() 调用点。",
  "wait_seconds": 0
})

// 4. 增量等待任一任务到达新终态
orch_tasks_wait({
  "mode": "any",
  "wait_seconds": 60,
  "tasks": [
    { "task_id": "task-review", "cursor": "..." },
    { "task_id": "task-worktree", "cursor": "..." },
    { "task_id": "task-scout", "executor": "opencode", "cursor": "..." }
  ]
})
```

### 进阶示例：双 Worktree 并行改接口与前端 → 主控合流与集成验收

两个独立 worktree 各自单测全绿，并**不**代表合起来不会出问题——即使 `git merge` 零冲突，字段名、类型定义或空值处理依然可能发生契约漂移。

**设计边界：** `agent-lead-mcp` 刻意不做自动 merge，只负责把并发写任务隔离到各自的 `agent/<executor>-<taskId>` 分支并保留工作树现场。**合流与合流后验收由 Host 主控 Agent（或开发者）负责**，完整闭环分 5 步：

1. **在干净基线提交共享契约** — 先把接口规格/契约文件（如 `docs/specs/profile-api.md`）落盘并提交。使用 `isolation: "worktree"` 时，`context_files` 必须位于 `cwd` 内，且会校验主目录与各工作树副本的 SHA-256 完全一致。
2. **基于同一份契约并行派发前后端写任务**（两个任务也可以都用 `codex_task_run`）。若为 Codex 显式传了 `sandbox: "workspace-write"`，建议让子智能体只改代码并跑单测，由主控在对应 worktree 中执行提交（因为 worktree 的 `.git` 指向主仓库 `.git/worktrees/`）：

```jsonc
// 后端接口写任务（分支：agent/codex-task-api）
codex_task_run({
  "cwd": "/path/to/repo",
  "isolation": "worktree",
  "title": "API: rename displayName field",
  "context_files": ["docs/specs/profile-api.md"],
  "prompt": "按 docs/specs/profile-api.md 更新用户资料接口字段，运行后端测试并提交到当前 worktree 分支。",
  "wait_seconds": 0
})

// 前端消费写任务（分支：agent/opencode-task-ui）
opencode_task_run({
  "cwd": "/path/to/repo",
  "isolation": "worktree",
  "title": "UI: consume displayName field",
  "context_files": ["docs/specs/profile-api.md"],
  "prompt": "按 docs/specs/profile-api.md 更新前端类型与用户资料组件，运行前端测试并提交到当前 worktree 分支。",
  "wait_seconds": 0
})
```

3. **等待两边结束并巡检工作树**（OpenCode 任务需传 `executor: "opencode"`，首次等待可省略 `cursor`）：

```jsonc
orch_tasks_wait({
  "mode": "all",
  "wait_seconds": 120,
  "tasks": [
    { "task_id": "task-api" },
    { "task_id": "task-ui", "executor": "opencode" }
  ]
})

// 检查分支名、dirty 状态、改动文件与未合并提交
orch_worktree({
  "action": "list",
  "cwd": "/path/to/repo",
  "inspect": true
})
```

4. **主控合并并在合流后工作区执行集成验收** — 显式合并两个分支到集成分支，在**合并后**的代码上运行跨端类型检查/契约测试/集成测试；可选再派发一个严格只读的 Codex 任务审阅整包合并 diff：

```bash
git checkout -b integrate/profile-api
git merge --no-ff agent/codex-task-api agent/opencode-task-ui
npm run typecheck && npm run test:integration

# 集成测试与复核通过后，合回原基线分支
git checkout main
git merge --ff-only integrate/profile-api
```

```jsonc
// 可选：独立只读复核合并后的跨端契约一致性
codex_task_run({
  "cwd": "/path/to/repo",
  "sandbox": "read-only",
  "context_files": ["docs/specs/profile-api.md"],
  "prompt": "对照 docs/specs/profile-api.md 审查合并后的整包 diff：核对前后端字段名、类型定义、空值处理与契约一致性。",
  "wait_seconds": 60
})
```

5. **验收通过后安全清理临时 worktree** — `orch_worktree` 按原 `baseBranch`（如 `main`）校验 `mergeState`，因此清理前需先合回 `baseBranch`（`force: true` 仅跳过脏文件/未跟踪文件检查，仍不会绕过 `UNMERGED_COMMITS` 保护）。先用 `dry_run: true` 预检，确认安全后再传 `delete_branch: true` 删除工作树与已合并分支（注意：`cleanup` 不支持传 `cwd` 或 `inspect`）：

```jsonc
// 先预检
orch_worktree({ "action": "cleanup", "task_id": "task-api", "dry_run": true })
orch_worktree({ "action": "cleanup", "task_id": "task-ui", "dry_run": true })

// 确认安全后清理
orch_worktree({ "action": "cleanup", "task_id": "task-api", "delete_branch": true })
orch_worktree({ "action": "cleanup", "task_id": "task-ui", "delete_branch": true })
```

---

## MCP 工具速查

| 工具 | 说明 |
|---|---|
| `codex_task_run` | 新建（`cwd`）或续接（`session_id`）Codex 任务。支持 `sandbox`、`isolation: "worktree"`、`wait_for_lock_seconds`、`context_files`、`images`、`handoff_from`、`writable_roots`、`network_access`、`desktop`、`subagents`。 |
| `codex_task_control` | `action: "steer"`（向运行中任务追加指令）或 `"cancel"`（请求取消）。 |
| `codex_session` | `action` 支持 `open`、`list`、`close`、`models`、`capabilities`。 |
| `opencode_task_run` | *（启用 `AGENT_LEAD_ACP=opencode` 时）* 执行或续接 OpenCode ACP 任务，支持 `access: "read" \| "write"`、`isolation: "worktree"`、`wait_for_lock_seconds`、`context_files`。 |
| `opencode_task_control` | *（启用 `AGENT_LEAD_ACP=opencode` 时）* 取消运行中的 OpenCode 任务。 |
| `opencode_session` | *（启用 `AGENT_LEAD_ACP=opencode` 时）* `open`、`list`、`close`。 |
| `orch_lease` | 宿主本体协作租约：`action: "acquire" \| "release" \| "list"`，`scope: "workspace" \| "desktop"`（支持 `label`、`wait_seconds`），与 Codex/OpenCode 共享同一套跨进程锁。 |
| `orch_tasks_wait` | 并发等待一个或多个任务（`mode: "any" \| "all"`，`wait_seconds: 0–120`），按任务返回独立游标 `cursor`（每轮复用短 TTL 快照缓存）。 |
| `orch_status` | 非冷启动状态快照：查看会话、任务、工作区锁、桌面锁、`stop_unconfirmed` 异常保锁、`concurrencySlots` 并发槽位与工作树概览。失效锁文件会在下次获取锁时自动清理。 |
| `orch_worktree` | `list`（先过滤 `cwd` 再按需 `inspect: true`）、`cleanup`（`task_id`，可选 `dry_run`、`force`、`delete_branch`）、`cleanup_expired`（异步执行不阻塞事件循环）。 |

*（可选历史兼容：设置 `AGENT_LEAD_ACP=dsh` 或 `GEMINI_LEAD_ENABLE_DSH=1` 时启用 `dsh_*` 工具。）*

---

## 真实权限与安全边界

请以代码实际强制的语义为准（详见 [SECURITY.md](SECURITY.md)）：

| 模式 | 实际约束语义 |
|---|---|
| Codex 省略 `sandbox`（`native`） | **继承本机原生 Codex 配置**（常规开发与跑测试任务的默认推荐模式），不注入 `sandboxPolicy` 或 `approvalPolicy`。未显式传参时切勿假定任务断网或受沙箱限制。 |
| Codex `sandbox: "read-only"` | 显式请求 `readOnly` 沙箱并获取共享读锁。 |
| Codex `sandbox: "workspace-write"` | 显式请求限于 `cwd`（及经校验的 `writable_roots`）的写入策略，同时排除系统临时目录（`excludeTmpdirEnvVar` / `excludeSlashTmp`），可能影响依赖 `%TEMP%`/`/tmp` 的测试或构建；`network_access` 与额外写目录每轮重置。 |
| OpenCode `access: "read"` | 获取共享读锁并注入**协作级**只读提示约束。**不是** OS 级只读沙箱；禁与 `isolation: "worktree"` 混用。 |
| OpenCode 默认模式（省略 `access` 或 `"write"`） | 完整继承你本机的 OpenCode 模型、推理强度与原生工具权限规则；仅当本机规则触发需人工确认的交互式 `session/request_permission` 回调时，因后台无人值守默认不自动审批（返回取消），本机已放行的常规工作区操作不受限制。 |
| 旧版 DSH `access: "read"` | 获取共享读锁、注入协作级只读提示，并在 `DSH_PERMISSION_MODE=danger-full-access` 下仍拒绝额外权限申请。 |
| `desktop: true` | 启动专属 Codex 进程并持有全局 `locks/desktop/` 互斥锁；非桌面任务禁用 `computer_use`、对应捆绑插件与 `cua_repl`。 |

---

## 环境变量

所有新变量使用 `AGENT_LEAD_*` 前缀，并完整向后兼容既有 `GEMINI_*` 变量：

| 变量名 | 旧版兼容变量 | 默认值 | 说明 |
|---|---|---|---|
| `AGENT_LEAD_STATE_DIR` | `GEMINI_DSH_STATE_DIR` | `<repo>/.state` | 状态快照、JSONL 日志、SQLite 锁与工作树目录 |
| `AGENT_LEAD_ACP` | `GEMINI_LEAD_ACP` | `none` | ACP 模式：`none`、`opencode`、`dsh`（显式 `none` 压过旧开关） |
| `AGENT_LEAD_CODEX_BIN` | `GEMINI_CODEX_BIN` | 自动发现 | 显式指定 Codex 可执行文件路径或命令名 |
| `AGENT_LEAD_OPENCODE_BIN` | `GEMINI_OPENCODE_BIN` | `opencode` | 显式指定 OpenCode 可执行文件路径或命令名 |
| `AGENT_LEAD_OPENCODE_MODEL` | `GEMINI_OPENCODE_DEFAULT_MODEL` | *（继承原生）* | 可选默认 OpenCode 模型 |
| `AGENT_LEAD_OPENCODE_EFFORT` | `GEMINI_OPENCODE_DEFAULT_EFFORT` | *（继承原生）* | 可选默认 OpenCode 推理强度 |
| `AGENT_LEAD_SANDBOX_PROXY` | `GEMINI_SANDBOX_PROXY` | *（空）* | Windows 离线 Codex 沙箱命令需清空的回环 HTTP(S) 代理标记 |
| `AGENT_LEAD_CODEX_EPHEMERAL` | `GEMINI_CODEX_EPHEMERAL` | `1` | 默认启用 Codex 原生无痕线程（`ephemeral: true`），避免桌面端未读刷屏与 C 盘 rollout 堆积；同进程存活期内豁免 30 分钟短 TTL 自动回收（宽松上限 32），设 `0` 恢复跨重启 `thread/resume` |
| `AGENT_LEAD_CODEX_LOG_DIR` | `GEMINI_CODEX_LOG_DIR` | `<stateDir>/codex/logs/<instanceId>` | 按实例分子目录导流 Codex App Server 日志（启动前自动探测并在旧版 Codex CLI 上降级省略）；设为 `0`/`off`/`none` 恢复默认位置 |
| `AGENT_LEAD_CODEX_LOG_RETENTION_DAYS` | — | `7` | 自动清理超过指定天数的旧 Codex 实例日志目录（设为 `0` 关闭自动清理） |
| `AGENT_LEAD_MAX_CONCURRENT_TASKS` | — | `6` | 跨进程全机并发任务总上限（设为 `0` 不限） |
| `AGENT_LEAD_MAX_CODEX_TASKS` | — | `3` | 跨进程 Codex 并发任务上限（设为 `0` 不限） |
| `AGENT_LEAD_MAX_OPENCODE_TASKS` | — | `4` | 跨进程 OpenCode 并发任务上限（设为 `0` 不限） |
| `AGENT_LEAD_MAX_IDLE_SESSIONS` | — | `8` | 每实例保留的闲置持久会话数上限（`0` 表示任务结束后立即回收） |
| `AGENT_LEAD_SESSION_IDLE_TTL_MS` | — | `1800000` | 闲置持久会话自动回收 TTL（毫秒，默认 30 分钟；`0` 关闭按时间回收） |
| `AGENT_LEAD_OPENCODE_ISOLATE_DATA` | `GEMINI_OPENCODE_ISOLATE_DATA` | `1` | 默认隔离 OpenCode 的 `XDG_DATA_HOME` 与 `XDG_STATE_HOME`，共享配置与静态缓存。初始化与凭据同步受 `init.sqlite` 跨进程短锁保护，SQLite 活跃凭据通过 v2.6+ CLI 的 standalone 导出/导入在内存中同步，兼容旧版 `auth.json`。 |
| `AGENT_LEAD_OPENCODE_DATA_DIR` | `GEMINI_OPENCODE_DATA_DIR` | `<stateDir>/opencode` | 自定义 OpenCode 隔离数据根目录 |
| `AGENT_LEAD_WORKTREE_GC` | `GEMINI_LEAD_WORKTREE_GC` | 关闭 | 设为 `1` 后每小时最多一次自动清理可安全回收的过期工作树 |
| `DSH_PERMISSION_MODE` | — | `workspace-write` | 可选 DSH 兼容模式权限预设（`workspace-write` 或 `danger-full-access`） |

---

## CLI 监控与工作树管理

```bash
# 一屏总览所有窗口的活跃执行器、运行中任务、锁、异常保锁与并发槽位
node src/ctl.mjs status --all
node src/ctl.mjs --codex status
node src/ctl.mjs --opencode status
node src/ctl.mjs --codex watch <task-id>
# 存在多个运行中任务时，cancel 必须显式指定 task-id 以防跨窗口误杀
node src/ctl.mjs --codex cancel <task-id> --json
node src/ctl.mjs worktree list --inspect --json
node src/ctl.mjs worktree cleanup --expired --dry-run --json
```

Windows PowerShell 包装脚本见 `launchers/dsh-ctl.ps1` 与 `launchers/gemini-lead.ps1`。

---

## 相关文档

- [架构设计](docs/ARCHITECTURE.md)
- [状态契约](docs/STATE_CONTRACT.md)
- [故障排查与升级指南](docs/TROUBLESHOOTING.md)
- [安全政策](SECURITY.md)
- [贡献指南](CONTRIBUTING.md)
- [更新日志](CHANGELOG.md)

## 开源许可

[MIT](LICENSE) © 2026 ttacg
