# Architecture (`agent-lead-mcp`)

`agent-lead-mcp` is a zero-dependency local MCP stdio server that coordinates official local coding agents (Codex App Server and OpenCode ACP, plus optional legacy DSH ACP compatibility) without requiring external API keys.

## High-Level Flow

```mermaid
flowchart LR
  Host["MCP Host (Antigravity / Claude Code / Cursor / VS Code)"] --> Server["src/mcp-server.mjs (stdio JSON-RPC)"]
  Server --> Config["src/config.mjs (dual-track env & version)"]
  Server --> Orch["src/orchestrator.mjs (sessions, tasks, cancel)"]
  Orch --> Locks["src/workspace-lock.mjs & concurrency-gate.mjs\n(WAL locks, slots, sessions, orch_lease)"]
  Orch --> WT["src/worktree-manager.mjs\n(async Git worktrees + repo lock)"]
  Orch --> Store["src/state-store.mjs & task-receipt.mjs\n(instance snapshots, JSONL, TTL cache)"]
  Orch --> Codex["src/codex-client.mjs (Codex app-server stdio)"]
  Orch --> ACP["src/acp-client.mjs (OpenCode / ACP v1 stdio)"]
```

## Core Design Pillars

### 1. Cross-Process Locks, Concurrency Gate & Host Leases (`src/workspace-lock.mjs`, `src/concurrency-gate.mjs`)
- Uses `node:sqlite` (`DatabaseSync`) in **WAL mode** (`busy_timeout = 10000`) as an atomic cross-process gate to avoid TOCTOU races when checking overlapping directories.
- Canonicalizes directories with `fs.realpathSync.native` and checks parent/child containment (`directoriesOverlap`).
- Multiple `read` tasks (`codex_task_run(sandbox="read-only")` or `opencode_task_run(access="read")`) may share the same directory concurrently, while `write` tasks exclude any overlapping `read` or `write` lease.
- Supports jittered async waiting (`acquireAsync` / `wait_for_lock_seconds`), readable conflict messages (executor, label/prompt preview, cwd, pid, `childPid`, and `stopUnconfirmed`), and `childPid` liveness retention so leases are never reclaimed while a delegated child is still alive.
- Enforces cross-process session ownership under `locks/sessions/` and acquires workspace/desktop/slot leases before mutating session configuration.
- `ConcurrencyGate` (`locks/slots/`) enforces global and per-executor task limits (`AGENT_LEAD_MAX_CONCURRENT_TASKS`, `AGENT_LEAD_MAX_CODEX_TASKS`, `AGENT_LEAD_MAX_OPENCODE_TASKS`; `0` disables a limit).
- Separate namespaces (`locks/desktop/` and `orch_lease`) serialize `desktop: true` UI automation and cooperative host-agent writes against Codex/OpenCode tasks.

### 2. Async Git Worktree Isolation & Safe Lifecycle (`src/worktree-manager.mjs`)
- Serializes repository-level Git admin actions (`baseBranch` + `baseCommit` + `dirty` reads, `worktree add/remove`, `branch`) under a short cross-process lock (`locks/git-repo/`) while running tasks concurrently in isolated branches (`agent/<executor>-<taskId>`) under `<state-dir>/worktrees/`.
- Provides non-blocking `*Async` methods (`createAsync`, `inspectRepoStatusAsync`, `inspectAsync`, `listAsync`, `cleanupAsync`, `cleanupExpiredAsync`) while preserving synchronous signatures for compatibility.
- Pre-filters `.meta.json` by `cwd` before running expensive `inspect` calls in `list()` / `listAsync()`.
- Enforces clean base checks (unless `allow_dirty_base: true`, always injecting a dirty-base warning even when `context_files` is omitted), re-verifies `context_files` SHA-256 hashes right before sending prompts, and checks hard-link support before creating branches.
- Tracks metadata (`<worktreeId>.meta.json`) independently from task snapshots so cleanup inspects dirty status, unmerged commits (`git merge-base --is-ancestor`), pins, and TTLs under an exclusive lock. Automatic expiration cleanup is opt-in (`AGENT_LEAD_WORKTREE_GC=1`, at most once per hour).

### 3. Authoritative Instance Snapshots & Incremental Waiting (`src/state-store.mjs`, `src/task-receipt.mjs`)
- Persists authoritative per-process state to `instances/<instanceId>.json` (with `pid`, `instanceId`, `startedAt`, backward-compatible with legacy `<pid>.json`). Writes to the shared root `orchestrator-state.json` are best-effort so Windows rename contention never aborts task startup.
- Supports short-TTL snapshot caching (`readSnapshot({ maxAgeMs })`) so multi-window `orch_tasks_wait` polling avoids redundant directory scans.
- `orch_tasks_wait` returns a per-task `cursor` encoding the JSONL byte offset and cancellation state; repeated polls with the same cursor return `unchanged: true`. Running previews read only the latest complete JSONL lines (capped at 64 KiB scan / 1500 chars / 6 tool events).
- Codex `commentary` messages are separated from `final_answer`, large `fileChange` diffs are stripped to `editedFiles`, and failed command/tool previews retain both head and tail (`truncateHeadTail`).

### 4. Process-Tree Cleanup, Isolation & Crash Recovery (`src/acp-client.mjs`, `src/codex-client.mjs`, `src/opencode-isolation.mjs`)
- `codex-client.mjs` isolates `desktop: true` and `subagents: true` tasks into dedicated App Server processes, redirects logs into per-instance subdirectories (`codex/logs/<instanceId>/`) with retention pruning, and removes closed ephemeral thread metadata files.
- `opencode-isolation.mjs` serializes cold-start directory/credential sync via a cross-process `init.sqlite` gate and syncs v2.6+ SQLite credentials strictly in memory.
- On Windows, `DshAcpClient.stop()` runs a targeted `taskkill /PID <pid> /T /F` against the spawned child PID during hard termination and returns `{ stopped, timedOut, exitCode, signalCode, pid }`. Callers check `stopped`; if `false`, locks and slots are marked `stopUnconfirmed: true` and retained instead of being released prematurely.
- Control RPCs enforce explicit timeouts (`30s` control, `90s` thread open/resume). Unexpected executor exits mark tasks as `crashed`, unrecognized `stopReason` values resolve to `unknown_stop` rather than `completed`, and cross-process waits can recover terminal status from a matching `task_end` record at the JSONL tail (`resultMissing: true`).

### 5. Dual-Track Configuration (`src/config.mjs`)
- Reads version from `package.json` as the single source of truth.
- Resolves `AGENT_LEAD_*` variables first with full fallback to legacy `GEMINI_*` / `DSH_*` / `OAR_CODEX_BIN` variables.
- Provides `classifyProxyUrl()` to validate loopback sandbox markers and redact credentials in diagnostics.
