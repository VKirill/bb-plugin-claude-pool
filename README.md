# Claude Code Account Pool (`bb-plugin-claude-pool`)

Round-robin multi-account pool for BB's **built-in `claude-code` provider** — modeled after `bb-plugin-antigravity-pool`.

## What you get

- **Upgrades the built-in Claude Code provider directly.** No duplicate provider in BB's picker; 100% of native BB Claude Code features stay intact (Fast mode, 1M context, sandbox, message editing, compaction, slash commands, structured plans, context breakdown).
- **Per-thread round-robin rotation.** Each new Claude Code chat takes the next healthy account in turn (`account-1` -> `account-2` -> `account-1`) and stays pinned to it, preserving Anthropic prompt caching inside every conversation.
- **No HTTP API proxy.** Every extra account signs in through official `claude auth login --claudeai` into its own isolated `CLAUDE_CONFIG_DIR` slot (`~/.claude-pool/accounts/<id>`), talking straight to Anthropic.
- **Shared history, skills, settings, and MCP servers.** Every slot symlinks `~/.claude/projects`, `settings.json`, `CLAUDE.md`, `skills`, `plugins`, `hooks`, `agents`, `commands`, and `rules`, and mirrors `mcpServers` (never `oauthAccount`/`userID`) into `<slot>/.claude.json`.
- **Automatic rate-limit failover.** When a turn fails with a rate limit, billing limit, or auth error, the pool puts that account on cooldown, re-pins the thread to the next healthy account, stops the old Claude process, and retries the turn on the same shared conversation transcript.
- **Live Anthropic quotas & RU/EN UI.** Settings show live 5-hour, weekly, and per-model usage windows for every account on every connected BB machine, plus a thread-header pill on Claude Code chats to view or switch the thread's account.

## CLI

```sh
bb claude-pool status [--host <id>] [--json]
bb claude-pool check [account-id] [--host <id>] [--json]
bb claude-pool import [--label <name>] [--host <id>]
bb claude-pool login [--id <account-id>] [--label <name>] [--host <id>]
bb claude-pool code <code> [--host <id>]
bb claude-pool cancel [--host <id>]
bb claude-pool next <account-id> [--host <id>]
bb claude-pool enable <account-id> [--host <id>]
bb claude-pool disable <account-id> [--host <id>]
bb claude-pool clear-quota <account-id> [--host <id>]
bb claude-pool switch <thread-id> <account-id>
bb claude-pool remove <account-id> [--host <id>]
```

## Development

```sh
npm install
npm run typecheck
npm test
bb plugin build
```
