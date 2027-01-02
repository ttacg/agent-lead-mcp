# Changelog

## Unreleased

### Added & Hardened
- **Multi-window parallel orchestration & concurrency control**:
  - Added cross-process `ConcurrencyGate` (`src/concurrency-gate.mjs`, `locks/slots/`) with configurable limits (`AGENT_LEAD_MAX_CONCURRENT_TASKS=6`, `AGENT_LEAD_MAX_CODEX_TASKS=3`, `AGENT_LEAD_MAX_OPENCODE_TASKS=4`; `0` disables a limit).
  - Upgraded `WorkspaceLockManager` / `LeaseStore` to SQLite WAL mode with 10s busy timeout, jittered `acquireAsync` waiting (`wait_for_lock_seconds`), readable holder descriptions, `childPid` liveness retention, `markStopUnconfirmed` protective lock retention, and `forceRelease`.
  - Added `orch_lease` MCP tool (`acquire` / `release` / `list` for `workspace` and `desktop` scopes) so host agents share the same locks as Codex and OpenCode tasks.
  - Added cross-process session ownership (`locks/sessions/`) and lock-before-mutate ordering in `runTask()`, persisting sandbox tightenings immediately while deferring widenings until execution succeeds.
  - Added per-instance authoritative snapshots (`instances/<instanceId>.json`) with best-effort root `orchestrator-state.json` compatibility writes and short TTL read caching (`maxAgeMs`).
  - Added repository-level Git admin locking (`locks/git-repo/`), non-blocking `*Async` methods in `WorktreeManager`, and `cwd` metadata pre-filtering before `inspect` in `list()` / `listAsync()`.
  - Added targeted Windows `taskkill /PID <pid> /T /F` process-tree cleanup in `DshAcpClient.stop()` and enforced `stop_unconfirmed` lock retention when `stopped === false`.
  - Added 4-process multi-window integration tests (`tests/multi-window-concurrency.test.mjs`).
- **Session isolation & CLI drift resilience**:
  - Codex now defaults to native ephemeral threads (`AGENT_LEAD_CODEX_EPHEMERAL=1`), removes closed ephemeral thread metadata files, and redirects logs to per-instance subdirectories (`<stateDir>/codex/logs/<instanceId>`) with automatic retention cleanup (`AGENT_LEAD_CODEX_LOG_RETENTION_DAYS=7`).
  - OpenCode defaults to isolated `XDG_DATA_HOME` / `XDG_STATE_HOME` (`AGENT_LEAD_OPENCODE_ISOLATE_DATA=1`) with in-memory v2.6+ SQLite credential synchronization protected by a cross-process `init.sqlite` gate (legacy `auth.json` supported).
- **Diagnostics, CLI & correctness fixes**:
  - Unknown executor `stopReason` values now resolve to `unknown_stop` instead of silently reporting `completed`.
  - Failed command/tool previews now retain both head and tail (`truncateHeadTail`).
  - Fixed `buildEffectivePrompt()` so `allow_dirty_base: true` still emits the dirty-base warning when `context_files` is omitted; re-verifies `context_files` hashes right before sending prompts.
  - Added `node src/ctl.mjs status --all` (and `-All` in `launchers/dsh-ctl.ps1`) and refused ambiguous `cancel` without an explicit `taskId` when multiple running tasks exist.

## v0.4.0 (2026-12-25)

First public open-source release under the **`agent-lead-mcp`** name (MIT License).

### Highlights
- **Zero-dependency local MCP orchestrator** for **Codex App Server** and **OpenCode ACP** (with optional legacy DSH ACP compatibility).
- **Unified dual-track configuration (`src/config.mjs`)**: Added `AGENT_LEAD_*` environment variables while keeping full backward compatibility with legacy `GEMINI_*`, `DSH_*`, and `OAR_CODEX_BIN` variables. Versions are now sourced from `package.json`.
- **Installer security hardening (`scripts/install-plugin.mjs`)**: Added strict `--plugin-name` / `--server-name` validation, symlink rejection, managed-directory ownership checks, `--force` protection for customized configs, bare command preservation for `--codex-bin`/`--opencode-bin`, and `--print-mcp-config` for generic MCP hosts (Claude Code, Cursor, Claude Desktop, Windsurf). Removed silent inheritance/persistence of `HTTP_PROXY`/`HTTPS_PROXY` and blocked credentialed proxy URLs.
- **Removed hardcoded loopback proxy default**: Sandbox proxy clearing now only triggers when `AGENT_LEAD_SANDBOX_PROXY` (or `GEMINI_SANDBOX_PROXY`) is explicitly set to a credential-free loopback HTTP(S) URL.
- **Fixed Codex `native` session cross-restart resume**: Resuming a persisted `native` session across MCP restarts no longer passes `'native'` into `openSession()` validation.
- **Improved CLI & offline diagnostics**: Added `--opencode` / `--dsh` executor filtering in `src/ctl.mjs` and introduced offline read-only `scripts/doctor.mjs` (`npm run doctor`).
- **Self-contained plugin & open-source readiness**: Added `LICENSE` (MIT), `SECURITY.md`, `CONTRIBUTING.md`, `.gitattributes`, `.editorconfig`, cross-platform GitHub Actions CI (`ubuntu` / `macos` / `windows` × Node `22` / `24`), issue/PR templates, and bilingual documentation (`README.md` + `README.zh-CN.md`).
- **Tightened legacy DSH default**: Default `DSH_PERMISSION_MODE` changed from `danger-full-access` to `workspace-write` (opt-in override remains available).

### Verification
- Offline `npm test` suite passes against mock stdio servers and temporary directories (including new readiness, dual-track config, native resume, installer boundary, `ctl --opencode`, and redacted `doctor` tests).
- `npm run doctor -- --json` runs offline and exits `0` without requiring live model accounts.
