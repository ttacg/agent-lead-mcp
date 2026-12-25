# Contributing to `agent-lead-mcp`

Thank you for your interest in contributing!

## Local Development

Requirements:
- Node.js >= 22.13.0 (uses built-in `node:sqlite` and `node:test`)
- Git

```bash
npm run doctor
npm test
```

All tests in `npm test` run offline against mock stdio servers and temporary directories—no API keys, paid logins, or live models are required.

## Guidelines

1. **Zero runtime dependencies**: Keep runtime code pure Node.js built-ins.
2. **Preserve compatibility**: Do not break existing `codex_*`, `opencode_*`, `orch_*` tool names, dual-track `AGENT_LEAD_*` / `GEMINI_*` environment resolution, or the [State Contract](docs/STATE_CONTRACT.md) without a clear migration plan.
3. **Test coverage**: Add or update tests under `tests/` for every bug fix, permission change, or CLI change. Never rely on live external accounts in unit tests.
4. **Cross-platform paths & line endings**: Use `node:path` helpers and avoid hardcoding Windows drive letters or POSIX-only shells outside explicit platform branches. Keep JS/JSON/Markdown/YAML files in LF.
5. **Privacy hygiene**: Before submitting a PR or opening an issue, scrub personal absolute paths, proxy credentials, real session/thread UUIDs, and raw task logs. Use synthetic values such as `example-model` or `example.invalid` in tests and docs.

## Pull Requests

- Keep changes focused on a single concern.
- Run `npm test` and confirm all tests pass locally.
- Describe what changed, why, and how it was verified.
