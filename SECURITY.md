# Security Policy

## Scope and Trust Model

`agent-lead-mcp` is a **local** MCP stdio server that launches official local coding agents (Codex App Server and OpenCode / ACP backends) under your own OS user account and existing CLI logins. Because these agents execute commands and modify files on your machine, understanding the real permission boundaries is essential:

1. **Default Codex Mode (`sandbox` omitted → `native`)**
   - When `sandbox` is omitted on a new Codex task, the server does **not** inject `sandboxPolicy` or `approvalPolicy`; your local Codex configuration governs network access, approvals, and writable roots.
   - To enforce explicit sandboxing, pass `sandbox: "read-only"` or `sandbox: "workspace-write"` explicitly. Note that `sandbox: "workspace-write"` also sets `excludeTmpdirEnvVar: true` and `excludeSlashTmp: true` (blocking `%TEMP%`/`/tmp`), so routine coding and test runs should omit `sandbox` to inherit your local native configuration unless you intentionally need to tighten writable boundaries.
   - Only known desktop-control entry points (`computer_use`, bundled computer-use plugins, and `cua_repl`) are disabled on non-desktop tasks; other third-party MCP servers or plugins configured in your Codex profile remain governed by your local setup.

2. **OpenCode ACP Read-Only Mode (`access: "read"`)**
   - `access: "read"` acquires a cross-process shared read lock and prepends an advisory read-only prompt instruction. It is **not** an OS-level read-only sandbox. Use Codex with `sandbox: "read-only"` when strict sandbox enforcement is required.
   - OpenCode inherits your local OpenCode configuration and tool permission rules; only interactive `session/request_permission` callbacks (when triggered by local `ask` rules) are denied by default because the MCP server runs unattended. Legacy DSH `access: "read"` tasks likewise prepend the advisory read-only prompt and deny extra permission requests even under `DSH_PERMISSION_MODE=danger-full-access`.

3. **Desktop Automation (`desktop: true`) and Host Leases (`orch_lease`)**
   - `desktop: true` launches an isolated process holding a global desktop lock (`locks/desktop/`). Only dispatch trusted, authorized UI actions. Never ask agents to bypass CAPTCHAs, 2FA, or authorization prompts.
   - `orch_lease` provides **cooperative** workspace and desktop leases sharing the same lock directories as Codex and OpenCode tasks. It does not forcibly block external editors or host tools that skip calling `orch_lease`.

4. **Proxies, Credentials, and OpenCode Isolation**
   - `scripts/install-plugin.mjs` does **not** automatically inherit or persist `HTTP_PROXY` / `HTTPS_PROXY` from your environment and rejects proxy URLs containing embedded credentials (`username:password@`) or query/fragment components (`?` / `#`).
   - `scripts/doctor.mjs` redacts proxy credentials from its output.
   - `src/opencode-isolation.mjs` synchronizes OpenCode SQLite credentials strictly in memory via the CLI standalone export/import commands under a short cross-process SQLite gate (`init.sqlite`), zeroing exported buffers afterward and omitting raw credential/error output.

5. **Handoff Summaries and Logs**
   - `handoff_from` reads only bounded fields from terminal Codex task results and applies regex-based redaction for common credential patterns. This reduces accidental exposure but cannot guarantee detection of every secret format. Do not pass tasks containing sensitive personal data as handoff sources.
   - Task JSONL logs under `<state-dir>/tasks/` record agent outputs and tool call previews. Treat the state directory as private and never commit or paste raw logs into public issues.

6. **Installer Safety**
   - `scripts/install-plugin.mjs` validates `--plugin-name` and `--server-name`, checks target root and internal destination paths recursively against symlinks/junctions, and refuses to overwrite or delete directories not managed by `agent-lead-mcp`.

## Supported Versions

Only the latest release on `main` (`0.4.x`) receives security fixes.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities. Use GitHub's **Private Vulnerability Reporting** feature on the repository (`Security` → `Report a vulnerability`), and avoid attaching raw proxy credentials, local personal paths, tokens, or unredacted task logs.
