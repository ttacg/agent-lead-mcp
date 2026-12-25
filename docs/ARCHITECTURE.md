# Architecture (`agent-lead-mcp`)

`agent-lead-mcp` is a zero-dependency local MCP stdio server that coordinates official local coding agents (Codex App Server and OpenCode ACP, plus optional legacy DSH ACP compatibility) without requiring external API keys.

## High-Level Flow

```mermaid
flowchart LR
  Host["MCP Host (Antigravity / Claude Code / Cursor / VS Code)"] --> Server["src/mcp-server.mjs (stdio JSON-RPC)"]
  Server --> Config["src/config.mjs (dual-track env & version)"]
  Server --> Orch["src/orchestrator.mjs (sessions, tasks, cancel)"]
  Orch --> Locks["src/workspace-lock.mjs (node:sqlite read/write locks)"]
  Orch --> WT["src/worktree-manager.mjs (Git worktree isolation)"]
  Orch --> Store["src/state-store.mjs & task-receipt.mjs (JSONL + cursors)"]
  Orch --> Codex["src/codex-client.mjs (Codex app-server stdio)"]
  Orch --> ACP["src/acp-client.mjs (OpenCode / ACP v1 stdio)"]
```

## Core Design Pillars

### 1. Cross-Process Read/Write Workspace Locks (`src/workspace-lock.mjs`)
- Uses `node:sqlite` (`DatabaseSync`) as an atomic cross-process gate to avoid TOCTOU races when checking overlapping directories.
- Canonicalizes directories with `fs.realpathSync.native` and checks parent/child containment (`directoriesOverlap`).
- Multiple `read` tasks (`codex_task_run(sandbox="read-only")` or `opencode_task_run(access="read")`) may share the same directory concurrently, while `write` tasks exclude any overlapping `read` or `write` lease.
- Automatically reclaims stale leases left by dead PIDs while conservatively blocking on corrupt lock files.
- A separate lock namespace (`locks/desktop/`) serializes `desktop: true` UI automation tasks across all executors.

### 2. Git Worktree Isolation & Safe Lifecycle (`src/worktree-manager.mjs`)
- When `isolation: "worktree"` is requested for concurrent repository writes, creates a dedicated Git worktree and branch (`agent/<executor>-<taskId>`) under `<state-dir>/worktrees/`.
- Enforces clean base checks (unless `allow_dirty_base: true`), SHA-256 verification for `context_files`, and hard-link preflight checks before creating branches.
- Tracks metadata (`<worktreeId>.meta.json`) independently from task snapshots so cleanup inspects dirty status, unmerged commits (`git merge-base --is-ancestor`), pins, and TTLs under an exclusive lock.
- Automatic expiration cleanup is opt-in (`AGENT_LEAD_WORKTREE_GC=1`, at most once per hour).

### 3. Incremental Cursor Waiting & Context Hygiene (`src/task-receipt.mjs`)
- Long tasks automatically continue in the background while `wait_seconds` bounds each MCP call (0–120s), avoiding client hard timeouts.
- `orch_tasks_wait` returns a per-task `cursor` encoding the JSONL byte offset and cancellation state; repeated polls with the same cursor return `unchanged: true`.
- Running previews read only the latest complete JSONL lines (capped at 64 KiB scan / 1500 chars / 6 tool events).
- Codex `commentary` messages are separated from `final_answer`, and large `fileChange` diffs are stripped down to concise `editedFiles` paths.

### 4. Process Isolation & Crash Recovery
- `codex-client.mjs` isolates `desktop: true` and `subagents: true` tasks into dedicated App Server processes, stopping them before releasing locks.
- Control RPCs enforce explicit timeouts (`30s` control, `90s` thread open/resume) and clean up pending timers on failure or exit.
- Unexpected executor exits mark active tasks as `crashed`, retain logs, and allow subsequent calls to restart cleanly.
- If a result file is missing after a crash, cross-process waits can recover terminal status from a matching `task_end` record at the tail of the JSONL log (`resultMissing: true`).

### 5. Dual-Track Configuration (`src/config.mjs`)
- Reads version from `package.json` as the single source of truth.
- Resolves `AGENT_LEAD_*` variables first with full fallback to legacy `GEMINI_*` / `DSH_*` / `OAR_CODEX_BIN` variables.
- Provides `classifyProxyUrl()` to validate loopback sandbox markers and redact credentials in diagnostics.
