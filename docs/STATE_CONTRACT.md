# State Contract (`schemaVersion: 1`)

The state root directory is resolved from `AGENT_LEAD_STATE_DIR` (fallback: `GEMINI_DSH_STATE_DIR`, default: `<repo-root>/.state`). The root directory holds ACP executor (`opencode` or optional `dsh`) state, while `codex/` holds Codex state (`codex/threads/` for thread bindings, `codex/logs/<instanceId>/` for per-instance logs). Both share `locks/` (plus `locks/desktop/`, `locks/slots/`, `locks/sessions/`, and `locks/git-repo/`), `worktrees/`, and per-instance temp dirs (`tmp/<instanceId>/`). OpenCode isolation keeps its cross-process cold-start gate at `opencode/init.sqlite`.

Snapshots, authoritative results, worktree metadata, and CLI management JSON outputs carry `schemaVersion: 1` (legacy records without the field remain readable). Timestamps are UTC ISO 8601. MCP tool parameters use `snake_case`; persisted JSON fields use `camelCase`.

## Task Lifecycle & Observation

- `instances/<instanceId>.json` (carrying `pid`, `instanceId`, and `startedAt`; legacy `<pid>.json` remains readable) is the authoritative per-process snapshot exposing all active (`running`) tasks plus the most recent 30 terminal tasks (so long-running tasks are never evicted from cross-process observation/cancellation by short tasks). Root `orchestrator-state.json` is written on a best-effort basis and transient contention warnings never abort task startup. Once a terminal result is persisted to `.result.json`, older terminal entries are pruned from in-memory maps while remaining readable via `waitTask`. If any lock file is corrupt, `lockErrors` indicates the list may be incomplete and contention checks fail conservatively.
- In `orch_tasks_wait`, per-task lookup errors (`status: "error"`) are tracked separately (`errorCount` when non-zero) and are not counted in `completedCount`; in `mode: "any"`, an error entry does not interrupt waiting while valid tasks are still running.
- `tasks/<taskId>.jsonl` records append-only events; `tasks/<taskId>.result.json` stores the authoritative terminal result. Views shallow-merge `task_start`, snapshot entry, `task_end`, and result in that order while preserving top-level `taskId`, `executor`, `sessionId`, and nested `worktree`.
- Primary statuses: `running`, `completed`, `failed`, `cancelled`, `timed_out`, `crashed`, `unknown_stop` (returned when an executor emits an unrecognized or missing `stopReason`).
- Lock and concurrency slot records may include `executor`, `childPid`, `promptPreview`, `label`, `ownerStartedAt`, `stopUnconfirmed`, `stopUnconfirmedReason`, and `stopUnconfirmedAt`. A lease is never auto-reclaimed while either `pid` or `childPid` is alive, and `stopUnconfirmed: true` retains the lock until manually verified/cleaned.
- `orch_status` returns active `concurrencySlots` alongside `activeLocks` and `desktopLocks`. Cooperative host leases acquired via `orch_lease` share `locks/` and `locks/desktop/` with executor tasks (`executor: "orch"`).
- External cancellation writes `cancel/<taskId>.req.json`. `cancellation.state` transitions through `requested` (request written), `acknowledged` (ACP cancel notification sent or Codex interrupt accepted), and `completed` (terminal state reached).
- `steer_acknowledged` events record `taskId`, `sessionId`, and `turnId` without storing the instruction body. If persistence fails after native acceptance, `auditError` is returned so callers do not retry blindly.
- When a cross-process wait finds no `.result.json` and no active snapshot, it inspects up to the last 64 KiB of `tasks/<taskId>.jsonl` for a matching `task_end`. Such receipts carry `resultMissing: true` and are excluded from `handoff_from` sources.
- Codex `totalTokens` and related fields represent cumulative thread values reported by the native runtime; do not sum values across turns on the same resumed thread. `used` reflects the most recent input token count.
- Do not mutate state files directly; use MCP tools or `src/ctl.mjs`.

## Optional Task Metadata Fields

