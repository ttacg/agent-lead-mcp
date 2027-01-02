# Troubleshooting

## 1. Environment Quick Check

Always start by running the offline environment diagnostic:

```bash
npm run doctor
npm run doctor -- --json
```

`doctor` checks:
- Node.js >= `22.13.0`
- `node:sqlite` (`DatabaseSync`) read/write transaction support
- Target state directory writability and hard-link support
- `git` availability (required for `isolation: "worktree"`)
- Codex CLI discovery and `--version`
- OpenCode CLI availability (when enabled)
- Redacted proxy configuration status

## 2. Background Tasks and `orch_tasks_wait`

- Always wrap even a single task in an array:
  ```json
  { "tasks": [{ "task_id": "task-...", "cursor": "..." }], "wait_seconds": 30 }
  ```
- Background tasks belong to the spawning MCP process. Exiting the host session cancels in-flight tasks. Keep the host alive until terminal status is reached.
- `resultMissing: true` means the terminal status was recovered from the JSONL log tail without an authoritative `.result.json`. Inspect `logPath`, check `git diff`, and run tests before retrying a write task.

## 3. Worktree, Lock & Multi-Window Issues

- **Hard-link preflight failure**: `atomic-json.mjs` uses `fs.linkSync` for exclusive lock/metadata publication. Move `AGENT_LEAD_STATE_DIR` to a local filesystem that supports hard links (avoid restricted network shares or synced folders).
- **`WORKSPACE_BUSY` / `DESKTOP_BUSY`**: Call `orch_status` or `node src/ctl.mjs status --all` to inspect active locks (messages now include holder executor, label/prompt preview, `cwd`, `pid`, and `childPid`). Pass `wait_for_lock_seconds` (0–120s) to wait with jittered backoff, or `wait_seconds` on `orch_lease`.
- **`CONCURRENCY_LIMIT_REACHED`**: Active tasks across all windows reached `AGENT_LEAD_MAX_CONCURRENT_TASKS` (default `6`), `AGENT_LEAD_MAX_CODEX_TASKS` (`3`), or `AGENT_LEAD_MAX_OPENCODE_TASKS` (`4`). Check `orch_status.concurrencySlots`, pass `wait_for_lock_seconds`, or tune limits consistently across windows (`0` disables a limit).
- **`SESSION_BUSY`**: A session is currently owned by another window or an in-flight turn. Wait for that turn to finish, close it in the owning window, or start a fresh session instead of passing `reuse_latest: true`.
- **`stop_unconfirmed` retained lock**: The executor child process did not confirm exit after timeout/kill, so the lock and slot were intentionally retained to prevent overlapping writes or desktop interference. Inspect the reported `pid` / `childPid` before manually terminating any stuck process or clearing the lease.
- **`unknown_stop` terminal status**: The executor returned a missing or unrecognized `stopReason` and was not silently marked `completed`. Inspect the retained head+tail failure output and `logPath` before retrying.
- **Ambiguous `ctl cancel` rejected**: When multiple tasks are running across windows, `node src/ctl.mjs cancel` requires an explicit `task-id`. Run `node src/ctl.mjs status --all` first to identify the right target.
- **Dirty worktree protected from cleanup**: Use `orch_worktree(action="list", inspect=true)` or `node src/ctl.mjs worktree list --inspect --json` to view `protectionReasons`.
- **Windows `Permission denied` during immediate worktree cleanup**: A long-lived agent process (such as Codex App Server) may still hold a directory handle to a recently finished worktree on Windows. Close the session first (`codex_session(action="close", session_id=...)`) or wait until the background runtime releases handles before running `orch_worktree(action="cleanup", ...)`.

## 4. Windows Proxy & TLS Notes

- **Sandbox loopback proxy**: `agent-lead-mcp` no longer assumes a hardcoded default proxy port. If you pass `--proxy http://127.0.0.1:<port>` (without embedded credentials) to `install-plugin.mjs`, it sets `AGENT_LEAD_SANDBOX_PROXY` so Windows offline Codex sandbox commands clear only the matching `HTTP_PROXY` / `HTTPS_PROXY`.
- **Authenticated proxies**: Do **not** pass `http://user:pass@...` to `install-plugin.mjs`; it will be rejected to prevent persisting credentials. Inject authenticated proxy variables through your OS/shell environment instead.
- **Windows `SEC_E_NO_CREDENTIALS (0x8009030e)`**: When a task explicitly allows `network_access: true` on Windows and PowerShell/system `curl` fails with Schannel errors, try a standard HTTPS probe with Node.js `node:https` while keeping full TLS certificate and hostname verification enabled.

## 5. Upgrading an Existing Antigravity Plugin Installation

1. Check active tasks and locks with `orch_status` or `node src/ctl.mjs --codex status`.
2. Back up your existing plugin directory (especially custom `mcp_config.json` fields) before replacing files.
3. Because `mcp_config.json` references `src/mcp-server.mjs` directly, keep the repository at a stable path.
4. `scripts/install-plugin.mjs` refuses to overwrite different configurations unless `--force` is passed, and refuses to modify or remove directories not managed by `agent-lead-mcp`.
5. Legacy `gemini-deepseek-lead` installations remain compatible with `GEMINI_*` environment variables. If your old setup relied on the removed hardcoded loopback proxy default, explicitly add `GEMINI_SANDBOX_PROXY` (or `AGENT_LEAD_SANDBOX_PROXY`) to your plugin's `mcp_config.json`.

## 6. Restoring Optional Legacy DSH Mode

DSH compatibility is disabled by default. To enable it in a new MCP process:

```bash
AGENT_LEAD_ACP=dsh
```

(Legacy `GEMINI_LEAD_ENABLE_DSH=1` also remains supported.) Setting `AGENT_LEAD_ACP=none` overrides the legacy enable flag. Note that default DSH permissions are now `workspace-write` unless `DSH_PERMISSION_MODE=danger-full-access` is explicitly set.
