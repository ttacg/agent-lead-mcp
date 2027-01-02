# Multi-Agent Dispatch Rules (`agent-lead-mcp`)

- Use `codex_task_run` for implementation, debugging, refactoring, and strict read-only review (`sandbox="read-only"`).
- Omitting `sandbox` inherits the local native Codex configuration (default for routine coding and test runs); pass `sandbox="read-only"` for strict read-only review, and pass `sandbox="workspace-write"` only when explicitly tightening writable roots (it disables `TMPDIR`/`/tmp`). Never assume a task is offline or sandboxed unless `sandbox` is explicitly specified.
- When OpenCode ACP is enabled (`AGENT_LEAD_ACP=opencode`), use `opencode_task_run` for high-throughput repository scans, log analysis, and bulk edits. Pass `access="read"` for advisory read-only scouting (shared read lock + prompt constraint; not an OS-level sandbox).
- Use `isolation="worktree"` with a fresh session for concurrent writes inside the same Git repository. Never mix `isolation="worktree"` with read-only mode.
- Pass `desktop=true` exclusively for UI/desktop automation tasks so the global desktop lock prevents concurrent interference.
- Use `wait_seconds: 0` for background tasks and poll incrementally via `orch_tasks_wait` using each task's returned `cursor`.
- Respect repository boundaries, protect uncommitted user changes, and verify actual `git diff` and test results before declaring completion.
- For localized handoffs, require the delegate to align with existing module conventions (path normalization, read-only/lock guards, shared gates, error handling) before editing; external delegates must not commit, merge, or discard changes unless explicitly authorized.
- Before committing changes touching locks, state storage, concurrency, security, or cross-platform boundaries—or non-trivial patches completed by a lighter/bulk executor—run an independent read-only `codex_task_run(sandbox="read-only")` review on `git diff` to verify convention consistency, then critically adjudicate the findings.
- Report missing executors, auth failures, or permission denials transparently; do not silently switch accounts or fall back to unintended APIs.

## Multiple windows
- For direct host edits, call `orch_lease(action="acquire", cwd=absolutePath, mode="write")`. Use `scope="desktop"` for UI actions. Use `list` to check holders and `release` with the same `scope` and returned `lease_id` in the same window before delegating (`cwd` is optional on release and validated by canonical path if provided).
- Task runs accept `wait_for_lock_seconds` for workspace, desktop and slot contention. Leases use `wait_seconds`. Both default to 0 and allow up to 120 seconds. A busy session belongs to its original window until closed.
- Set identical limits in all windows sharing state. `AGENT_LEAD_MAX_CONCURRENT_TASKS` defaults to 6, `AGENT_LEAD_MAX_CODEX_TASKS` to 3 and `AGENT_LEAD_MAX_OPENCODE_TASKS` to 4. Zero disables that limit. Check `orch_status.concurrencySlots` or `ctl.mjs status --all`.
