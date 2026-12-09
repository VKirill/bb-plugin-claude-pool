# Claude Code Account Pool (`bb-plugin-claude-pool`)

## Purpose

BB plugin that adds per-thread round-robin multi-account pooling, live Anthropic usage tracking, and automatic rate-limit failover directly onto BB's built-in `claude-code` provider via `bb.providers.experimental_contributeEnv("claude-code", ...)`.

## Architecture (Structured Modules)

- `server.ts` — thin BB server entry (`experimental_contributeEnv`, `turn.failed` auto-failover, RPC handlers, `bb claude-pool` CLI).
- `host.ts` — thin BB host worker entry (`experimental_defineHostEntry`).
- `app.tsx` + `i18n.ts` — Settings UI (EN/RU) + `experimental_threadHeaderAction` badge on `claude-code` threads.
- `contract.ts` — Zod RPC & host RPC contracts.
- `src/modules/pool/`:
  - `models/pool-types.ts` — pure domain types, round-robin selection, Anthropic usage parser, Keychain service hash, error classification (zero I/O).
  - `repositories/pool-store.ts` — atomic `pool.json` persistence, isolated `CLAUDE_CONFIG_DIR` slot symlinking, `mcpServers` mirroring.
  - `services/credentials-service.ts` — `claude` CLI locator, `claude auth status`, macOS Keychain / file credential reader, Anthropic `/api/oauth/usage` client.
  - `services/login-service.ts` — `claude auth login --claudeai` interactive/remote link + code session manager.
  - `services/pool-service.ts` — pool lifecycle, auto-import, thread pinning, failover, account CRUD.

## Verification

```sh
npm run typecheck
npm test
bb plugin build
```