- `permissions.requested`: `sandbox`, `writableRoots` (extra directories), `networkAccess`, and `approvalPolicy`. `threadOpening` reflects thread start/resume replies; `turnAccepted` reflects receipt of a turn ID; `effective` is populated only from `thread/settings/updated`. None of these guarantee OS-level ACLs or network reachability.
- `handoffFrom`: deduplicated array of up to 4 source Codex task IDs. Only bounded fields (`taskId`, `executor`, `sessionId`, `status`, `cwd`, optional `worktreeId`/`baseCommit`, `goal`, `summary` up to 1800 chars, `truncated`, `error`, up to 10 `files`, `failedTools`) are forwarded with regex-based credential redaction.
- `images`: records relative `path`, `bytes`, `type`, and `sha256`. `generatedImages` records `savedPath` from `imageGeneration` without storing raw image bytes.
- `subagents`: `requested` reflects caller intent, `enabled` reflects native flag verification, and `events` retains up to 32 recent subagent activity entries.
- `computerUse.discovered`: indicates the tool was discovered in the dedicated process; actual outcomes are recorded in `tool_result`.
- One task may hold multiple directory locks under the same `taskId` (keyed by task and canonical directory). Desktop locks are independent.

## Worktree Management

Isolation tasks accept optional `title`, `ttl_days` (default `7`, `0` disables expiration), and `pinned`.

`worktrees/<worktreeId>.meta.json` lives independently of the task snapshot window. `worktreeId` and `taskId` always identify the creating task; `lastTaskId`, `lastTaskStatus`, and `lastUsedAt` update on reuse; `expiresAt` is computed from `lastUsedAt`. `lastInspection` stores the latest inspection without refreshing `lastUsedAt`.

```bash
node src/ctl.mjs status --all
node src/ctl.mjs worktree list
node src/ctl.mjs worktree list --cwd "/path/to/repo"
node src/ctl.mjs worktree list --inspect --json
node src/ctl.mjs worktree cleanup --expired --dry-run --json
node src/ctl.mjs worktree cleanup --expired
node src/ctl.mjs worktree cleanup task-xxx
node src/ctl.mjs --codex cancel task-xxx --json
node src/ctl.mjs --opencode status
```

`status --all` summarizes all active executors, running tasks, locks, `stopUnconfirmed` guards, and concurrency slots in one view. When more than one matching `running` task exists, `cancel` refuses to proceed without an explicit `taskId` and lists the candidates to avoid cancelling another window's task.

Management commands with `--json` emit a single-line JSON object. `list` returns `worktrees`, batch cleanup returns `results`, and single cleanup returns `result`. Errors or rejected single cleanups exit `1`; batch cleanups exit `0` so callers inspect per-item `worktreeRemoved`, `protectionReasons`, and `error`.

Default cleanup removes only the Git worktree and retains the branch. MCP `orch_worktree(action="cleanup")` supports explicit safe branch deletion (`delete_branch: true`) and single-item `force: true`. Batch and automatic cleanups forbid `force`. Automatic cleanup is disabled by default and runs at most hourly when `AGENT_LEAD_WORKTREE_GC=1` (legacy: `GEMINI_LEAD_WORKTREE_GC=1`).

## Executor Modes

- **Codex (`codex_*`)**: Always enabled. Omitting `sandbox` on a new task enters `native` mode (inheriting local Codex configuration without injecting `sandboxPolicy` or `approvalPolicy`). Resuming a `native` session without `sandbox` preserves `native`. Passing `sandbox: "read-only"` enforces read-only mode with a shared read lock. Passing `sandbox: "workspace-write"`, `writable_roots`, or `network_access` applies explicit per-turn policies. Non-desktop tasks disable `computer_use`, bundled computer-use plugins, and `cua_repl`; `desktop: true` acquires the global desktop lock in a dedicated process.
- **OpenCode ACP (`opencode_*`)**: Enabled via `AGENT_LEAD_ACP=opencode` (legacy: `GEMINI_LEAD_ACP=opencode`). Uses `opencode acp` (custom path via `AGENT_LEAD_OPENCODE_BIN` / `GEMINI_OPENCODE_BIN`). Inherits native model and effort unless overridden explicitly or via `AGENT_LEAD_OPENCODE_MODEL` / `AGENT_LEAD_OPENCODE_EFFORT`. `access: "read"` acquires a shared read lock and injects an advisory read-only prompt instruction (not an OS-level sandbox; forbidden with `isolation: "worktree"`). Interactive permission requests are denied by default.
- **Legacy DSH ACP (`dsh_*`)**: Optional compatibility mode via `AGENT_LEAD_ACP=dsh` (legacy: `GEMINI_LEAD_ENABLE_DSH=1`). Setting `AGENT_LEAD_ACP=none` overrides the legacy enable flag. Default permission mode is `workspace-write` (override with `DSH_PERMISSION_MODE=danger-full-access`).
- Because OpenCode and DSH share the root state directory, `src/ctl.mjs --opencode` and `--dsh` filter status, watch, and cancel operations by each task's recorded `executor` field (records without `executor` belong to `dsh`).
