---
name: claude-pool
description: "Manage the Claude Code account pool in BB: round-robin per-thread rotation across multiple Claude Code accounts, isolated CLAUDE_CONFIG_DIR slots, live Anthropic quotas, and automatic rate-limit failover."
---

# Claude Code Account Pool

Use `bb claude-pool` to inspect or manage pooled Claude Code accounts on connected BB machines.

## Commands

- `bb claude-pool status [--host <id>] [--json]` — list accounts, auth status, 5-hour/weekly quotas, assigned thread counts, and next-in-rotation account.
- `bb claude-pool check [account-id] [--host <id>] [--json]` — refresh `claude auth status` and live Anthropic `/api/oauth/usage` quotas.
- `bb claude-pool import [--label <name>] [--host <id>]` — register the machine's default `~/.claude` account into the pool.
- `bb claude-pool login [--id <account-id>] [--label <name>] [--host <id>]` — start a `claude auth login --claudeai` flow for a new or existing isolated `CLAUDE_CONFIG_DIR` slot and print the sign-in URL.
- `bb claude-pool code <code> [--host <id>]` — submit the authorization code from the browser to finish the pending login.
- `bb claude-pool cancel [--host <id>]` — cancel a pending sign-in.
- `bb claude-pool next <account-id> [--host <id>]` — make an account next in round-robin rotation.
- `bb claude-pool enable <account-id> [--host <id>]` / `disable <account-id>` — include or pause an account in rotation.
- `bb claude-pool clear-quota <account-id> [--host <id>]` — clear a temporary quota cooldown.
- `bb claude-pool switch <thread-id> <account-id>` — re-pin a specific Claude Code thread to another pooled account (stops the loaded Claude process so the next turn starts on the new account while keeping the shared transcript).
- `bb claude-pool remove <account-id> [--host <id>]` — remove an account from the pool (only deletes isolated slot files; never touches `~/.claude`).

## Constraints

- Works directly on top of BB's built-in `claude-code` provider (`experimental_contributeEnv("claude-code", ...)`), without replacing it and without proxying Anthropic traffic.
- Do not enable BB's built-in `account-pool` at the same time when using `claude-pool` for Claude Code routing.
- Each extra account must be signed in on every BB machine that runs Claude Code threads.
