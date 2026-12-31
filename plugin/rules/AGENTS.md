# Multi-Agent Dispatch Rules (`agent-lead-mcp`)

- Use `codex_task_run` for implementation, debugging, refactoring, and strict read-only review (`sandbox="read-only"`).
- Omitting `sandbox` inherits the local native Codex configuration (default for routine coding and test runs); pass `sandbox="read-only"` for strict read-only review, and pass `sandbox="workspace-write"` only when explicitly tightening writable roots (it disables `TMPDIR`/`/tmp`). Never assume a task is offline or sandboxed unless `sandbox` is explicitly specified.
- When OpenCode ACP is enabled (`AGENT_LEAD_ACP=opencode`), use `opencode_task_run` for high-throughput repository scans, log analysis, and bulk edits. Pass `access="read"` for advisory read-only scouting (shared read lock + prompt constraint; not an OS-level sandbox).
- Use `isolation="worktree"` with a fresh session for concurrent writes inside the same Git repository. Never mix `isolation="worktree"` with read-only mode.
- Pass `desktop=true` exclusively for UI/desktop automation tasks so the global desktop lock prevents concurrent interference.
- Use `wait_seconds: 0` for background tasks and poll incrementally via `orch_tasks_wait` using each task's returned `cursor`.
- Respect repository boundaries, protect uncommitted user changes, and verify actual `git diff` and test results before declaring completion.
- Report missing executors, auth failures, or permission denials transparently; do not silently switch accounts or fall back to unintended APIs.
