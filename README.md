# agent-lead-mcp

**English** | [简体中文](README.zh-CN.md)

[![CI](https://github.com/ttacg/agent-lead-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/ttacg/agent-lead-mcp/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.13.0-339933.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> **Zero-dependency local MCP orchestrator for running Codex App Server & OpenCode (ACP) in parallel — with cross-process SQLite read/write locks, Git worktree isolation, and cursor-based incremental waiting.**

Use your existing local CLI logins from **Google Antigravity**, **Claude Code**, **Cursor**, **VS Code**, or **Windsurf** — no extra API keys or intermediary proxy services required.

---

## Why `agent-lead-mcp`?

Most agent wrappers just spawn a CLI and dump raw stdout back into your context window. Two parallel tasks corrupt the same working tree, long runs hit MCP timeouts, and large diffs blow up your token budget.

`agent-lead-mcp` solves those engineering problems with pure Node.js built-ins:

| Capability | Typical CLI Wrapper | `agent-lead-mcp` |
|---|---|---|
| Dependencies & Auth | Extra SDKs & API keys | **Zero npm deps**, reuses local CLI logins |
| Concurrent Safety | Tasks overwrite each other | **`node:sqlite` WAL cross-process read/write locks + global concurrency slots + `orch_lease` host leases** (parent/child overlap aware, cross-process session ownership, `childPid` liveness retention & `stop_unconfirmed` guard) |
| Parallel Writes | Manual branching | **Async Git worktree isolation** (repo-level `.git` admin lock, clean-base checks, pre-send SHA-256 `context_files` re-verification & safe TTL cleanup) |
| Long Tasks & Timeouts | Blocks until MCP timeout | **Background execution + cursor-based incremental `orch_tasks_wait`** (`unchanged: true` when idle) |
| Context Hygiene | Dumps raw diffs & thoughts | Separates `commentary` vs `final_answer`, strips huge diffs to `editedFiles`, caps previews (head+tail for failures) |
| Desktop Automation | Uncoordinated UI clicks | Isolated process + global `locks/desktop/` mutual exclusion |
| Desktop Inbox Hygiene | Background runs clutter desktop history | Codex defaults to `ephemeral: true` + per-instance `--log-dir`; OpenCode isolates `XDG_DATA_HOME` / `XDG_STATE_HOME` |
| Diagnostics | Guesswork | Offline self-check **`npm run doctor`** (temp write/hard-link probe, cleaned up) with credential redaction |

---

## Architecture

```mermaid
flowchart LR
  Host["MCP Host\n(Antigravity / Claude Code / Cursor / VS Code)"] --> Server["agent-lead-mcp\n(stdio JSON-RPC 2.0)"]
  Server --> Orch["Orchestrator\n(Sessions / Tasks / Cancel)"]
  Orch --> Locks["SQLite Locks\n(read/write + desktop)"]
  Orch --> WT["Git Worktree Manager\n(isolation + safe GC)"]
  Orch --> State["State Store & Receipts\n(JSONL + byte-offset cursors)"]
  Orch --> Codex["Codex App Server\n(codex_*)"]
  Orch --> ACP["OpenCode ACP v1\n(opencode_* / optional dsh_*)"]
```

For deeper internals, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/STATE_CONTRACT.md](docs/STATE_CONTRACT.md).

---

## 3-Minute Quickstart

### Requirements
- **Node.js >= 22.13.0** (uses built-in `node:sqlite` and `node:test`)
- **Git** (required for `isolation: "worktree"`)
- Logged-in **Codex CLI / Desktop App Server** (required for `codex_*`)
- Optional: **OpenCode CLI** with ACP support (for `opencode_*`)

> Note: Offline tests use local mock stdio servers and do not verify every upstream CLI version. Compatibility with real `codex` / `opencode` protocol features depends on your locally installed official versions. `tests/acp-live-smoke.mjs` and `tests/acp-resilience-live.mjs` are legacy DSH manual scripts and are not run by `npm test`.

### 1. Clone and Run Offline Self-Check

```bash
git clone https://github.com/ttacg/agent-lead-mcp.git
cd agent-lead-mcp
npm run doctor
npm test
```

All tests in `npm test` run completely offline against mock stdio servers—no API keys or live models needed.

### 2A. Install as a Google Antigravity Plugin

```bash
# Default (Codex 7 tools, including orch_lease)
node scripts/install-plugin.mjs

# Enable OpenCode ACP alongside Codex (10 tools)
node scripts/install-plugin.mjs --acp opencode

# Preview without writing files
node scripts/install-plugin.mjs --acp opencode --dry-run
```

> Use `--codex-bin <path-or-cmd>` or `--opencode-bin <path-or-cmd>` if binaries are not on `PATH` (bare command names are preserved without `path.resolve`). To uninstall a managed plugin, run `node scripts/install-plugin.mjs --remove`.

### 2B. Use with Claude Code, Cursor, Claude Desktop, or Windsurf

Generate a clean, credential-free `mcpServers` JSON snippet without creating any files:

```bash
node scripts/install-plugin.mjs --acp opencode --print-mcp-config
```

Paste the output into your client's MCP configuration file. For **VS Code** (`mcp.json`), rename the top-level `"mcpServers"` key to `"servers"` and add `"type": "stdio"` inside the server entry.

---

## Example Workflow: Parallel Review + Isolated Feature Work

```jsonc
// 1. Start a strict read-only Codex review in the background
codex_task_run({
  "cwd": "/path/to/repo",
  "sandbox": "read-only",
  "prompt": "Audit src/auth.ts for session fixation or token leak risks.",
  "wait_seconds": 0
})

// 2. Simultaneously implement a refactor in an isolated Git worktree
codex_task_run({
  "cwd": "/path/to/repo",
  "isolation": "worktree",
  "title": "Refactor error handling",
  "prompt": "Centralize HTTP error mapping and run unit tests.",
  "wait_seconds": 0
})

// 3. Optionally scout logs/docs with OpenCode in parallel
opencode_task_run({
  "cwd": "/path/to/repo",
  "access": "read",
  "prompt": "List all callers of legacyParse() across the repo.",
  "wait_seconds": 0
})

// 4. Wait incrementally until any task completes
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

### End-to-End Example: Parallel API + Frontend Worktrees, Merge & Integration Verification

Green unit tests in two separate worktrees do **not** guarantee the integrated app works—even a conflict-free `git merge` can hide field-name mismatches, type drift, or null-handling bugs.

**Design boundary:** `agent-lead-mcp` intentionally does **not** auto-merge branches. It isolates concurrent writers onto separate `agent/<executor>-<taskId>` branches and preserves their worktrees for inspection. **Merging and post-merge verification are owned by the host orchestrating agent (or the developer)** in five steps:

1. **Commit the shared contract on a clean base** — Save the API spec/schema (e.g., `docs/specs/profile-api.md`) and commit it first. With `isolation: "worktree"`, `context_files` must live inside `cwd` and pass SHA-256 verification between the main directory and each worktree.
2. **Dispatch both writers against the same contract** — Run backend and frontend tasks in parallel (you can also use `codex_task_run` for both). If running Codex with explicit `sandbox: "workspace-write"`, let subagents edit and run tests while the host commits inside each worktree (a worktree's `.git` pointer references the main repo's `.git/worktrees/`):

```jsonc
// Backend API writer (branch: agent/codex-task-api)
codex_task_run({
  "cwd": "/path/to/repo",
  "isolation": "worktree",
  "title": "API: rename displayName field",
  "context_files": ["docs/specs/profile-api.md"],
  "prompt": "Update the profile API response to match docs/specs/profile-api.md, run backend tests, and commit your changes to this worktree branch.",
  "wait_seconds": 0
})

// Frontend UI writer (branch: agent/opencode-task-ui)
opencode_task_run({
  "cwd": "/path/to/repo",
  "isolation": "worktree",
  "title": "UI: consume displayName field",
  "context_files": ["docs/specs/profile-api.md"],
  "prompt": "Update frontend types and profile components to match docs/specs/profile-api.md, run frontend tests, and commit your changes to this worktree branch.",
  "wait_seconds": 0
})
```

3. **Wait for both tasks and inspect both worktrees** (pass `executor: "opencode"` for OpenCode tasks; `cursor` may be omitted on the first wait):

```jsonc
orch_tasks_wait({
  "mode": "all",
  "wait_seconds": 120,
  "tasks": [
    { "task_id": "task-api" },
    { "task_id": "task-ui", "executor": "opencode" }
  ]
})

// Check branch names, dirty status, changed files, and unmerged commits
orch_worktree({
  "action": "list",
  "cwd": "/path/to/repo",
  "inspect": true
})
```

4. **Host merges and runs post-merge integration verification** — Merge both branches onto an integration branch, run cross-layer checks on the **merged** workspace, and optionally dispatch a read-only Codex review over the combined diff:

```bash
git checkout -b integrate/profile-api
git merge --no-ff agent/codex-task-api agent/opencode-task-ui
npm run typecheck && npm run test:integration

# Once integration checks and review pass, merge back into the original base branch
git checkout main
git merge --ff-only integrate/profile-api
```

```jsonc
// Optional: independent read-only cross-layer review of the merged repo
codex_task_run({
  "cwd": "/path/to/repo",
  "sandbox": "read-only",
  "context_files": ["docs/specs/profile-api.md"],
  "prompt": "Audit the merged diff against docs/specs/profile-api.md: verify API field names, TypeScript types, null/empty handling, and contract consistency across backend and frontend.",
  "wait_seconds": 60
})
```

5. **Clean up temporary worktrees safely after verification passes** — `orch_worktree` verifies `mergeState` against the original `baseBranch` (e.g., `main`), so merge back into `baseBranch` before cleanup (`force: true` only skips dirty/untracked file checks and still refuses `UNMERGED_COMMITS`). Preview with `dry_run: true` first, then remove both worktrees and their merged branches (do **not** pass `cwd` or `inspect` to `cleanup`):

```jsonc
// Preview first
orch_worktree({ "action": "cleanup", "task_id": "task-api", "dry_run": true })
orch_worktree({ "action": "cleanup", "task_id": "task-ui", "dry_run": true })

// Remove once verified safe
orch_worktree({ "action": "cleanup", "task_id": "task-api", "delete_branch": true })
orch_worktree({ "action": "cleanup", "task_id": "task-ui", "delete_branch": true })
```

---

## MCP Tools

| Tool | Purpose |
|---|---|
| `codex_task_run` | Create (`cwd`) or resume (`session_id`) a Codex task. Supports `sandbox`, `isolation: "worktree"`, `wait_for_lock_seconds`, `context_files`, `images`, `handoff_from`, `writable_roots`, `network_access`, `desktop`, and `subagents`. |
| `codex_task_control` | `action: "steer"` (send follow-up instruction to a running turn) or `"cancel"`. |
| `codex_session` | `action`: `open`, `list`, `close`, `models`, or `capabilities`. |
| `opencode_task_run` | *(When `AGENT_LEAD_ACP=opencode`)* Run/resume OpenCode ACP tasks. Supports `access: "read" \| "write"`, `isolation: "worktree"`, `wait_for_lock_seconds`, and `context_files`. |
| `opencode_task_control` | *(When `AGENT_LEAD_ACP=opencode`)* Cancel a running OpenCode task. |
| `opencode_session` | *(When `AGENT_LEAD_ACP=opencode`)* `open`, `list`, or `close` OpenCode sessions. |
| `orch_lease` | Cooperative host lease: `action: "acquire" \| "release" \| "list"`, `scope: "workspace" \| "desktop"` (optional `label`, `wait_seconds`), sharing the same cross-process locks as Codex and OpenCode tasks. |
| `orch_tasks_wait` | Wait for one or more tasks (`mode: "any" \| "all"`, `wait_seconds: 0–120`) using per-task incremental `cursor`s and short-TTL snapshot caching. |
| `orch_status` | Non-cold-start status snapshot of sessions, tasks, workspace/desktop locks, `stop_unconfirmed` locks, `concurrencySlots`, and worktrees. Stale lock files are removed on the next lock acquisition. |
| `orch_worktree` | `list` (pre-filters `cwd` before optional `inspect: true`), `cleanup` (`task_id`, optional `dry_run`, `force`, `delete_branch`), or `cleanup_expired` (runs asynchronously without blocking the event loop). |

*(Optional legacy compatibility: set `AGENT_LEAD_ACP=dsh` or `GEMINI_LEAD_ENABLE_DSH=1` to expose `dsh_*` tools instead of `opencode_*`.)*

---

## Real Permission & Security Boundaries

Be aware of the exact guarantees enforced by the code (details in [SECURITY.md](SECURITY.md)):

| Mode | Actual Enforcement |
|---|---|
| Codex `sandbox` omitted (`native`) | **Inherits your local Codex configuration** (default recommended mode for routine coding and test runs). No `sandboxPolicy` or `approvalPolicy` is injected. Never assume offline/sandboxed unless specified. |
| Codex `sandbox: "read-only"` | Explicitly requests `readOnly` sandbox and acquires a shared read lock. |
| Codex `sandbox: "workspace-write"` | Explicitly requests `workspaceWrite` scoped to `cwd` (plus validated `writable_roots`) while excluding system temp dirs (`excludeTmpdirEnvVar` / `excludeSlashTmp`), which may affect tests or builds that rely on `%TEMP%`/`/tmp`. `network_access` and `writable_roots` reset on each turn. |
| OpenCode `access: "read"` | Acquires a shared read lock and prepends an **advisory** read-only prompt instruction. **Not** an OS-level sandbox. Forbidden with `isolation: "worktree"`. |
| OpenCode default (`access` omitted / `"write"`) | Inherits your local OpenCode model, effort, and native tool permission rules. Only interactive `session/request_permission` callbacks (triggered by your local `ask` rules) are denied by default because the MCP server runs unattended. |
| Legacy DSH `access: "read"` | Acquires a shared read lock, prepends the advisory read-only prompt instruction, and denies extra permission requests even under `DSH_PERMISSION_MODE=danger-full-access`. |
| `desktop: true` | Runs in a dedicated Codex process holding the global `locks/desktop/` lock. Non-desktop tasks disable `computer_use`, bundled computer-use plugins, and `cua_repl`. |

---

## Environment Variables

All new variables use the `AGENT_LEAD_*` prefix while keeping full backward compatibility with legacy `GEMINI_*` variables:

| Variable | Legacy Alias | Default | Description |
|---|---|---|---|
| `AGENT_LEAD_STATE_DIR` | `GEMINI_DSH_STATE_DIR` | `<repo>/.state` | State snapshots, JSONL logs, SQLite locks, and worktrees |
| `AGENT_LEAD_ACP` | `GEMINI_LEAD_ACP` | `none` | ACP slot mode: `none`, `opencode`, or `dsh` (`none` overrides legacy enable flag) |
| `AGENT_LEAD_CODEX_BIN` | `GEMINI_CODEX_BIN` | auto-detect | Explicit Codex executable path or command name |
| `AGENT_LEAD_OPENCODE_BIN` | `GEMINI_OPENCODE_BIN` | `opencode` | Explicit OpenCode executable path or command name |
| `AGENT_LEAD_OPENCODE_MODEL` | `GEMINI_OPENCODE_DEFAULT_MODEL` | *(native)* | Optional default OpenCode model |
| `AGENT_LEAD_OPENCODE_EFFORT` | `GEMINI_OPENCODE_DEFAULT_EFFORT` | *(native)* | Optional default OpenCode reasoning effort |
| `AGENT_LEAD_SANDBOX_PROXY` | `GEMINI_SANDBOX_PROXY` | *(empty)* | Windows loopback HTTP(S) proxy marker to clear inside offline Codex sandbox commands |
| `AGENT_LEAD_CODEX_EPHEMERAL` | `GEMINI_CODEX_EPHEMERAL` | `1` | Use native ephemeral Codex threads (`ephemeral: true`) by default to keep the desktop inbox clean and avoid rollout growth; exempt from the 30-min idle TTL (generous cap of 32 while the process stays alive); set `0` for cross-restart `thread/resume` |
| `AGENT_LEAD_CODEX_LOG_DIR` | `GEMINI_CODEX_LOG_DIR` | `<stateDir>/codex/logs/<instanceId>` | Redirect Codex App Server logs into a per-instance subdirectory under stateDir (auto-probed before launch and omitted on older Codex CLIs); set `0`/`off`/`none` to use the default location |
| `AGENT_LEAD_CODEX_LOG_RETENTION_DAYS` | — | `7` | Automatically prune expired Codex instance log subdirectories older than this many days (`0` disables auto-pruning) |
| `AGENT_LEAD_MAX_CONCURRENT_TASKS` | — | `6` | Cross-process global concurrent task limit (`0` disables limit) |
| `AGENT_LEAD_MAX_CODEX_TASKS` | — | `3` | Cross-process concurrent Codex task limit (`0` disables limit) |
| `AGENT_LEAD_MAX_OPENCODE_TASKS` | — | `4` | Cross-process concurrent OpenCode task limit (`0` disables limit) |
| `AGENT_LEAD_MAX_IDLE_SESSIONS` | — | `8` | Maximum idle durable sessions retained per instance (`0` closes immediately after tasks complete) |
| `AGENT_LEAD_SESSION_IDLE_TTL_MS` | — | `1800000` | Idle durable session eviction TTL in milliseconds (default 30 min; `0` disables TTL eviction) |
| `AGENT_LEAD_OPENCODE_ISOLATE_DATA` | `GEMINI_OPENCODE_ISOLATE_DATA` | `1` | Isolate OpenCode `XDG_DATA_HOME` and `XDG_STATE_HOME` while sharing config and static cache. Initialization and credential sync are serialized by a cross-process `init.sqlite` gate; active SQLite credentials sync via standalone CLI export/import in memory (v2.6+). Legacy `auth.json` is also supported. |
| `AGENT_LEAD_OPENCODE_DATA_DIR` | `GEMINI_OPENCODE_DATA_DIR` | `<stateDir>/opencode` | Custom root directory for isolated OpenCode data and state |
| `AGENT_LEAD_WORKTREE_GC` | `GEMINI_LEAD_WORKTREE_GC` | disabled | Set to `1` to enable hourly automatic cleanup of eligible expired worktrees |
| `DSH_PERMISSION_MODE` | — | `workspace-write` | Optional legacy DSH permission mode (`workspace-write` or `danger-full-access`) |

---

## CLI Monitoring & Worktree Management

```bash
# Unified multi-window overview across all executors, locks, stop_unconfirmed guards, and slots
node src/ctl.mjs status --all
node src/ctl.mjs --codex status
node src/ctl.mjs --opencode status
node src/ctl.mjs --codex watch <task-id>
# When multiple running tasks exist, cancel requires an explicit task-id
node src/ctl.mjs --codex cancel <task-id> --json
node src/ctl.mjs worktree list --inspect --json
node src/ctl.mjs worktree cleanup --expired --dry-run --json
```

Windows PowerShell wrappers are also available in `launchers/dsh-ctl.ps1` and `launchers/gemini-lead.ps1`.

---

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [State Contract](docs/STATE_CONTRACT.md)
- [Troubleshooting & Upgrade Guide](docs/TROUBLESHOOTING.md)
- [Security Policy](SECURITY.md)
- [Contributing](CONTRIBUTING.md)
- [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE) © 2026 ttacg
