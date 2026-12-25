# Changelog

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
