---
name: agent-lead
description: Orchestrate Codex App Server and OpenCode (ACP) tasks with workspace locks, Git worktree isolation, desktop mutual exclusion, and cursor-based incremental waiting.
---

# Dispatch Guide

## Codex (`codex_task_run` / `codex_task_control` / `codex_session`)
- Provide an absolute `cwd`, clear goal, scope, and acceptance criteria.
- For routine coding and test runs, omit `sandbox` to inherit the local native Codex configuration. Pass `sandbox="read-only"` for investigation or independent code review. Pass `sandbox="workspace-write"` only when explicitly tightening writable boundaries (it enables `excludeTmpdirEnvVar` / `excludeSlashTmp`, blocking system temp dirs and potentially affecting tests/builds that rely on `os.tmpdir()`).
- Resume an existing thread by passing `session_id` (omitting `cwd` and `sandbox` inherits the saved binding safely without escalating permissions).
- Use `codex_session` with `action="models"` or `action="capabilities"` to inspect available models, reasoning efforts, plugins, and MCP tools.
- Pass `context_files` when handing over reference specs or requirements so SHA-256 integrity is verified before execution.
- Use `isolation="worktree"` with a new session for concurrent writes in the same Git repository. Clean bases are required unless `allow_dirty_base=true` is explicitly authorized. External delegates must not commit, merge, or discard changes unless explicitly authorized.
- Pass `desktop=true` for UI automation (runs in an isolated process holding the global desktop lock). Stop if a permission or authorization prompt is denied.
- Pass `handoff_from` (up to 4 terminal Codex task IDs) on a new session to share bounded, redacted summaries. Pass `images` (up to 6 authorized PNG/JPEG paths within `cwd`).
- `network_access` and `writable_roots` apply per turn and require explicit authorization with `approval_policy="never"`.
- `subagents=true` enables native subagent delegation and is mutually exclusive with `desktop=true`.

## OpenCode ACP (`opencode_task_run` / `opencode_task_control` / `opencode_session`)
- Enabled when `AGENT_LEAD_ACP=opencode` (legacy: `GEMINI_LEAD_ACP=opencode`).
- Inherits the native OpenCode model and reasoning effort by default; pass `model` or `reasoning_effort` explicitly only when needed.
- Pass `access="read"` for advisory read-only scouting (acquires a shared read lock and injects a read-only instruction, forbidden with `isolation="worktree"`, not an OS-level sandbox).
- Prefer `wait_seconds=0` for long scans, log analysis, or bulk edits so the host agent stays responsive. Cancel running tasks with `opencode_task_control(action="cancel", task_id=...)` (OpenCode does not support `steer`).

## Waiting, Control & Cleanup
- Dispatch long tasks with `wait_seconds=0`, then wait with `orch_tasks_wait`: pass `tasks: [{ task_id, cursor }]` (add `executor: "opencode"` for OpenCode tasks). Use `mode: "any"` to wake on the next terminal result or `mode: "all"` to wait for every task.
- While running, use `codex_task_control(action="steer")` to send follow-up instructions or `cancel` to request interruption, then keep waiting until a terminal status is reached.
- Inspect `full=true` or `logPath` when output is truncated or a task fails. On `stop_unconfirmed` lock retention or `unknown_stop` terminal status, inspect the matching process and `logPath` before proceeding; when multiple tasks are running, pass `task_id` explicitly to `ctl.mjs cancel`.
- After reviewing diffs and obtaining authorization, inspect and clean isolated worktrees via `orch_worktree` (`cleanup` or `cleanup_expired`; prefer `dry_run: true` first and avoid `force` by default).

## Multiple windows
- For direct host edits, call `orch_lease(action="acquire", cwd=absolutePath, mode="write")`. Use `scope="desktop"` for UI actions. Use `list` to check holders and `release` with the same `scope` and returned `lease_id` in the same window before delegating (`cwd` is optional on release and validated by canonical path if provided)—always release before dispatching a write task to the same directory to avoid self-deadlock.
- Task runs accept `wait_for_lock_seconds` for workspace, desktop and slot contention. Leases use `wait_seconds`. Both default to 0 and allow up to 120 seconds. A busy session belongs to its original window until closed.
- Set identical limits in all windows sharing state. `AGENT_LEAD_MAX_CONCURRENT_TASKS` defaults to 6, `AGENT_LEAD_MAX_CODEX_TASKS` to 3 and `AGENT_LEAD_MAX_OPENCODE_TASKS` to 4. Zero disables that limit. Check `orch_status.concurrencySlots` or `ctl.mjs status --all`.
